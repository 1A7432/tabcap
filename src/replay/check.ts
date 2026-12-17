// `tabcap replay check <bundle> --against <url>`: send every recorded request
// again and compare the answers item by item with the recording (docs/03 §3
// 步骤 6 「重放请求，与录到的响应逐项比对」:
// same count, same fields, not "looks similar").
// Compared: status; selected response headers that the recording has
// (default content-type, location); body — JSON per path (every scalar leaf
// and every empty container), text by equality, binary by sha256.
// Target: loopback by default (`replay serve` of the same bundle must give zero
// differences). A non-loopback target needs --live and a stored site the
// host is on (docs/04 §26, shared/sites.ts: the entry host or a stored
// domain, subdomains count), and is paced through the store's guard counters
// (1 request per 2 s unless --rate). Review wave 2 (docs/04 §31 「replay check
// --live」): a live check is its own channel, outside the daemon, with the
// daemon's guardrails it can read: never faster than the site's (else the
// global) config.json fetch.minIntervalMs, counted from the later of the
// previous request's start and end like tabcap fetch (a faster --rate is
// paced at the floor, with a warning); refused while the daemon holds a fetch
// stop on the site; a warning when no daemon runs (its stop rules cannot be
// checked). No account budget (it uses no account). Tests never use --live
// against a real site. A live check goes out through the proxy of the bundle's account when
// it is bound to a pool proxy (0.4-D); the result names the proxy, never its URL.
// Decoded bodies (0.6-B): when the recorded response has a decode plugin's
// view and that plugin is enabled, the answer is decoded by the same plugin
// and the two plaintexts are compared (a row note says so); when the answer
// does not decode, the original bytes are compared and a note says why.
// Key rules (0.6-C, ./rules.ts, docs/04 §31): the rule that fits a recorded
// request (host, path, method) says how its answer is compared, on both
// sides alike: compare "status" (no body), "status+body" (as above, the
// default) or "status+decoded-body" (both bodies through the decode plugin:
// `decodeWith`, else the plugin of the recorded view; when either side cannot
// be decoded the row is unverified, with a note), and `ignorePaths` are left
// out of both JSON bodies before they are compared.
// Preference (0.6-S, rules.ts `prefer`, `--prefer`): keys whose preference
// is not "recorded" are checked only on the recordings `replay serve` answers
// with (keys as serve builds them without --strict / --match-cookies); the
// others are listed in `notPreferred` and not sent.
// Oracle: the bundle (recorded status / headers / blobs). Reproduce:
//   bun test test/unit/replay-check.test.ts test/unit/replay-integration.test.ts

import { join } from "node:path";
import { BundleReader } from "../bundle/reader.ts";
import type { RequestEvent } from "../bundle/types.ts";
import { TabcapError } from "../shared/envelope.ts";
import { sha256Hex } from "../shared/ids.ts";
import { hostInSite, siteHosts } from "../shared/sites.ts";
import { readBudgets, readFetchConfig, type HostBudget } from "../shared/config.ts";
import { admitHit, budgetPace, budgetRefusal, budgetReq, statesFor, type BudgetState } from "../daemon/budgets.ts";
import { Store } from "../daemon/store/db.ts";
import { accountProxy, type AccountProxy } from "./proxyenv.ts";
import type { HttpClient } from "../daemon/pool/proxy.ts";
import { isBinaryMime, parseJsonDoc, utf8 } from "../analyze/decoders.ts";
import { HOP_BY_HOP, flattenJson, globMatcher, headerJoined, isLoopbackHost, replayableRequests, requestBodyBytes, type Skipped } from "./common.ts";
import { DecodeHost, DecodeSession, type DecodePlugin } from "../daemon/hooks/decode.ts";
import { decodePlugins } from "../daemon/hooks/plugins.ts";
import { decodedPayload } from "../analyze/views.ts";
import { DEFAULT_RULE, NO_RULES, pickRule, rulesInfo, stripResponseJson, type CompiledRule, type PreferMode, type RuleSet } from "./rules.ts";
import { ReplayIndex } from "./match.ts";
import { Plaintexts } from "./plaintext.ts";

export const DEFAULT_AGAINST = "http://127.0.0.1:4500";
export const DEFAULT_HEADERS = ["content-type", "location"];
export const LIVE_INTERVAL_MS = 2000;
export const LIVE_SCOPE = "replay-check";
export const MAX_FIELD_DIFFS = 20;
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Request headers never re-sent: connection-specific, computed by the client, or the session itself. */
const NOT_SENT = new Set([...HOP_BY_HOP, "host", "content-length", "accept-encoding"]);

