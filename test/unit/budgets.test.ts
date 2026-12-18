// 1.3-D host request budgets (docs/04 §61, docs/05 s87): config.json
// `budgets` parsing (untrusted input → bad-input naming the key), host / path /
// method matching, the sliding window and `until` on a fake clock, admission
// and counting in the store (a fetch is counted once; two fetches cannot both
// take the last request), the daemon flow on a fake browser (refused before
// anything reaches the wire, page requests counted and `over`, images not
// counted), the pacing floor with fetch.minIntervalMs, coexistence with the
// account budget (pool.budget), `status`, and `replay check --live`.
// Oracles: the fake clock, the fake browser's wire log (`seen`), the store rows.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../../src/daemon/capture/recorder.ts";
import { Tabs } from "../../src/daemon/browser/targets.ts";
import { HostLimiter, type Clock } from "../../src/daemon/fetch/limiter.ts";
import { FETCH_MARKER } from "../../src/daemon/fetch/spec.ts";
import {
  admitHit,
  allStates,
  BUDGET_NOTE,
  budgetField,
  budgetHostMatches,
  budgetMatches,
  budgetPace,
  budgetReq,
  budgetState,
  countableReq,
  countHit,
  hostBudgetBlock,
  navBudgetFields,
  noteBudgetRequest,
  pacedBy,
  pathGlob,
  refuseBudgetNavigation,
  statusBudgets,
} from "../../src/daemon/budgets.ts";
import { handleCommand } from "../../src/daemon/main.ts";
import { Daemon } from "../../src/daemon/state.ts";
import { Store, type BudgetHit } from "../../src/daemon/store/db.ts";
import { fetchRun } from "../../src/daemon/tools/fetch.ts";
import { withBudgets, type StatusAnswer } from "../../src/daemon/tools/status.ts";
import { parseBudgets, readBudgets, type HostBudget } from "../../src/shared/config.ts";
import { TabcapError } from "../../src/shared/envelope.ts";
import { isRecord } from "../../src/shared/json.ts";
import { paths } from "../../src/shared/paths.ts";
import type { AttachedTarget, CdpEvent, CdpParams, CdpResult, Transport } from "../../src/daemon/transport/types.ts";
import type { HttpClient } from "../../src/daemon/pool/proxy.ts";
import { check } from "../../src/replay/check.ts";
import { buildReplayBundle, FEED } from "./_replay.ts";

const roots: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  roots.push(d);
  return d;
};
// Stores the daemon-flow tests leave open: closed before their directory goes (Windows refuses to remove an open file).
const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const errOf = (fn: () => unknown): TabcapError | null => {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof TabcapError) return e;
    throw e;
  }
};

const B = (o: Partial<HostBudget> & Pick<HostBudget, "name" | "host" | "limit">): HostBudget => ({ path: null, method: null, windowS: 3600, minIntervalMs: null, ...o });
const T0 = 1_800_000_000_000;

describe("config.json budgets (docs/04 §61.1)", () => {
  test("a full entry, the defaults, case of host and method", () => {
    expect(parseBudgets(undefined)).toEqual([]);
    expect(parseBudgets(null)).toEqual([]);
    expect(parseBudgets([{ name: "list-pages", host: "Bank.Example", path: "/api/list/**", method: "post", limit: 40, windowS: 600, minIntervalMs: 5000 }, { name: "all", host: "*.example.com", limit: 1 }])).toEqual([
      { name: "list-pages", host: "bank.example", path: "/api/list/**", method: "POST", limit: 40, windowS: 600, minIntervalMs: 5000 },
      { name: "all", host: "*.example.com", path: null, method: null, limit: 1, windowS: 3600, minIntervalMs: null },
    ]);
  });

  test("a wrong entry is bad-input naming the entry and the key (s87 step 7)", () => {
    const msg = (raw: unknown) => {
      const e = errOf(() => parseBudgets(raw));
      return e === null ? null : `${e.code} ${e.message}`;
    };
    expect(msg({ name: "x" })).toBe("bad-input config.json budgets is invalid");
    expect(msg([3])).toBe("bad-input config.json budgets[0] is invalid");
    expect(msg([{ host: "a.example", limit: 3 }])).toBe("bad-input config.json budgets[0].name is invalid");
    expect(msg([{ name: "a", host: "a.example", limit: 0 }])).toBe("bad-input config.json budgets[0].limit is invalid");
    expect(msg([{ name: "a", host: "a.example", limit: 1.5 }])).toBe("bad-input config.json budgets[0].limit is invalid");
    expect(msg([{ name: "a", host: "a.example", limit: 3 }, { name: "a", host: "b.example", limit: 3 }])).toBe("bad-input config.json budgets[1].name: budget a is defined twice");
    expect(msg([{ name: "Big", host: "a.example", limit: 3 }])).toBe("bad-input config.json budgets[0].name is invalid");
    for (const host of ["a.example:8080", "https://a.example", "a.example/x", "*", "*.", "", "a..b", 7]) expect(msg([{ name: "a", host, limit: 3 }])).toBe("bad-input config.json budgets[0].host is invalid");
    for (const path of ["api", "/a?b=1", "/a b", "/a/***", 3]) expect(msg([{ name: "a", host: "a.example", path, limit: 3 }])).toBe("bad-input config.json budgets[0].path is invalid");
    expect(msg([{ name: "a", host: "a.example", method: "GE T", limit: 3 }])).toBe("bad-input config.json budgets[0].method is invalid");
    for (const windowS of [59, 86401, "3600", 100.5]) expect(msg([{ name: "a", host: "a.example", limit: 3, windowS }])).toBe("bad-input config.json budgets[0].windowS is invalid");
    expect(msg([{ name: "a", host: "a.example", limit: 3, minIntervalMs: -1 }])).toBe("bad-input config.json budgets[0].minIntervalMs is invalid");
    // a typo must not silently drop a setting
    expect(msg([{ name: "a", host: "a.example", limt: 3 }])).toBe("bad-input config.json budgets[0].limt is not a key of a budget (did you mean limit?)");
    expect(msg([{ name: "a", host: "a.example", limit: 3, zzz: 1 }])).toBe("bad-input config.json budgets[0].zzz is not a key of a budget");
    // a config error names the key to fix (it is the human's file; the refusal of a used-up budget never says so)
    expect(errOf(() => parseBudgets([{ name: "a", host: "a.example", limit: 0 }]))?.next).toContain("budgets[0].limit");
  });

  test("readBudgets: a file that is not JSON is the §44 error; no file is no budget", () => {
    const dir = tmp("tabcap-budgets-cfg-");
    const f = join(dir, "config.json");
    expect(readBudgets(f)).toEqual([]);
    writeFileSync(f, '{"budgets": [}');
    expect(errOf(() => readBudgets(f))?.code).toBe("bad-input");
  });
});

