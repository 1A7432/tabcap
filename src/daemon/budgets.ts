// Host request budgets (1.3-D, docs/04 §61): config.json `budgets` limit how
// many document / xhr / fetch requests go to a host (path, method) inside a
// sliding window, summed over every session and account (the limit lives on
// the other side's server, whoever sends). The counts live in the local store
// (`budget_hits`), so a daemon restart keeps them and `replay check --live`
// (another process) counts against the same rows.
//
// Counting: the recorder is the only Network observer, so a request counts
// when a recording writes it (every session's recorder subscribes; sessions
// that do not record are not counted). A `tabcap fetch` is admitted before it
// is sent: the check and a reserved hit are one store transaction (BEGIN
// IMMEDIATE), so two fetches cannot both take the last request; when the
// recording writes that fetch's first request, the reservation is confirmed
// instead of counted again (exactly once). A fetch that turns out not to be
// sent keeps its reservation only when it might have gone out.
//
// Refusing (nothing is intercepted, AGENTS.md): a used-up budget refuses a
// `tabcap fetch` to a matching URL before it is sent, `navigate` / `reload` /
// `go` to a matching URL, and every other page-acting command while the tab's
// host is the host of a used-up budget (a click may send the request; there is
// no knowing beforehand). The page's own requests cannot be stopped: they are
// counted and a `guard` event says `over`.
//
// Pure functions first (unit tests use a fake clock), then the daemon glue.

import { BUDGET_WINDOW_MAX_S, readConfigRaw, budgetsFrom, type HostBudget } from "../shared/config.ts";
import { TabcapError } from "../shared/envelope.ts";
import { isRecord } from "../shared/json.ts";
import { log } from "../shared/log.ts";
import { statSync } from "node:fs";
import type { NetEntry, Recorder } from "./capture/recorder.ts";
import type { BudgetHit, Store } from "./store/db.ts";
import { actionsWhere } from "./tools/registry.ts";
import type { Daemon } from "./state.ts";

/** The page-acting commands (the ones a waiting session refuses, guard.ts BLOCKED_WHILE_WAITING). */
const PAGE_ACTIONS: ReadonlySet<string> = actionsWhere("blockedWhileWaiting");

/** Hits are kept this long: the longest window, and a minute of slack. */
export const BUDGET_KEEP_MS = BUDGET_WINDOW_MAX_S * 1000 + 60_000;

/** The request types a budget counts (docs/04 §61.2): no preflights, no static resources. */
export const BUDGET_TYPES: ReadonlySet<string> = new Set(["document", "xhr", "fetch"]);

/** What a budget looks at in a request: lowercase host (no port, no trailing dot), the URL path without the query, the method uppercase. */
export type BudgetReq = { host: string; path: string; method: string };

/** A budget's state at one moment, as answers carry it (§61.3). `until`: see `budgetState`. */
export type BudgetState = { name: string; limit: number; used: number; remaining: number; windowS: number; until: number | null };

/** The request a URL makes, or null for anything but http(s). */
export function budgetReq(url: string, method: string): BudgetReq | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  return { host: u.hostname.toLowerCase().replace(/\.$/, ""), path: u.pathname, method: method.toUpperCase() };
}

/** `bank.example` is that host only; `*.example.com` is every subdomain, not example.com itself. */
export function budgetHostMatches(b: Pick<HostBudget, "host">, host: string): boolean {
  if (!b.host.startsWith("*.")) return host === b.host;
  const base = b.host.slice(2);
  return host.length > base.length + 1 && host.endsWith(`.${base}`);
}

const globs = new Map<string, RegExp>();

/**
 * A path glob as a regular expression, case ignored: `*` stays inside one segment, `**` crosses `/`,
 * and a trailing `/**` also covers the path itself (`/api/list/**` counts `/api/list`). The glob is
 * read as a URL path first, so non-ASCII characters compare in the percent-encoded form URLs carry.
 */