export type FieldDiff = { path: string; kind: "missing" | "extra" | "changed"; recorded: string | null; got: string | null };

export type BodyDiff =
  | { kind: "json"; fields: FieldDiff[]; count: number }
  | { kind: "not-json"; detail: string }
  | { kind: "text"; recordedSha256: string; gotSha256: string; recordedBytes: number; gotBytes: number; firstDiff: number }
  | { kind: "binary"; recordedSha256: string; gotSha256: string; recordedBytes: number; gotBytes: number };

export type HeaderDiff = { name: string; recorded: string; got: string | null };

export type RowResult = "same" | "different" | "error" | "unverified";

export type CheckRow = {
  id: string;
  method: string;
  path: string;
  status: { recorded: number | null; got: number | null };
  result: RowResult;
  diffs: { status?: true; headers?: HeaderDiff[]; body?: BodyDiff };
  notes: string[];
  error?: string;
  /** The key rule that applied (only when rules are loaded). */
  rule?: string;
};

export type CheckTotals = { requests: number; same: number; different: number; errors: number; unverified: number; skipped: number };

export type CheckResult = {
  bundle: string;
  against: string;
  live: boolean;
  /** Pool proxy name a live check went out through (0.4-D), else null. */
  proxy?: string | null;
  headers: string[];
  totals: CheckTotals;
  rows: CheckRow[];
  skipped: Skipped[];
  warnings: string[];
  /** Where the rules come from (0.6-C). */
  rules?: ReturnType<typeof rulesInfo>;
  /** `--prefer` when given (0.6-S), else null. */
  prefer?: PreferMode | null;
  /** Recordings not sent because their key prefers others (0.6-S): `servedBy` are the ones that answer it. */
  notPreferred?: { id: string; prefer: PreferMode; servedBy: string[] }[];
};

// ------------------------------------------------------------ comparator

/** Field-by-field JSON comparison: every path missing, extra or changed (types included: 1 vs "1" differ). */
export function compareJson(recorded: unknown, got: unknown): FieldDiff[] | null {
  const a = flattenJson(recorded);
  const b = flattenJson(got);
  if (a === null || b === null) return null;
  const out: FieldDiff[] = [];
  for (const [p, v] of a) {
    const w = b.get(p);
    if (w === undefined) out.push({ path: p, kind: "missing", recorded: v, got: null });
    else if (w !== v) out.push({ path: p, kind: "changed", recorded: v, got: w });
  }
  for (const [p, w] of b) if (!a.has(p)) out.push({ path: p, kind: "extra", recorded: null, got: w });
  return out;
}

/**
 * Compare two bodies the way the recording's type says: JSON per path, text
 * equal, binary by hash. Null: same. `rule`: its ignorePaths are left out of
 * both JSON bodies (0.6-C).
 */
export function compareBodies(recorded: Uint8Array, mime: string | null, got: Uint8Array, rule: CompiledRule = DEFAULT_RULE): BodyDiff | null {
  const recText = isBinaryMime(mime) ? null : utf8(recorded);
  const recJson = recText === null ? null : parseJsonDoc(recText);
  if (recJson !== null) {
    const gotText = utf8(got);
    const gotJson = gotText === null ? null : parseJsonDoc(gotText);
    if (gotJson === null) return { kind: "not-json", detail: `the recording is JSON, the answer is not (${got.length} bytes)` };
    const fields = compareJson(stripResponseJson(recJson.value, rule), stripResponseJson(gotJson.value, rule));
    if (fields === null) {
      // too large to walk: fall back to bytes
      const same = sha256Hex(recorded) === sha256Hex(got);
      return same ? null : { kind: "binary", recordedSha256: sha256Hex(recorded), gotSha256: sha256Hex(got), recordedBytes: recorded.length, gotBytes: got.length };
    }
    return fields.length === 0 ? null : { kind: "json", fields: fields.slice(0, MAX_FIELD_DIFFS), count: fields.length };
  }
  if (recText !== null) {
    const gotText = utf8(got);
    if (gotText === recText) return null;
    let i = 0;
    const n = Math.min(recorded.length, got.length);
    while (i < n && recorded[i] === got[i]) i++;
    return { kind: "text", recordedSha256: sha256Hex(recorded), gotSha256: sha256Hex(got), recordedBytes: recorded.length, gotBytes: got.length, firstDiff: i };
  }
  const ra = sha256Hex(recorded);
  const gb = sha256Hex(got);
  return ra === gb ? null : { kind: "binary", recordedSha256: ra, gotSha256: gb, recordedBytes: recorded.length, gotBytes: got.length };
}