describe("matching (docs/04 §61.1)", () => {
  test("host: exact, or *.domain for subdomains only", () => {
    expect(budgetHostMatches({ host: "bank.example" }, "bank.example")).toBe(true);
    expect(budgetHostMatches({ host: "bank.example" }, "www.bank.example")).toBe(false);
    expect(budgetHostMatches({ host: "*.example.com" }, "a.example.com")).toBe(true);
    expect(budgetHostMatches({ host: "*.example.com" }, "a.b.example.com")).toBe(true);
    expect(budgetHostMatches({ host: "*.example.com" }, "example.com")).toBe(false);
    expect(budgetHostMatches({ host: "*.example.com" }, "badexample.com")).toBe(false);
    // any port, case and a trailing dot of the URL do not matter
    expect(budgetReq("http://BANK.example.:8443/a?x=1", "post")).toEqual({ host: "bank.example", path: "/a", method: "POST" });
    expect(budgetReq("data:text/plain,hi", "GET")).toBeNull();
    expect(budgetReq("not a url", "GET")).toBeNull();
  });

  test("path: * stays in one segment, ** crosses /, a trailing /** covers the path itself; case ignored; query not looked at", () => {
    expect(pathGlob("/api/*/list").test("/api/v1/list")).toBe(true);
    expect(pathGlob("/api/*/list").test("/api/v1/x/list")).toBe(false);
    expect(pathGlob("/api/**/list").test("/api/v1/x/list")).toBe(true);
    expect(pathGlob("/api/list/**").test("/api/list")).toBe(true);
    expect(pathGlob("/api/list/**").test("/api/list/2/rows")).toBe(true);
    expect(pathGlob("/api/list/**").test("/api/lists")).toBe(false);
    expect(pathGlob("/api/list").test("/API/List")).toBe(true);
    expect(pathGlob("/a.b").test("/aXb")).toBe(false);
    const b = B({ name: "x", host: "bank.example", path: "/api/list", method: "POST", limit: 1 });
    expect(budgetMatches(b, { host: "bank.example", path: "/api/list", method: "POST" })).toBe(true);
    expect(budgetMatches(b, { host: "bank.example", path: "/api/list", method: "GET" })).toBe(false);
    const r = budgetReq("https://bank.example/api/list?page=2", "POST");
    expect(r !== null && budgetMatches(b, r)).toBe(true);
  });

  test("counted request types: document / xhr / fetch, no preflight, no image", () => {
    const e = (type: string, url = "https://bank.example/a") => ({ type: type as "fetch", url, method: "GET" });
    expect(countableReq(e("document"))).not.toBeNull();
    expect(countableReq(e("xhr"))).not.toBeNull();
    expect(countableReq(e("fetch"))).not.toBeNull();
    for (const t of ["image", "script", "stylesheet", "font", "other", "websocket"]) expect(countableReq(e(t))).toBeNull();
    expect(countableReq(e("fetch"), { initiator: { type: "preflight" } })).toBeNull();
  });
});