export function pathGlob(glob: string): RegExp {
  const hit = globs.get(glob);
  if (hit !== undefined) return hit;
  let g: string;
  try {
    g = new URL(glob, "http://h").pathname;
  } catch {
    g = glob;
  }
  let tail = "";
  if (g.endsWith("/**")) {
    g = g.slice(0, -3);
    tail = "(?:/.*)?";
  }
  let src = "";
  for (let i = 0; i < g.length; ) {
    if (g.startsWith("**", i)) {
      src += ".*";
      i += 2;
    } else if (g[i] === "*") {
      src += "[^/]*";
      i += 1;
    } else {
      src += (g[i] ?? "").replace(/[.+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  const re = new RegExp(`^${src}${tail}$`, "i");
  if (globs.size > 1000) globs.clear();
  globs.set(glob, re);
  return re;
}

export function budgetMatches(b: HostBudget, r: BudgetReq): boolean {
  if (!budgetHostMatches(b, r.host)) return false;
  if (b.method !== null && b.method !== r.method) return false;
  return b.path === null || pathGlob(b.path).test(r.path);
}

/**
 * The budget's state at `now` from the hits (any order; those of other budgets are skipped).
 * `used`: matching hits inside the window (`at > now - windowS`). `until`: when used up
 * (`used >= limit`), the moment the next request is allowed again, i.e. when enough hits have
 * left the window that `used` drops below `limit` (with `used == limit` that is when the oldest
 * hit leaves); otherwise when the oldest counted hit leaves the window; null with no hit.
 */
export function budgetState(b: HostBudget, hits: readonly BudgetHit[], now: number): BudgetState {
  const windowMs = b.windowS * 1000;
  const ats = hits.filter((h) => h.at > now - windowMs && budgetMatches(b, h)).map((h) => h.at);
  ats.sort((x, y) => x - y);
  const used = ats.length;
  const pivot = used >= b.limit ? ats[used - b.limit] : ats[0];
  return { name: b.name, limit: b.limit, used, remaining: Math.max(0, b.limit - used), windowS: b.windowS, until: pivot === undefined ? null : pivot + windowMs };
}

/** The longest window of the budgets, in ms (what has to be read to know them all). */
function longestWindowMs(budgets: readonly HostBudget[]): number {
  return Math.max(0, ...budgets.map((b) => b.windowS * 1000));
}

/** A recorded request a budget may count (type, not a preflight, http(s)); null otherwise. */
export function countableReq(e: Pick<NetEntry, "type" | "url" | "method">, event?: Record<string, unknown>): BudgetReq | null {
  if (!BUDGET_TYPES.has(e.type)) return null;
  const init = event?.["initiator"];
  if (isRecord(init) && init["type"] === "preflight") return null;
  return budgetReq(e.url, e.method);
}

/** `guard.budget` for a used-up host budget; `next` says when it frees, or to ask the human (never to edit config.json). */
export function budgetRefusal(st: BudgetState, what: string): TabcapError {
  const when = st.until === null ? null : new Date(st.until).toISOString();
  return new TabcapError(
    "guard.budget",
    `host budget ${st.name} is used up: ${st.used} of ${st.limit} requests in the last ${st.windowS} s; ${what}`,
    `${when === null ? "Wait for the window to move on" : `Wait until ${when}, when the ${st.windowS} s window frees a request`}, or ask the human whether to go on; nothing was sent.`,
    { budget: st.name, limit: st.limit, used: st.used, remaining: st.remaining, windowS: st.windowS, until: st.until },
  );
}

export type Admission = { refused: BudgetState | null; states: BudgetState[]; reached: BudgetState[] };

/**
 * Check a request against every budget it matches and, when none is used up, count it, in one
 * store transaction. `refused`: the first used-up budget (config order), nothing written.
 * `reached`: budgets this request used up (`used == limit` now).
 */
export function admitHit(store: Pick<Store, "budgetTransaction" | "budgetHitsSince" | "noteBudgetHit">, budgets: readonly HostBudget[], r: BudgetReq, now: number, o: { session: string | null; reservation: string | null }): Admission {
  const matching = budgets.filter((b) => budgetMatches(b, r));
  if (matching.length === 0) return { refused: null, states: [], reached: [] };
  return store.budgetTransaction(() => {
    const hits = store.budgetHitsSince(now - longestWindowMs(matching));
    const before = matching.map((b) => budgetState(b, hits, now));
    const full = before.find((s) => s.used >= s.limit);
    if (full !== undefined) return { refused: full, states: before, reached: [] };
    const hit = { at: now, ...r };
    store.noteBudgetHit({ ...hit, session: o.session, reservation: o.reservation }, BUDGET_KEEP_MS);
    const after = matching.map((b) => budgetState(b, [...hits, hit], now));
    return { refused: null, states: after, reached: after.filter((s) => s.used === s.limit) };
  });
}

export type Counted = { states: BudgetState[]; reached: BudgetState[]; over: BudgetState[] };

/**
 * Count a request the page (or a fetch) sent; it is not refused (it is on its way already).
 * A reservation it stands for is confirmed instead (null: counted at admission). `over`: budgets
 * that were already used up.
 */
export function countHit(store: Pick<Store, "budgetTransaction" | "budgetHitsSince" | "noteBudgetHit" | "confirmBudgetReservation">, budgets: readonly HostBudget[], r: BudgetReq, now: number, o: { session: string | null; reservation: string | null }): Counted | null {
  return store.budgetTransaction(() => {
    if (o.reservation !== null && store.confirmBudgetReservation(o.reservation)) return null;
    const matching = budgets.filter((b) => budgetMatches(b, r));
    if (matching.length === 0) return null;
    const hit = { at: now, ...r };
    store.noteBudgetHit({ ...hit, session: o.session, reservation: null }, BUDGET_KEEP_MS);
    const hits = store.budgetHitsSince(now - longestWindowMs(matching));
    const states = matching.map((b) => budgetState(b, hits, now));
    return { states, reached: states.filter((s) => s.used === s.limit), over: states.filter((s) => s.used > s.limit) };
  });
}

/** The state of every budget (config order) for `status`. */
export function allStates(store: Pick<Store, "budgetHitsSince">, budgets: readonly HostBudget[], now: number): BudgetState[] {
  if (budgets.length === 0) return [];
  const hits = store.budgetHitsSince(now - longestWindowMs(budgets));
  return budgets.map((b) => budgetState(b, hits, now));
}

/** States of the budgets a request matches (no write). */
export function statesFor(store: Pick<Store, "budgetHitsSince">, budgets: readonly HostBudget[], r: BudgetReq, now: number): BudgetState[] {
  const matching = budgets.filter((b) => budgetMatches(b, r));
  if (matching.length === 0) return [];
  const hits = store.budgetHitsSince(now - longestWindowMs(matching));
  return matching.map((b) => budgetState(b, hits, now));
}

/** §61.3: one budget as `budget`, several as `budgets`, none as nothing. */
export function budgetField(states: readonly BudgetState[]): { budget: BudgetState } | { budgets: BudgetState[] } | Record<string, never> {
  if (states.length === 0) return {};
  const [only] = states;
  return states.length === 1 && only !== undefined ? { budget: only } : { budgets: [...states] };
}

/** The pacing floor budgets put on a request (`minIntervalMs`, the largest), else null. */
export function budgetPace(budgets: readonly HostBudget[], r: BudgetReq): number | null {
  const iv = budgets.filter((b) => b.minIntervalMs !== null && budgetMatches(b, r)).map((b) => b.minIntervalMs ?? 0);
  return iv.length === 0 ? null : Math.max(...iv);
}

/** `tabcap fetch`'s pace for one request: the host's `fetch` pace with its floor raised to the budgets' (the larger wins, §61.2). */
export function pacedBy<P extends { minIntervalMs: number }>(pace: P, floor: number | null): P {
  return floor === null || floor <= pace.minIntervalMs ? pace : { ...pace, minIntervalMs: floor };
}

// ---------------------------------------------------------------- the daemon's config reader

/**
 * config.json `budgets`, read at every decision (cached while the file's mtime and size stay the
 * same). `current()` throws the file's error (`bad-input` / `io`): a command that cannot know its
 * budgets is refused. `forCounting()` never throws: a request on its way is counted against the
 * last budgets that could be read (logged), so a broken edit does not stop the counting.
 */
export class BudgetConfig {
  private cache: { mtimeMs: number; size: number; budgets: HostBudget[] } | null = null;
  private lastGood: HostBudget[] = [];

  constructor(private readonly file: string) {}

  current(): HostBudget[] {
    let st: { mtimeMs: number; size: number } | null;
    try {
      const s = statSync(this.file);
      st = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      st = null;
    }
    if (st === null) {
      this.cache = null;
      this.lastGood = [];
      return [];
    }
    if (this.cache !== null && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) return this.cache.budgets;
    const budgets = budgetsFrom(readConfigRaw(this.file));
    this.cache = { ...st, budgets };
    this.lastGood = budgets;
    return budgets;
  }

  forCounting(): HostBudget[] {
    try {
      return this.current();
    } catch (e) {
      log.warn("budgets: config.json cannot be read; counting against the last budgets read", { error: e instanceof Error ? e.message : String(e) });
      return this.lastGood;
    }
  }
}

// ---------------------------------------------------------------- daemon glue

type GuardDecision = "limit-reached" | "refused" | "over";

function budgetEvent(rec: Pick<Recorder, "event"> | undefined, st: BudgetState, decision: GuardDecision, extra: { action?: string; request?: string } = {}): void {
  rec?.event("guard", { event: "budget", site: null, account: null, detail: { rule: "host-budget", budget: st.name, used: st.used, limit: st.limit, windowS: st.windowS, decision, ...extra } });
}

/** The recording's listener: count one written request (once per fetch), and the `limit-reached` / `over` events. */
export function noteBudgetRequest(d: Daemon, rec: Recorder, e: NetEntry, ev: Record<string, unknown> | undefined): void {
  if (d.store === null) return;
  const r = countableReq(e, ev);
  if (r === null) return;
  try {
    const budgets = d.budgets.forCounting();
    const reservation = e.fetchId === undefined ? null : reservationOf(rec, e.fetchId);
    if (budgets.length === 0 && reservation === null) return;
    const c = countHit(d.store, budgets, r, d.budgetClock(), { session: rec.session, reservation });
    if (c === null) return;
    for (const st of c.reached) budgetEvent(rec, st, "limit-reached", { request: e.id });
    for (const st of c.over) budgetEvent(rec, st, "over", { request: e.id });
  } catch (x) {
    log.warn("budgets: counting the request failed", { session: rec.session, error: String(x) });
  }
}

/** The key of a fetch's reservation: unique across recordings (fetch ids restart in every bundle). */
export function reservationOf(rec: Pick<Recorder, "dir">, fetchId: string): string {
  return `${rec.dir}|${fetchId}`;
}

/**
 * main.ts, before a command runs: the refusal of a page-acting command by a used-up host budget
 * (and its `guard` event), else null. `tabUrl`: the URL of the tab the command acts on (null: none,
 * or `navigate --new-tab`). `navigate` goes by its URL, `reload` by the tab's; `fetch` checks each
 * URL itself, `go` its history entry. A config.json that cannot be read refuses the command with that error.
 */
export function hostBudgetBlock(d: Daemon, session: string, action: string, args: Record<string, unknown>, tabUrl: string | null): TabcapError | null {
  if (!PAGE_ACTIONS.has(action) || action === "fetch" || action === "go" || d.store === null) return null;
  let budgets: HostBudget[];
  try {
    budgets = d.budgets.current();
  } catch (e) {
    return e instanceof TabcapError ? e : null;
  }
  if (budgets.length === 0) return null;
  const now = d.budgetClock();
  if (action === "navigate" || action === "reload") {
    const url = action === "navigate" ? (typeof args["url"] === "string" ? args["url"] : null) : tabUrl;
    const r = url === null ? null : budgetReq(url, "GET");
    if (r === null) return null;
    const full = statesFor(d.store, budgets, r, now).find((s) => s.used >= s.limit);
    if (full === undefined) return null;
    budgetEvent(d.recorders.get(session), full, "refused", { action });
    return budgetRefusal(full, `${action} to ${r.host}${r.path} refused`);
  }
  const r = tabUrl === null ? null : budgetReq(tabUrl, "GET");
  if (r === null) return null;
  // Host only: on a page of the host, any action may send the request the budget limits.
  const onHost = budgets.filter((b) => budgetHostMatches(b, r.host));
  const full = allStates(d.store, onHost, now).find((s) => s.used >= s.limit);
  if (full === undefined) return null;
  budgetEvent(d.recorders.get(session), full, "refused", { action });
  return budgetRefusal(full, `the tab is on ${r.host}, so ${action} is refused (it may send the requests the budget limits)`);
}

/** `go` (in its tab's turn, once the history entry is known): refuse a used-up target like navigate. */
export function refuseBudgetNavigation(d: Daemon, session: string, url: string, action: string): void {
  if (d.store === null) return;
  const r = budgetReq(url, "GET");
  if (r === null) return;
  const budgets = d.budgets.current();
  const full = statesFor(d.store, budgets, r, d.budgetClock()).find((s) => s.used >= s.limit);
  if (full === undefined) return;
  budgetEvent(d.recorders.get(session), full, "refused", { action });
  throw budgetRefusal(full, `${action} to ${r.host}${r.path} refused`);
}

/** The text of `budgetNote` (§61.2): a navigation to a budgeted host in a session that does not record. */
export const BUDGET_NOTE = "this host has a request budget, but the session is not recording, so these requests were not counted (`tabcap net start` counts them)";

/**
 * main.ts, after `navigate` / `reload` / `go` answered: `budget` / `budgets` for the budgets the
 * target (or the URL it ended on) matches, and `budgetNote` when the session does not record and a
 * budget names the host. Never throws (the command has run).
 */
export function navBudgetFields(d: Daemon, session: string, urls: readonly (string | null)[]): Record<string, unknown> {
  if (d.store === null) return {};
  let budgets: HostBudget[];
  try {
    budgets = d.budgets.current();
  } catch {
    return {};
  }
  if (budgets.length === 0) return {};
  const reqs = urls.flatMap((u) => {
    const r = u === null ? null : budgetReq(u, "GET");
    return r === null ? [] : [r];
  });
  const matching = budgets.filter((b) => reqs.some((r) => budgetMatches(b, r)));
  const out: Record<string, unknown> = { ...budgetField(allStates(d.store, matching, d.budgetClock())) };
  if (!d.recorders.has(session) && budgets.some((b) => reqs.some((r) => budgetHostMatches(b, r.host)))) out["budgetNote"] = BUDGET_NOTE;
  return out;
}

/** `tabcap fetch`, before waiting for its turn: the pacing floor of its budgets; refused at once when one is used up. */
export function fetchBudgetPrecheck(d: Daemon, session: string, r: BudgetReq): number | null {
  if (d.store === null) return null;
  const budgets = d.budgets.current();
  const full = statesFor(d.store, budgets, r, d.budgetClock()).find((s) => s.used >= s.limit);
  if (full !== undefined) {
    budgetEvent(d.recorders.get(session), full, "refused", { action: "fetch" });
    throw budgetRefusal(full, `the fetch to ${r.host}${r.path} was not sent`);
  }
  return budgetPace(budgets, r);
}

/**
 * `tabcap fetch`, in its turn, just before it is sent: admit and reserve (atomic), or refuse.
 * Returns the reservation (null: no budget matches, nothing written).
 */
export function admitFetch(d: Daemon, rec: Recorder, r: BudgetReq, fetchId: string): string | null {
  if (d.store === null) return null;
  const budgets = d.budgets.current();
  const reservation = reservationOf(rec, fetchId);
  const a = admitHit(d.store, budgets, r, d.budgetClock(), { session: rec.session, reservation });
  if (a.refused !== null) {
    budgetEvent(rec, a.refused, "refused", { action: "fetch" });
    throw budgetRefusal(a.refused, `the fetch to ${r.host}${r.path} was not sent`);
  }
  for (const st of a.reached) budgetEvent(rec, st, "limit-reached");
  return a.states.length === 0 ? null : reservation;
}

/** The admitted fetch was not sent after all (it failed before the page ran it): its hit goes. */
export function dropFetchReservation(d: Daemon, reservation: string): void {
  try {
    d.store?.dropBudgetReservation(reservation);
  } catch (e) {
    log.warn("budgets: dropping a reservation failed (it stays counted)", { error: String(e) });
  }
}

/** `tabcap fetch`'s answer: the budgets its URL matches, now. */
export function fetchBudgetFields(d: Daemon, r: BudgetReq): Record<string, unknown> {
  if (d.store === null) return {};
  try {
    return budgetField(statesFor(d.store, d.budgets.current(), r, d.budgetClock()));
  } catch {
    return {};
  }
}

/** `tabcap status`: every budget, or null when none is configured; a config error is `error`. */
export function statusBudgets(store: Pick<Store, "budgetHitsSince"> | null, read: () => HostBudget[], now: number): { budgets: Array<BudgetState & { host: string; path: string | null; method: string | null }> } | { error: TabcapError } | null {
  let budgets: HostBudget[];
  try {
    budgets = read();
  } catch (e) {
    if (e instanceof TabcapError) return { error: e };
    throw e;
  }
  if (budgets.length === 0) return null;
  const states = store === null ? budgets.map((b) => budgetState(b, [], now)) : allStates(store, budgets, now);
  return { budgets: budgets.map((b, i) => ({ ...(states[i] ?? budgetState(b, [], now)), host: b.host, path: b.path, method: b.method })) };
}