/** `location` compared as a path when it points at the request's own origin (replay serve rewrites it so). */
function normLocation(value: string, requestUrl: string): string {
  try {
    const base = new URL(requestUrl);
    const u = new URL(value, base);
    return u.origin === base.origin ? `${u.pathname}${u.search}${u.hash}` : u.href;
  } catch {
    return value;
  }
}

export function normHeader(name: string, value: string, requestUrl: string): string {
  if (name === "location") return normLocation(value, requestUrl);
  if (name === "content-type") return value.trim().toLowerCase().replace(/\s*;\s*/g, ";");
  return value.trim();
}

/** Compare the selected headers that the recording has. */
export function compareHeaders(names: readonly string[], recorded: RequestEvent, got: globalThis.Headers, targetUrl: string): HeaderDiff[] {
  const out: HeaderDiff[] = [];
  const rh = recorded.response?.headers ?? {};
  for (const name of names) {
    const rv = headerJoined(rh, name);
    if (rv === null) continue;
    const gv = name === "set-cookie" ? (got.getSetCookie().join(", ") || null) : got.get(name);
    if (gv === null || normHeader(name, rv, recorded.url) !== normHeader(name, gv, targetUrl)) out.push({ name, recorded: rv, got: gv });
  }
  return out;
}

// ------------------------------------------------------------ sending

export type CheckOptions = {
  bundle: string;
  against: string;
  live: boolean;
  rate?: number | undefined;
  site?: string | undefined;
  filter?: string | undefined;
  withCookies: boolean;
  headers: readonly string[];
  configDir: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Tests: the HTTP client. */
  fetch?: HttpClient;
  /** Key rules (0.6-C); absent: every answer compared as before. */
  rules?: RuleSet;
  /** `--prefer` (0.6-S): overrides every rule's prefer. */
  prefer?: PreferMode;
  /** --live: the daemon's fetch stops (the CLI asks the running daemon); absent: as if no daemon runs. */
  guardState?: () => Promise<LiveGuardState>;
};

/** A fetch stop the daemon holds (docs/04 §26): the site, the rule, the response that fired it and its session. */
export type LiveStop = { site: string; rule: string; request: string; session: string; reason: string };

/** What a live check knows of the daemon's guard: not running, or its fetch stops. */
export type LiveGuardState = { running: false } | { running: true; stops: LiveStop[] };

/** Reasons a recorded body cannot be compared (not a difference). */
const EMPTY_BY_DESIGN = new Set(["no-content", "not-modified", "redirect"]);

function targetUrl(base: URL, recordedUrl: string): string {
  const u = new URL(recordedUrl);
  const prefix = base.pathname.replace(/\/+$/, "");
  return `${base.origin}${prefix}${u.pathname}${u.search}`;
}

function requestHeaders(r: RequestEvent, withCookies: boolean): globalThis.Headers {
  const h = new Headers();
  for (const [name, v] of Object.entries(r.request.headers)) {
    const lower = name.toLowerCase();
    if (lower.startsWith(":") || NOT_SENT.has(lower) || (lower === "cookie" && !withCookies)) continue;
    for (const one of Array.isArray(v) ? v : [v]) {
      try {
        h.append(lower, one);
      } catch {
        // invalid name / value in the recording: not sent
      }
    }
  }
  return h;
}

type LiveGuard = {
  site: string;
  /** The pace: --rate (else LIVE_INTERVAL_MS), never below minIntervalMs. */
  intervalMs: number;
  /** config.json fetch.minIntervalMs of the site (sites.<s>.fetch over fetch). */
  minIntervalMs: number;
  /** --rate asked for a shorter interval than minIntervalMs. */
  capped: boolean;
  store: Store;
  /** When the previous request of this run ended (its answer read or failed), else null. */
  lastEndAt: number | null;
  /** 1.3-D (docs/04 §61.4): config.json `budgets`; a live request is counted against them and refused when one is used up. */
  budgets: HostBudget[];
};