describe("sliding window and until (fake clock)", () => {
  const b = B({ name: "w", host: "h.example", limit: 3, windowS: 60 });
  const hit = (at: number, path = "/x"): BudgetHit => ({ at, host: "h.example", path, method: "GET" });

  test("used counts the hits of the last windowS seconds; until is when the next request is allowed again", () => {
    const hits = [hit(T0), hit(T0 + 10_000), hit(T0 + 20_000)];
    expect(budgetState(b, [], T0)).toEqual({ name: "w", limit: 3, used: 0, remaining: 3, windowS: 60, until: null });
    // two used: until is when the oldest leaves
    expect(budgetState(b, hits.slice(0, 2), T0 + 15_000)).toEqual({ name: "w", limit: 3, used: 2, remaining: 1, windowS: 60, until: T0 + 60_000 });
    // used up: the oldest leaves at T0 + 60 s, and then one is free
    expect(budgetState(b, hits, T0 + 30_000)).toEqual({ name: "w", limit: 3, used: 3, remaining: 0, windowS: 60, until: T0 + 60_000 });
    expect(budgetState(b, hits, T0 + 59_999).used).toBe(3);
    expect(budgetState(b, hits, T0 + 60_000)).toMatchObject({ used: 2, remaining: 1, until: T0 + 70_000 });
    // order of the rows does not matter; other hosts are not counted
    expect(budgetState(b, [hits[2], hits[0], { ...hit(T0 + 1), host: "other.example" }, hits[1]].filter((x) => x !== undefined), T0 + 30_000).used).toBe(3);
  });

  test("over the limit (the page went past it): until is when used drops below the limit, not when the oldest leaves", () => {
    const hits = [0, 5_000, 10_000, 15_000, 20_000].map((d) => hit(T0 + d));
    // 5 used of 3: two have to leave first; the third oldest (T0 + 10 s) leaves at T0 + 70 s
    expect(budgetState(b, hits, T0 + 30_000)).toEqual({ name: "w", limit: 3, used: 5, remaining: 0, windowS: 60, until: T0 + 70_000 });
    expect(budgetState(b, hits, T0 + 69_999).used).toBe(3);
    expect(budgetState(b, hits, T0 + 70_000).used).toBe(2);
  });

  test("several budgets on one request; status rows; budget vs budgets in answers", () => {
    const list = B({ name: "list", host: "h.example", path: "/api/list", limit: 2, windowS: 60 });
    const host = B({ name: "host", host: "h.example", limit: 100, windowS: 3600 });
    const r = { host: "h.example", path: "/api/list", method: "GET" };
    expect([list, host].filter((x) => budgetMatches(x, r)).map((x) => x.name)).toEqual(["list", "host"]);
    const st = budgetState(list, [hit(T0, "/api/list")], T0);
    expect(budgetField([])).toEqual({});
    expect(budgetField([st])).toEqual({ budget: st });
    expect(budgetField([st, st])).toEqual({ budgets: [st, st] });
  });
});

function store(): Store {
  return Store.open(join(tmp("tabcap-budgets-store-"), "config"));
}

describe("admission and counting in the store", () => {
  const list = B({ name: "list", host: "h.example", path: "/api/list", limit: 3, windowS: 60 });
  const req = { host: "h.example", path: "/api/list", method: "POST" };

  test("three admitted (the third reaches the limit), the fourth refused and not written; a refusal names until", () => {
    const s = store();
    const a = [1, 2, 3].map((i) => admitHit(s, [list], req, T0 + i * 1000, { session: "s1", reservation: null }));
    expect(a.map((x) => [x.refused, x.states[0]?.remaining, x.reached.map((y) => y.name)])).toEqual([
      [null, 2, []],
      [null, 1, []],
      [null, 0, ["list"]],
    ]);
    const four = admitHit(s, [list], req, T0 + 4000, { session: "s1", reservation: null });
    expect(four.refused).toEqual({ name: "list", limit: 3, used: 3, remaining: 0, windowS: 60, until: T0 + 61_000 });
    expect(s.budgetHitsSince(0)).toHaveLength(3);
    // a request no budget matches is neither refused nor written
    expect(admitHit(s, [list], { ...req, path: "/api/other" }, T0 + 4000, { session: "s1", reservation: null })).toEqual({ refused: null, states: [], reached: [] });
    expect(s.budgetHitsSince(0)).toHaveLength(3);
    // the window moves on: at T0 + 61 s the first hit left, one request is allowed
    expect(admitHit(s, [list], req, T0 + 61_000, { session: "s1", reservation: null }).refused).toBeNull();
    s.close();
  });

  test("two store connections on one file (daemon and replay check --live): the second sees the first's hit", () => {
    const dir = join(tmp("tabcap-budgets-two-"), "config");
    const a = Store.open(dir);
    const b = Store.open(dir);
    const one = B({ ...list, limit: 1 });
    expect(admitHit(a, [one], req, T0, { session: "s1", reservation: null }).refused).toBeNull();
    expect(admitHit(b, [one], req, T0 + 1, { session: null, reservation: null }).refused?.used).toBe(1);
    a.close();
    b.close();
  });

  test("a fetch is counted once: the recording confirms its reservation; a redirect target of the same fetch counts as its own request", () => {
    const s = store();
    expect(admitHit(s, [list], req, T0, { session: "s1", reservation: "bundle|c-3:f-1" }).states[0]?.used).toBe(1);
    // the recorder writes the fetch's request: confirmed, not counted again
    expect(countHit(s, [list], req, T0 + 100, { session: "s1", reservation: "bundle|c-3:f-1" })).toBeNull();
    expect(s.budgetHitsSince(0)).toHaveLength(1);
    // a second request of the same fetch (where a redirect led) is a request of its own
    expect(countHit(s, [list], req, T0 + 200, { session: "s1", reservation: "bundle|c-3:f-1" })?.states[0]?.used).toBe(2);
    // a page request: counted; the third reaches the limit, the fourth is over
    expect(countHit(s, [list], req, T0 + 300, { session: "s1", reservation: null })?.reached.map((x) => x.name)).toEqual(["list"]);
    const over = countHit(s, [list], req, T0 + 400, { session: "s1", reservation: null });
    expect(over?.over.map((x) => [x.name, x.used])).toEqual([["list", 4]]);
    // a fetch admitted but not sent gives its hit back
    admitHit(s, [B({ ...list, limit: 10 })], req, T0 + 500, { session: "s1", reservation: "bundle|c-4:f-1" });
    expect(s.budgetHitsSince(0)).toHaveLength(5);
    s.dropBudgetReservation("bundle|c-4:f-1");
    expect(s.budgetHitsSince(0)).toHaveLength(4);
    s.close();
  });

  test("a renamed budget keeps its count (rows hold the request, not the name); a narrowed path recounts; rows past a day go", () => {
    const s = store();
    for (let i = 0; i < 3; i++) countHit(s, [list], req, T0 + i, { session: "s1", reservation: null });
    expect(allStates(s, [B({ ...list, name: "renamed" })], T0 + 10)[0]).toMatchObject({ name: "renamed", used: 3 });
    expect(allStates(s, [B({ ...list, method: "GET" })], T0 + 10)[0]?.used).toBe(0);
    // kept: the longest window (86400 s) and a minute; the three rows are older than that now
    countHit(s, [list], req, T0 + 86_400_000 + 60_000 + 10, { session: "s1", reservation: null });
    expect(s.budgetHitsSince(0)).toHaveLength(1);
    s.close();
  });
});