function openLiveGuard(opts: CheckOptions, base: URL, manifestSite: string | null): LiveGuard {
  const site = opts.site ?? manifestSite;
  if (site === null) throw new TabcapError("usage", "--live needs a stored site to count requests against", "Pass --site <name> (see `tabcap site list`), or record the bundle in a session started with --site.");
  if (opts.rate !== undefined && !(Number.isFinite(opts.rate) && opts.rate > 0)) throw new TabcapError("usage", "--rate must be a positive number of requests per second", "e.g. --rate 1");
  const store = Store.open(opts.configDir);
  const row = store.site(site);
  if (row === null) {
    store.close();
    throw new TabcapError("not-found", `no site "${site}" in the store`, "Run `tabcap site list`; add the site with `tabcap site add` first.");
  }
  // docs/04 §26: the same site rule as tabcap fetch and the guard (subdomains count).
  const hosts = siteHosts(row.entryUrl, row.domains);
  if (!hostInSite(base.hostname, hosts)) {
    store.close();
    throw new TabcapError("usage", `${base.hostname} is not one of the domains of site "${site}" or a subdomain of one (${hosts.join(", ")})`, "Check --against, or add the domain to the site (tabcap site remove + add with --domains).");
  }
  // docs/04 §26: the command line cannot get around the fetch pacing (owner's red line).
  let minIntervalMs: number;
  let budgets: HostBudget[];
  try {
    minIntervalMs = readFetchConfig(join(opts.configDir, "config.json"), site).minIntervalMs;
    budgets = readBudgets(join(opts.configDir, "config.json"));
  } catch (e) {
    store.close();
    throw e;
  }
  const asked = opts.rate === undefined ? LIVE_INTERVAL_MS : Math.ceil(1000 / opts.rate);
  return { site, intervalMs: Math.max(asked, minIntervalMs), minIntervalMs, capped: opts.rate !== undefined && asked < minIntervalMs, store, lastEndAt: null, budgets };
}

/** The daemon's fetch stop that covers this live check (the site, or the target's host:port as a stop key), else null. */
function stopFor(state: LiveGuardState, site: string, base: URL): LiveStop | null {
  if (!state.running) return null;
  return state.stops.find((s) => s.site === site || s.site === base.host) ?? null;
}

function liveStoppedError(s: LiveStop): TabcapError {
  const flag = s.session === "default" ? "" : ` --session ${s.session}`;
  return new TabcapError(
    "guard.stopped",
    `replay check --live refused: fetches on ${s.site} are stopped (rule ${s.rule} fired on ${s.request})`,
    `Look at the stopped response first (\`tabcap net body ${s.request}${flag}\`); continue only when the human (or you, after checking) decides to: \`tabcap guard resume --site ${s.site}\`, then run the check again.`,
    { site: s.site, reason: s.reason, rule: s.rule, request: s.request },
  );
}