describe("pacing: a budget's minIntervalMs raises fetch.minIntervalMs (fake clock)", () => {
  function fakeClock(): Clock & { advance: (ms: number) => Promise<void> } {
    const timers: Array<{ at: number; fire: () => void }> = [];
    let t = T0;
    const c = {
      now: () => t,
      sleep: (ms: number) => new Promise<void>((r) => timers.push({ at: t + ms, fire: r })),
      advance: async (ms: number) => {
        const end = t + ms;
        for (;;) {
          await Promise.resolve();
          await Bun.sleep(0);
          timers.sort((a, b) => a.at - b.at);
          const next = timers[0];
          if (next === undefined || next.at > end) break;
          timers.shift();
          t = next.at;
          next.fire();
        }
        t = end;
        await Bun.sleep(0);
      },
    };
    return c;
  }

  test("the larger of the two wins; a request no budget matches keeps the fetch pace", async () => {
    const budgets = [B({ name: "slow", host: "h.example", path: "/api/list", limit: 100, minIntervalMs: 5000 }), B({ name: "slower", host: "h.example", path: "/api/**", limit: 100, minIntervalMs: 7000 })];
    const r = { host: "h.example", path: "/api/list", method: "GET" };
    expect(budgetPace(budgets, r)).toBe(7000);
    expect(budgetPace(budgets, { ...r, host: "x.example" })).toBeNull();
    expect(pacedBy({ minIntervalMs: 3000, concurrency: 1 }, 7000)).toEqual({ minIntervalMs: 7000, concurrency: 1 });
    expect(pacedBy({ minIntervalMs: 9000, concurrency: 1 }, 7000)).toEqual({ minIntervalMs: 9000, concurrency: 1 });
    expect(pacedBy({ minIntervalMs: 3000, concurrency: 1 }, null)).toEqual({ minIntervalMs: 3000, concurrency: 1 });
    const c = fakeClock();
    const l = new HostLimiter(c);
    const pace = pacedBy({ minIntervalMs: 1000, concurrency: 1 }, budgetPace(budgets, r));
    const first = await l.acquire("h.example", pace, T0 + 60_000);
    first.release();
    let second: { waitedMs: number } | null = null;
    void l.acquire("h.example", pace, T0 + 60_000).then((s) => {
      second = s;
      s.release();
    });
    await c.advance(6999);
    expect(second).toBeNull();
    await c.advance(1);
    expect(second).toMatchObject({ waitedMs: 7000 });
  });
});

// ------------------------------------------------------------------ the daemon flow on a fake browser

type Served = { status: number; body: string; mime?: string };

/** A fake Chrome for the fetch helper (as in fetch06a.test.ts): running the helper emits the Network / Fetch events Chrome sends. */
function fakeBrowser(origin: string, serve: (url: string) => Served) {
  const listeners = new Set<(e: CdpEvent) => void>();
  const sent: Array<{ method: string; params: CdpParams }> = [];
  const scripts = new Map<string, { fn: string; spec: Record<string, unknown> }>();
  const bodies = new Map<string, string>();
  const seen: string[] = [];
  let n = 0;
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const l of [...listeners]) l({ method, params, sessionId: "S1" });
  };
  const target = (): AttachedTarget => ({ targetId: "T1", sessionId: "S1", type: "page", url: "about:blank", title: "", parentSessionId: null, openerId: null });
  const pausedFor = new Map<string, () => void>();
  const t: Transport = {
    kind: "direct",
    closed: new Promise<string>(() => undefined),
    send: async (method, params = {}): Promise<CdpResult> => {
      sent.push({ method, params });
      if (method === "Target.createTarget") return { targetId: "T1" };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.compileScript") {
        const src = String(params["expression"]);
        const fn = /^\(function (\w+)\(\)/.exec(src)?.[1] ?? "";
        const spec: unknown = JSON.parse(/const spec = (.*);\n/.exec(src)?.[1] ?? "{}");
        const id = String(100 + scripts.size);
        scripts.set(id, { fn, spec: isRecord(spec) ? spec : {} });
        return { scriptId: id };
      }
      if (method === "Runtime.runScript") return runHelper(String(params["scriptId"]));
      if (method === "Fetch.continueRequest") {
        pausedFor.get(String(params["requestId"]))?.();
        return {};
      }
      if (method === "Network.getResponseBody") return { body: bodies.get(String(params["requestId"])) ?? "", base64Encoded: false };
      return {};
    },
    onEvent: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onAttach: () => () => undefined,
    onDetach: () => () => undefined,
    attach: async () => target(),
    detach: async () => undefined,
    waitAttached: async () => target(),
    targets: () => [],
  };
  /** One request the page sends by itself (no helper): requestWillBeSent → response → finished. */
  function pageRequest(type: "XHR" | "Image" | "Document", url: string, method = "GET"): void {
    const rid = `P${++n}`;
    emit("Network.requestWillBeSent", { requestId: rid, loaderId: "L1", type, timestamp: n, wallTime: 1760600000 + n, initiator: { type: "other" }, request: { url, method, headers: {} } });
    seen.push(`${method} ${new URL(url).pathname}`);
    bodies.set(rid, "{}");
    emit("Network.responseReceived", { requestId: rid, type, timestamp: n + 0.1, response: { url, status: 200, statusText: "OK", headers: { "content-type": "application/json" }, mimeType: "application/json" } });
    emit("Network.loadingFinished", { requestId: rid, timestamp: n + 0.2 });
  }
  async function runHelper(scriptId: string): Promise<CdpResult> {
    const s = scripts.get(scriptId);
    if (s === undefined) throw new Error("no script");
    const url = String(s.spec["url"]);
    const method = String(s.spec["method"]);
    const rid = `R${++n}`;
    const headers: Record<string, string> = {};
    const same = new URL(url).origin === origin;
    if (same && typeof s.spec["marker"] === "string") headers[FETCH_MARKER] = s.spec["marker"];
    const initiator = { type: "script", stack: { callFrames: [{ functionName: s.fn, scriptId, url: "", lineNumber: 11, columnNumber: 9 }] } };
    emit("Network.requestWillBeSent", { requestId: rid, loaderId: "L1", type: "Fetch", timestamp: n, wallTime: 1760600000 + n, initiator, request: { url, method, headers } });
    const stageHeld = sent.some((x) => x.method === "Fetch.enable" && JSON.stringify(x.params).includes('"requestStage":"Request"'));
    if (stageHeld) {
      const continued = new Promise<void>((r) => pausedFor.set(`I${rid}`, r));
      emit("Fetch.requestPaused", { requestId: `I${rid}`, networkId: rid, resourceType: "Fetch", frameId: "T1", request: { url, method, headers } });
      await continued;
    }
    seen.push(`${method} ${new URL(url).pathname}`);
    const r = serve(url);
    bodies.set(rid, r.body);
    emit("Network.responseReceived", { requestId: rid, type: "Fetch", timestamp: n + 0.1, response: { url, status: r.status, statusText: "OK", headers: { "content-type": r.mime ?? "application/json" }, mimeType: r.mime ?? "application/json" } });
    emit("Network.loadingFinished", { requestId: rid, timestamp: n + 0.2 });
    return { result: { type: "object", value: { ok: true, status: r.status, type: "basic", redirected: false, url, bytes: r.body.length, marked: same } } };
  }
  return { t, seen, pageRequest };
}

const ORIGIN = "http://127.0.0.1:9";
const LIST: Record<string, unknown> = { name: "s87-list", host: "127.0.0.1", path: "/s87/api/list", limit: 3, windowS: 60, minIntervalMs: 0 };

async function budgetHome(config: Record<string, unknown>) {
  const root = tmp("tabcap-budgets-flow-");
  const p = paths({ TABCAP_HOME: root });
  mkdirSync(p.config, { recursive: true, mode: 0o700 });
  writeFileSync(p.configFile, JSON.stringify(config));
  const d = new Daemon(p);
  d.store = Store.open(p.config);
  opened.push(d.store);
  let now = T0;
  d.budgetClock = () => now;
  const fb = fakeBrowser(ORIGIN, () => ({ status: 200, body: '{"rows":[]}' }));
  const tabs = new Tabs(fb.t, false);
  const tab = await tabs.createTab("s1");
  tab.url = `${ORIGIN}/s87`;
  const rec = await Recorder.start({ session: "s1", dir: join(root, "bundle"), t: fb.t, tabs, browser: { version: "Chrome/155", userAgent: "UA", webdriver: "hidden" } });
  rec.onIndexed((e, ev) => noteBudgetRequest(d, rec, e, ev));
  d.recorders.set("s1", rec);
  return { d, rec, fb, tabs, b: { t: fb.t, tabs, console: null }, tick: (ms: number) => (now += ms), configFile: p.configFile };
}

function guardEvents(rec: Recorder): Record<string, unknown>[] {
  return readFileSync(join(rec.dir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l): unknown => JSON.parse(l))
    .filter(isRecord)
    .filter((e) => e["kind"] === "guard");
}