export async function check(opts: CheckOptions): Promise<CheckResult> {
  let base: URL;
  try {
    base = new URL(opts.against);
  } catch {
    throw new TabcapError("usage", `--against is not a URL: ${opts.against}`, `Pass the replay server or target origin, e.g. ${DEFAULT_AGAINST}.`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new TabcapError("usage", `--against must be http(s): ${opts.against}`, `e.g. ${DEFAULT_AGAINST}`);
  const loopback = isLoopbackHost(base.hostname);
  if (!loopback && !opts.live) {
    throw new TabcapError(
      "usage",
      `refusing to send recorded requests to ${base.host}: not a loopback address`,
      "Replay offline first: `tabcap replay serve <bundle>` and check against it (docs/03 §4: replay offline first). Against a real site only with --live, which is paced and counted per site.",
    );
  }
  const reader = BundleReader.open(opts.bundle);
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = opts.now ?? Date.now;
  const guard = !loopback && opts.live ? openLiveGuard(opts, base, reader.manifest.session.site) : null;
  // 0.4-D: the account's pool proxy, as the browser session used it (system / none / unbound: none).
  let egress: AccountProxy | null = null;
  try {
    egress = guard === null ? null : accountProxy(opts.configDir, guard.site, reader.manifest.session.site === guard.site ? reader.manifest.session.account : null);
  } catch (e) {
    guard?.store.close();
    throw e;
  }
  // A fetch stop the daemon holds on the site refuses the live check before anything is sent.
  let daemonRunning = true;
  if (guard !== null) {
    try {
      const state = opts.guardState === undefined ? { running: false as const } : await opts.guardState();
      const stop = stopFor(state, guard.site, base);
      if (stop !== null) throw liveStoppedError(stop);
      daemonRunning = state.running;
    } catch (e) {
      guard.store.close();
      throw e;
    }
  }
  const warnings: string[] = [];
  if (!reader.isComplete()) warnings.push("bundle is not finished: recording in progress or interrupted");
  if (guard !== null) {
    if (guard.capped) warnings.push(`--rate ${opts.rate ?? ""} is faster than fetch.minIntervalMs of site ${guard.site} (${guard.minIntervalMs} ms): paced at one request per ${guard.intervalMs} ms instead`);
    warnings.push(`live target: requests paced at one per ${guard.intervalMs} ms after the previous answer (fetch.minIntervalMs of site ${guard.site}: ${guard.minIntervalMs} ms) and counted for site ${guard.site}`);
    if (!daemonRunning) warnings.push("the daemon is not running: this live check is not under its guard, so fetch stops and stop rules are not checked");
  }
  if (egress !== null) warnings.push(`live target: sent through proxy ${egress.proxy} (account ${egress.site}.${egress.account})`);
  if (opts.withCookies) warnings.push("--with-cookies: the recorded cookie header is sent; it may have expired (docs/03 §4: sessions expire)");

  const { requests, skipped } = replayableRequests(reader);
  const rules = opts.rules ?? NO_RULES;
  const match = globMatcher(opts.filter);
  const inFilter = (r: RequestEvent): boolean => {
    if (match === null) return true;
    try {
      return match(new URL(r.url).pathname);
    } catch {
      return false;
    }
  };
  const shadowedAll = notPreferredOf(requests, reader, rules, opts.prefer);
  const shadowed = new Set(shadowedAll.map((x) => x.id));
  const chosen = requests.filter((r) => !shadowed.has(r.id) && inFilter(r));
  const notPreferred = shadowedAll.filter((x) => requests.some((r) => r.id === x.id && inFilter(r)));

  const rows: CheckRow[] = [];
  const plugins = chosen.some((r) => r.response?.decoded?.ok === true) ? decodePlugins(opts.configDir) : [];
  const decoder: Decoder = { host: new DecodeHost(), plugins, sessions: new Map(), plain: rules.rules.some((r) => r.response.compare === "status+decoded-body") ? new Plaintexts(opts.configDir) : null };
  try {
    for (const r of chosen) {
      const rule = pickRule(rules, r);
      const row = await checkOne(r, reader, base, opts, guard, sleep, now, egress, decoder, rule);
      rows.push(rules.rules.length > 0 ? { ...row, rule: rule.id } : row);
    }
  } finally {
    guard?.store.close();
    await decoder.host.close();
    await decoder.plain?.close();
  }
  const totals: CheckTotals = { requests: rows.length, same: 0, different: 0, errors: 0, unverified: 0, skipped: skipped.length };
  for (const row of rows) {
    if (row.result === "same") totals.same++;
    else if (row.result === "different") totals.different++;
    else if (row.result === "error") totals.errors++;
    else totals.unverified++;
  }
  return {
    bundle: opts.bundle,
    against: base.href,
    live: guard !== null,
    proxy: egress?.proxy ?? null,
    headers: [...opts.headers],
    totals,
    rows,
    skipped,
    warnings,
    rules: rulesInfo(rules),
    prefer: opts.prefer ?? null,
    notPreferred,
  };
}

/** Recordings `replay serve` would never answer with under the preference (none when every key is "recorded"). */
function notPreferredOf(requests: readonly RequestEvent[], reader: BundleReader, rules: RuleSet, prefer: PreferMode | undefined): NonNullable<CheckResult["notPreferred"]> {
  if ((prefer ?? "recorded") === "recorded" && rules.rules.every((r) => r.prefer === "recorded")) return [];
  const index = new ReplayIndex(requests, reader, { strict: [], matchCookies: false, rules, ...(prefer === undefined ? {} : { prefer }) });
  const out: NonNullable<CheckResult["notPreferred"]> = [];
  for (const rec of index.recordings) {
    const served = index.servedFor(rec);
    if (!served.includes(rec)) out.push({ id: rec.id, prefer: index.preferOf(rec), servedBy: served.map((x) => x.id) });
  }
  return out;
}

/** The `session_name` of a budget hit `replay check --live` counted. */
const LIVE_BUDGET_SESSION = "replay-check";

/** A row a used-up host budget refused: not sent, an error that says so (docs/04 §61.4). */
function budgetRow(row: CheckRow, st: BudgetState): CheckRow {
  const e = budgetRefusal(st, "this request was not sent");
  return { ...row, result: "error", error: `${e.code}: ${e.message}`, notes: [...row.notes, e.next] };
}

async function checkOne(
  r: RequestEvent,
  reader: BundleReader,
  base: URL,
  opts: CheckOptions,
  guard: LiveGuard | null,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
  egress: AccountProxy | null,
  decoder: Decoder,
  rule: CompiledRule,
): Promise<CheckRow> {
  const u = new URL(r.url);
  const row: CheckRow = { id: r.id, method: r.method, path: `${u.pathname}${u.search}`, status: { recorded: r.response?.status ?? null, got: null }, result: "same", diffs: {}, notes: [] };
  const target = targetUrl(base, r.url);
  const body = requestBodyBytes(r, reader);
  if ("missing" in body) row.notes.push(`request body missing in the recording (${body.missing}); sent without a body`);
  const bytes = "bytes" in body ? body.bytes : new Uint8Array(0);
  const method = r.method.toUpperCase();
  if (guard !== null) {
    // 1.3-D (docs/04 §61.4): the host budgets the daemon keeps, in the same store. A used-up one refuses the
    // row before the wait; the check and the hit are one transaction once its turn comes (another process may count too).
    const breq = budgetReq(target, method);
    const full = breq === null ? undefined : statesFor(guard.store, guard.budgets, breq, now()).find((x) => x.used >= x.limit);
    if (full !== undefined) return budgetRow(row, full);
    // Like tabcap fetch's limiter: the interval runs from the later of the previous start (this or another run) and end.
    // A budget's minIntervalMs raises the floor for its requests.
    const interval = Math.max(guard.intervalMs, breq === null ? 0 : (budgetPace(guard.budgets, breq) ?? 0));
    const lastStart = guard.store.requestCounter(guard.site, LIVE_SCOPE).lastRequestAt;
    const last = Math.max(lastStart ?? -Infinity, guard.lastEndAt ?? -Infinity);
    const wait = Number.isFinite(last) ? last + interval - now() : 0;
    if (wait > 0) await sleep(wait);
    if (breq !== null) {
      const a = admitHit(guard.store, guard.budgets, breq, now(), { session: LIVE_BUDGET_SESSION, reservation: null });
      if (a.refused !== null) return budgetRow(row, a.refused);
    }
    guard.store.noteRequest(guard.site, LIVE_SCOPE, now());
  }
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(target, {
      method,
      headers: requestHeaders(r, opts.withCookies),
      redirect: "manual",
      ...(bytes.length > 0 && method !== "GET" && method !== "HEAD" ? { body: bytes } : {}),
      ...(egress === null ? {} : { proxy: egress.url }),
    });
  } catch (e) {
    if (guard !== null) guard.lastEndAt = now();
    row.result = "error";
    const msg = e instanceof Error ? e.message : String(e);
    row.error = egress === null ? msg : egress.scrub(msg); // a proxy error may echo the credentialed URL
    return row;
  }
  row.status.got = res.status;
  // A replay server says which recording it served; with repeated keys a used server is offset.
  const servedId = /^(r-\d+);n=\d+(?:;|$)/.exec(res.headers.get("x-tabcap-replay") ?? "")?.[1];
  if (servedId !== undefined && servedId !== r.id) row.notes.push(`the replay server answered with ${servedId} (same match key, cycling); restart it for a one-to-one check`);
  const got = new Uint8Array(await res.arrayBuffer());
  if (guard !== null) guard.lastEndAt = now();
  if (got.length > MAX_RESPONSE_BYTES) row.notes.push(`answer over ${MAX_RESPONSE_BYTES} bytes`);
  if (res.status !== row.status.recorded) row.diffs.status = true;
  const hd = compareHeaders(opts.headers, r, res.headers, target);
  if (hd.length > 0) row.diffs.headers = hd;

  const resp = r.response;
  let bodyChecked = false;
  if (rule.response.compare === "status") {
    bodyChecked = true;
    row.notes.push(`body not compared (rule ${rule.id}: compare "status")`);
  } else if (rule.response.compare === "status+decoded-body") {
    const d = await decodedBodies(r, reader, res, got, decoder, rule);
    if ("note" in d) row.notes.push(d.note);
    else {
      bodyChecked = true;
      row.notes.push(`body compared as decoded by ${d.by} (plugin:${d.by}; rule ${rule.id})`);
      const bd = compareBodies(d.recorded, d.mime, d.got, rule);
      if (bd !== null) row.diffs.body = bd;
    }
  } else if (resp?.body) {
    const rec = reader.readBlob(resp.body.blob);
    if (rec === null) row.notes.push("recorded body blob is missing; body not compared");
    else {
      bodyChecked = true;
      const dec = await decodedPair(r, reader, res, got, decoder);
      if (dec.note !== null) row.notes.push(dec.note);
      const bd = dec.pair !== null ? compareBodies(dec.pair.recorded, dec.pair.mime, dec.pair.got, rule) : compareBodies(rec, resp.mimeType ?? headerJoined(resp.headers, "content-type"), got, rule);
      if (bd !== null) row.diffs.body = bd;
    }
  } else if (resp?.bodyMissing) {
    if (EMPTY_BY_DESIGN.has(resp.bodyMissing.reason)) {
      bodyChecked = true;
      if (got.length > 0 && method !== "HEAD") row.diffs.body = { kind: "binary", recordedSha256: sha256Hex(new Uint8Array(0)), gotSha256: sha256Hex(got), recordedBytes: 0, gotBytes: got.length };
    } else row.notes.push(`recorded body missing (${resp.bodyMissing.reason}); body not compared`);
  } else {
    bodyChecked = true;
    if (got.length > 0 && method !== "HEAD") row.diffs.body = { kind: "binary", recordedSha256: sha256Hex(new Uint8Array(0)), gotSha256: sha256Hex(got), recordedBytes: 0, gotBytes: got.length };
  }
  if (Object.keys(row.diffs).length > 0) row.result = "different";
  else if (!bodyChecked) row.result = "unverified";
  return row;
}

type Decoder = { host: DecodeHost; plugins: readonly DecodePlugin[]; sessions: Map<string, DecodeSession>; plain: Plaintexts | null };

function answerHeaders(res: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });
  return headers;
}