describe("the daemon flow (fake browser, s87 in small)", () => {
  test("fetch: remaining 2, 1, 0; the fourth is guard.budget and never reaches the wire; another path has no budget field", async () => {
    const { d, rec, fb, b, tick } = await budgetHome({ fetch: { minIntervalMs: 0 }, budgets: [LIST] });
    const answers: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const c = rec.cmdStart({ tab: null, argv: null, input: {} });
      answers.push(await fetchRun(d, b, { url: "/s87/api/list", method: "POST" }, "s1", { cmd: c }));
      tick(1000);
    }
    expect(answers.map((a) => (isRecord(a) && isRecord(a["budget"]) ? a["budget"]["remaining"] : "none"))).toEqual([2, 1, 0]);
    const c4 = rec.cmdStart({ tab: null, argv: null, input: {} });
    const refused = await fetchRun(d, b, { url: "/s87/api/list", method: "POST" }, "s1", { cmd: c4 }).catch((e: unknown) => e);
    expect(refused instanceof TabcapError && refused.code).toBe("guard.budget");
    if (!(refused instanceof TabcapError)) return;
    expect(refused.extra).toEqual({ budget: "s87-list", limit: 3, used: 3, remaining: 0, windowS: 60, until: T0 + 60_000 });
    expect(refused.next).not.toContain("config.json");
    expect(fb.seen.filter((x) => x === "POST /s87/api/list")).toHaveLength(3);
    // another path of the host: sent, no budget field
    const c5 = rec.cmdStart({ tab: null, argv: null, input: {} });
    const other = await fetchRun(d, b, { url: "/s87/api/other" }, "s1", { cmd: c5 });
    expect(isRecord(other) && ("budget" in other || "budgets" in other)).toBe(false);
    // a batch: the matching lines refused one by one, the others sent
    const c6 = rec.cmdStart({ tab: null, argv: null, input: {} });
    const batch = await fetchRun(d, b, { batch: [{ url: "/s87/api/list" }, { url: "/s87/api/other" }, { url: "/s87/api/list" }] }, "s1", { cmd: c6 });
    const lines = isRecord(batch) && Array.isArray(batch["batch"]) ? batch["batch"].filter(isRecord) : [];
    expect(lines.map((l) => (l["ok"] === true ? "ok" : isRecord(l["error"]) ? l["error"]["code"] : "?"))).toEqual(["guard.budget", "ok", "guard.budget"]);
    expect(fb.seen.filter((x) => x.endsWith("/s87/api/list"))).toHaveLength(3);
    await rec.stop();
    const g = guardEvents(rec).map((e) => (isRecord(e["detail"]) ? [e["detail"]["rule"], e["detail"]["decision"], e["detail"]["used"], e["detail"]["action"] ?? null] : null));
    expect(g).toEqual([
      ["host-budget", "limit-reached", 3, null],
      ["host-budget", "refused", 3, "fetch"],
      ["host-budget", "refused", 3, "fetch"],
      ["host-budget", "refused", 3, "fetch"],
    ]);
    // counted once each: three rows, no reservation left
    expect(d.store?.budgetHitsSince(0)).toHaveLength(3);
  });

  test("two fetches at once for the last request: exactly one is sent", async () => {
    const { d, rec, fb, b } = await budgetHome({ fetch: { minIntervalMs: 0, concurrency: 4 }, budgets: [{ ...LIST, limit: 1 }] });
    const c1 = rec.cmdStart({ tab: null, argv: null, input: {} });
    const c2 = rec.cmdStart({ tab: null, argv: null, input: {} });
    const both = await Promise.allSettled([fetchRun(d, b, { url: "/s87/api/list" }, "s1", { cmd: c1 }), fetchRun(d, b, { url: "/s87/api/list" }, "s1", { cmd: c2 })]);
    expect(both.map((x) => (x.status === "fulfilled" ? "sent" : x.reason instanceof TabcapError ? x.reason.code : "?")).sort()).toEqual(["guard.budget", "sent"]);
    expect(fb.seen).toEqual(["GET /s87/api/list"]);
    await rec.stop();
    expect(d.store?.budgetHitsSince(0)).toHaveLength(1);
  });

  test("the page's own requests: counted when recorded (images are not); past the limit they are `over`", async () => {
    const { d, rec, fb } = await budgetHome({ budgets: [LIST, { name: "s87-host", host: "127.0.0.1", limit: 100, windowS: 60 }] });
    fb.pageRequest("Document", `${ORIGIN}/s87`);
    fb.pageRequest("Image", `${ORIGIN}/s87/a.png`);
    for (let i = 0; i < 5; i++) fb.pageRequest("XHR", `${ORIGIN}/s87/api/list`, "POST");
    await rec.stop();
    const states = allStates(d.store ?? store(), [B({ name: "s87-host", host: "127.0.0.1", limit: 100, windowS: 60 })], T0);
    // document + 5 XHR; the image is not counted
    expect(states[0]?.used).toBe(6);
    const g = guardEvents(rec)
      .map((e) => (isRecord(e["detail"]) ? `${e["detail"]["budget"]}:${e["detail"]["decision"]}:${e["detail"]["used"]}` : ""))
      .filter((x) => x.startsWith("s87-list"));
    expect(g).toEqual(["s87-list:limit-reached:3", "s87-list:over:4", "s87-list:over:5"]);
    expect(fb.seen.filter((x) => x.endsWith("/s87/api/list"))).toHaveLength(5);
  });

  test("page commands: refused on a used-up host (a path-scoped budget too); navigate goes by its target; reload by the tab; not a page command: not refused", async () => {
    const { d, rec, tick } = await budgetHome({ budgets: [LIST] });
    const list = parseBudgets([LIST]);
    for (let i = 0; i < 3; i++) countHit(d.store ?? store(), list, { host: "127.0.0.1", path: "/s87/api/list", method: "POST" }, T0, { session: "s1", reservation: null });
    tick(1000);
    const onHost = `${ORIGIN}/s87`;
    for (const action of ["click", "fill", "type", "press", "select", "hover", "upload", "evaluate", "resize", "emulate", "permission", "dialog"]) {
      expect([action, hostBudgetBlock(d, "s1", action, {}, onHost)?.code ?? null]).toEqual([action, "guard.budget"]);
    }
    expect(hostBudgetBlock(d, "s1", "click", {}, "http://localhost:9/s87")).toBeNull();
    expect(hostBudgetBlock(d, "s1", "click", {}, null)).toBeNull();
    for (const action of ["snapshot", "html", "net.list", "screenshot", "fetch", "go"]) expect(hostBudgetBlock(d, "s1", action, {}, onHost)).toBeNull();
    expect(hostBudgetBlock(d, "s1", "navigate", { url: `${ORIGIN}/s87/api/list` }, null)?.extra).toEqual({ budget: "s87-list", limit: 3, used: 3, remaining: 0, windowS: 60, until: T0 + 60_000 });
    expect(hostBudgetBlock(d, "s1", "navigate", { url: `${ORIGIN}/s87/api/other` }, onHost)).toBeNull();
    expect(hostBudgetBlock(d, "s1", "reload", {}, `${ORIGIN}/s87/api/list`)?.code).toBe("guard.budget");
    expect(hostBudgetBlock(d, "s1", "reload", {}, `${ORIGIN}/s87/api/other`)).toBeNull();
    // go: refused in its tab's turn once the history entry is known
    expect(errOf(() => refuseBudgetNavigation(d, "s1", `${ORIGIN}/s87/api/list`, "go"))?.code).toBe("guard.budget");
    expect(errOf(() => refuseBudgetNavigation(d, "s1", `${ORIGIN}/s87`, "go"))).toBeNull();
    // the window moved on: nothing refused
    tick(60_000);
    expect(hostBudgetBlock(d, "s1", "click", {}, onHost)).toBeNull();
    await rec.stop();
    expect(guardEvents(rec).filter((e) => isRecord(e["detail"]) && e["detail"]["decision"] === "refused")).toHaveLength(15);
  });

  test("a broken budgets entry refuses page commands with bad-input; counting keeps the last budgets it could read", async () => {
    const { d, rec, fb, configFile } = await budgetHome({ budgets: [LIST] });
    expect(hostBudgetBlock(d, "s1", "click", {}, `${ORIGIN}/s87`)).toBeNull();
    writeFileSync(configFile, JSON.stringify({ budgets: [{ ...LIST, limit: 0 }] }));
    const e = hostBudgetBlock(d, "s1", "click", {}, `${ORIGIN}/s87`);
    expect([e?.code, e?.message]).toEqual(["bad-input", "config.json budgets[0].limit is invalid"]);
    fb.pageRequest("XHR", `${ORIGIN}/s87/api/list`);
    await rec.stop();
    expect(d.store?.budgetHitsSince(0)).toHaveLength(1);
  });

  test("navigate / reload answers: budget of the target, budgetNote when the session does not record", async () => {
    const { d, rec } = await budgetHome({ budgets: [LIST] });
    expect(navBudgetFields(d, "s1", [`${ORIGIN}/s87/api/list`, null])).toEqual({ budget: { name: "s87-list", limit: 3, used: 0, remaining: 3, windowS: 60, until: null } });
    expect(navBudgetFields(d, "s1", [`${ORIGIN}/s87`, null])).toEqual({});
    await rec.stop();
    d.recorders.delete("s1");
    expect(navBudgetFields(d, "s1", [`${ORIGIN}/s87`, `${ORIGIN}/s87`])).toEqual({ budgetNote: BUDGET_NOTE });
    expect(navBudgetFields(d, "s1", ["http://localhost:9/x", null])).toEqual({});
  });

  test("with pool.budget: the host budget is reported first; each refuses on its own (handleCommand, no browser)", async () => {
    const { d, rec, tick } = await budgetHome({ pool: { budget: { requestsPerHour: 1 } }, budgets: [LIST] });
    const s = d.store ?? store();
    s.addSite({ name: "example", entryUrl: `${ORIGIN}/`, domains: [], username: "alice", password: "Pass-word-0001" });
    d.sites.set("s1", { site: "example", account: "alice", proxy: null });
    d.refreshSecrets();
    const run = (args: Record<string, unknown>) => handleCommand(d, { action: "navigate", args, session: "s1" }, () => undefined);
    // neither used up: the tool runs (and fails: no browser here)
    const free = await run({ url: `${ORIGIN}/s87/api/list` });
    expect(free.ok ? "ok" : free.error.code).toBe("not-running");
    s.noteAccountRequest("example", "alice");
    for (let i = 0; i < 3; i++) countHit(s, parseBudgets([LIST]), { host: "127.0.0.1", path: "/s87/api/list", method: "GET" }, T0, { session: "s1", reservation: null });
    tick(1);
    const both = await run({ url: `${ORIGIN}/s87/api/list` });
    expect(both.ok ? null : [both.error.code, both.error["budget"], both.error["account"]]).toEqual(["guard.budget", "s87-list", undefined]);
    const account = await run({ url: `${ORIGIN}/s87/api/other` });
    expect(account.ok ? null : [account.error.code, account.error["budget"], account.error["account"]]).toEqual(["guard.budget", undefined, "alice"]);
    // the host budget's rows are not the account's counter and the other way round
    expect(s.accountCounter("example", "alice").requests).toBe(1);
    expect(s.budgetHitsSince(0)).toHaveLength(3);
    await rec.stop();
  });
});