/**
 * compare "status+decoded-body" (0.6-C): both bodies as one plugin decodes
 * them. The plugin is the rule's decodeWith, else the one of the recorded
 * view; the recorded side is the view when it is that plugin's, else the
 * recorded bytes decoded now. Any side that cannot be decoded: a note (the
 * row stays unverified).
 */
async function decodedBodies(
  r: RequestEvent,
  reader: BundleReader,
  res: Response,
  got: Uint8Array,
  decoder: Decoder,
  rule: CompiledRule,
): Promise<{ recorded: Uint8Array; got: Uint8Array; mime: string | null; by: string } | { note: string }> {
  const view = r.response?.decoded;
  const name = rule.response.decodeWith ?? (view?.ok === true ? view.by : null);
  const pre = `rule ${rule.id} compares decoded bodies`;
  if (name === null) return { note: `${pre}, but the recording has no decoded response view and the rule names no decodeWith plugin; body not compared` };
  const plain = decoder.plain;
  if (plain === null) return { note: `${pre}: no decoder; body not compared` };
  const why = plain.problem(name);
  if (why !== null) return { note: `${pre}: ${why}; body not compared` };
  const resp = r.response;
  let recorded: { bytes: Uint8Array; mime: string | null } | null = null;
  if (view !== undefined && view.ok && view.by === name) {
    const p = decodedPayload(reader, view);
    if (p === null) return { note: `${pre}: the recorded decoded view of ${name} is missing; body not compared` };
    recorded = { bytes: p.bytes, mime: p.mime };
  } else {
    const blob = resp?.body ? reader.readBlob(resp.body.blob) : null;
    if (blob === null || resp === null) return { note: `${pre}: the recorded body is missing; body not compared` };
    const d = await plain.decode(name, { direction: "response", id: r.id, url: r.url, method: r.method, requestHeaders: r.request.headers, response: { status: resp.status, headers: resp.headers }, body: blob, mime: resp.mimeType ?? headerJoined(resp.headers, "content-type") });
    if ("error" in d) return { note: `${pre}: the recorded body: ${d.error}; body not compared` };
    recorded = d;
  }
  const g = await plain.decode(name, { direction: "response", id: r.id, url: r.url, method: r.method, requestHeaders: r.request.headers, response: { status: res.status, headers: answerHeaders(res) }, body: got, mime: res.headers.get("content-type") });
  if ("error" in g) return { note: `${pre}: the answer: ${g.error}; body not compared` };
  return { recorded: recorded.bytes, got: g.bytes, mime: recorded.mime, by: name };
}

/**
 * Both plaintexts when the recording has a decoded view and its plugin decodes
 * the answer too; else null with a note saying why the originals are compared
 * (compare "status+body", the default; "status+decoded-body" is decodedBodies above).
 */
async function decodedPair(
  r: RequestEvent,
  reader: BundleReader,
  res: Response,
  got: Uint8Array,
  decoder: Decoder,
): Promise<{ pair: { recorded: Uint8Array; got: Uint8Array; mime: string | null } | null; note: string | null }> {
  const d = r.response?.decoded;
  if (d === undefined || !d.ok) return { pair: null, note: null };
  const recorded = decodedPayload(reader, d);
  if (recorded === null) return { pair: null, note: `the recorded decoded view of ${d.by} is missing; original bodies compared` };
  const plugin = decoder.plugins.find((p) => p.name === d.by);
  if (plugin === undefined) return { pair: null, note: `the recording was decoded by ${d.by}, which is not an enabled decode plugin here; original bodies compared` };
  let session = decoder.sessions.get(plugin.name);
  if (session === undefined) {
    session = new DecodeSession(decoder.host, [plugin]);
    decoder.sessions.set(plugin.name, session);
  }
  if (session.isDisabled(plugin.name)) return { pair: null, note: `decode plugin ${plugin.name} was disabled after repeated failures; original bodies compared` };
  const headers = answerHeaders(res);
  const out = await session.decode({
    direction: "response",
    id: r.id,
    url: r.url,
    method: r.method,
    requestHeaders: r.request.headers,
    response: { status: res.status, headers },
    body: got,
    mime: res.headers.get("content-type"),
  });
  if (out === null) return { pair: null, note: `decode plugin ${plugin.name} does not take this answer (match); original bodies compared` };
  if (!out.ok) return { pair: null, note: `decode plugin ${plugin.name} could not decode the answer (${out.error}); original bodies compared` };
  return { pair: { recorded: recorded.bytes, got: out.body, mime: recorded.mime }, note: `body compared as decoded by ${plugin.name} (plugin:${plugin.name})` };
}