describe("status (docs/04 §61.3)", () => {
  const base = (): StatusAnswer => ({
    schema: "tabcap-status/0",
    daemon: { running: false, listener: "unix" },
    browser: { running: false, pid: null, mode: null, tabs: 0, webdriver: null, extraArgs: null, dropArgs: null, warnings: null, protectionLive: null },
    sessions: [],
    plugins: { decode: [], challenge: [] },
    handoff: [],
    config: { warnings: [], error: null },
    conflicts: [],
    next: null,
  });

  test("a row per budget; none configured: no section; a broken entry: a config warning", () => {
    const s = store();
    const list = parseBudgets([LIST, { name: "all", host: "*.example.com", limit: 10 }]);
    countHit(s, list, { host: "127.0.0.1", path: "/s87/api/list", method: "GET" }, T0, { session: "s1", reservation: null });
    expect(withBudgets(base(), s, () => list, T0 + 1).budgets).toEqual([
      { name: "s87-list", limit: 3, used: 1, remaining: 2, windowS: 60, until: T0 + 60_000, host: "127.0.0.1", path: "/s87/api/list", method: null },
      { name: "all", limit: 10, used: 0, remaining: 10, windowS: 3600, until: null, host: "*.example.com", path: null, method: null },
    ]);
    expect("budgets" in withBudgets(base(), s, () => [], T0)).toBe(false);
    const broken = withBudgets(base(), s, () => parseBudgets([{ name: "a" }]), T0);
    expect("budgets" in broken).toBe(false);
    expect(broken.config.warnings).toEqual(["config.json budgets[0].host is invalid; page commands and fetches are refused until it is fixed"]);
    expect(statusBudgets(null, () => list, T0)).toMatchObject({ budgets: [{ used: 0 }, { used: 0 }] });
    s.close();
  });
});