// ------------------------------------------------------------ text

function cut(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function detail(row: CheckRow): string {
  if (row.error !== undefined) return `error: ${row.error}`;
  const parts: string[] = [];
  if (row.diffs.status) parts.push(`status ${row.status.recorded ?? "-"} → ${row.status.got ?? "-"}`);
  for (const h of row.diffs.headers ?? []) parts.push(`${h.name}: ${cut(h.recorded, 40)} → ${cut(h.got ?? "(absent)", 40)}`);
  const b = row.diffs.body;
  if (b?.kind === "json") parts.push(`body ${b.count} field(s): ${b.fields.slice(0, 3).map((f) => `${f.path} ${f.kind}`).join(", ")}${b.count > 3 ? ", …" : ""}`);
  else if (b?.kind === "not-json") parts.push(`body: ${b.detail}`);
  else if (b !== undefined) parts.push(`body ${b.kind} ${b.recordedBytes} → ${b.gotBytes} bytes, sha256 differs`);
  parts.push(...row.notes);
  return parts.join("; ");
}

/**
 * `replay check --text` (0.7-E, like the other analyze `--text` reports): one
 * line per row that is not `same` (id, method, path, status, result, what
 * differs), then the totals; the JSON envelope is the default.
 */
export function renderCheckText(r: CheckResult): string {
  const lines: string[] = [`replay check ${r.bundle} against ${r.against}${r.live ? " (live)" : ""}`];
  const notSame = r.rows.filter((row) => row.result !== "same");
  for (const row of notSame) {
    const d = detail(row);
    lines.push(`${row.id} ${row.method} ${cut(row.path, 80)} ${row.status.recorded ?? "-"}→${row.status.got ?? "-"} ${row.result}${d === "" ? "" : `: ${d}`}`);
  }
  if (notSame.length === 0 && r.rows.length > 0) lines.push(`(all ${r.rows.length} checked request(s) same)`);
  const t = r.totals;
  lines.push(`totals: ${t.requests} request(s), ${t.same} same, ${t.different} different, ${t.errors} error(s), ${t.unverified} unverified, ${t.skipped} skipped (not replayable)`);
  const ri = r.rules;
  if (ri !== undefined && ri.source !== "none") lines.push(`rules: ${ri.rules} from ${ri.source === "file" ? (ri.file ?? "") : `config.json${ri.site === null || ri.site === undefined ? "" : ` (site ${ri.site})`}`}`);
  const np = r.notPreferred ?? [];
  if (np.length > 0) lines.push(`not preferred: ${np.length} recording(s) not sent (${np.slice(0, 5).map((x) => `${x.id} prefer ${x.prefer} → ${x.servedBy.join(",")}`).join("; ")}${np.length > 5 ? "; …" : ""})`);
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  return lines.join("\n");
}