describe("replay check --live counts and obeys the budgets (docs/04 §61.4)", () => {
  /** Fake clock and network: each request takes 500 ms; the paths that went out are the oracle. */
  function rig() {
    const clock = { t: T0 };
    const sent: Array<{ at: number; path: string }> = [];
    const fetch: HttpClient = async (url) => {
      sent.push({ at: clock.t, path: new URL(String(url)).pathname });
      clock.t += 500;
      return new Response(FEED[0] ?? "{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    return { clock, sent, fetch, now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) };
  }

  async function live(config: Record<string, unknown>, r: ReturnType<typeof rig>, dir?: string) {
    const root = tmp("tabcap-budgets-replay-");
    const bundle = join(root, "b");
    await buildReplayBundle(bundle);
    const cfg = dir ?? join(root, "cfg");
    if (dir === undefined) {
      const s = Store.open(cfg);
      s.addSite({ name: "ex", entryUrl: "https://example.invalid/", domains: [], username: "u", password: "Site-pass-7kq" });
      s.close();
    }
    writeFileSync(join(cfg, "config.json"), JSON.stringify(config));
    const res = await check({ bundle, against: "https://example.invalid", live: true, site: "ex", filter: "/api/feed", withCookies: false, headers: [], configDir: cfg, fetch: r.fetch, now: r.now, sleep: r.sleep, guardState: async () => ({ running: true, stops: [] }) });
    return { res, cfg };
  }

  test("a used-up budget refuses the row before it is sent; the sent ones are counted in the store the daemon reads", async () => {
    const r = rig();
    const { res, cfg } = await live({ fetch: { minIntervalMs: 0 }, budgets: [{ name: "feed", host: "example.invalid", path: "/api/feed", limit: 2, windowS: 60 }] }, r);
    expect(r.sent.map((x) => x.path)).toEqual(["/api/feed", "/api/feed"]);
    // (the fake answers every request with the first recorded body, so the second compares as different)
    expect(res.rows.map((x) => x.result === "error")).toEqual([false, false, true]);
    expect(res.rows[2]?.error).toStartWith("guard.budget: host budget feed is used up: 2 of 2 requests in the last 60 s");
    const s = Store.open(cfg);
    expect(s.budgetHitsSince(0)).toHaveLength(2);
    s.close();
  });

  test("a budget's minIntervalMs raises the live check's floor", async () => {
    const r = rig();
    await live({ fetch: { minIntervalMs: 0 }, budgets: [{ name: "feed", host: "example.invalid", limit: 100, minIntervalMs: 7000 }] }, r);
    expect(r.sent.slice(1).map((x, i) => x.at - (r.sent[i]?.at ?? 0))).toEqual([7500, 7500]);
  });
});
