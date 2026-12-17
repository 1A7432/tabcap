// The daemon: one process, HTTP over a Unix socket (0600, in a 0700 dir), or
// on Windows over loopback TCP with a per-start bearer token (listener.ts).
//   POST /command {action, args, session, argv?} -> JSON envelope
//   POST /fetch   {session, url, ...}             -> JSON envelope (0.6-A: `tabcap fetch` for scripts)
//   GET  /status                                  -> JSON envelope
// Every response is passed through known-secret replacement. The log records
// actions and outcomes, never arguments.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { TOOL_VERSION } from "../bundle/manifest.ts";
import { TabcapError, daemonVersionFail, fail, ok, toFail, type Envelope, type FailEnvelope } from "../shared/envelope.ts";
import { envVar } from "../shared/env.ts";
import { isRecord } from "../shared/json.ts";
import { log } from "../shared/log.ts";
import type { Paths } from "../shared/paths.ts";
import { ACTION_COMMANDS, Daemon } from "./state.ts";
import { DEFAULT_FETCH_CREDENTIALS } from "./fetch/spec.ts";
import { BLOCKED_WHILE_WAITING, GUARD_JUDGE_MS, waitingError } from "./guard.ts";
import { Store } from "./store/db.ts";
import { screenshot } from "./tools/page.ts";
import { setLogScrubber } from "../shared/log.ts";
import { browserFacts, browserStop, SHUTDOWN_BROWSER_MS, stopWithin } from "./tools/browser.ts";
import { TOOLS } from "./tools/index.ts";
import { TEXT_ACTIONS } from "./tools/registry.ts";
import { scrubValue } from "./secrets.ts";
import { listen, newToken, type Listening } from "./listener.ts";
import { budgetBlock } from "./tools/pool.ts";
import { hostBudgetBlock, navBudgetFields } from "./budgets.ts";
import type { Tabs } from "./browser/targets.ts";
import { CdpClosedError, CdpError, CdpTimeoutError } from "./transport/direct/cdp.ts";
import { TRACE_PAUSED_NOTE } from "./trace/tracer.ts";
import { statusOf, type StatusDaemon } from "./tools/status.ts";
import { NOT_RECORDING_NEXT, type Downloads } from "./capture/downloads.ts";
import { changeField, decideChange, tabChangedError } from "./tools/drift.ts";

/** How often the daemon looks for proxies whose health check is due (pool.health.intervalS, down back-off). */
const HEALTH_TICK_MS = 15_000;

function toEnvelope(e: unknown): FailEnvelope {
  if (e instanceof CdpTimeoutError) return fail("timeout", e.message, "The browser did not answer in time; check the tab with `tabcap screenshot`, or retry.");
  if (e instanceof CdpClosedError) return fail("not-running", e.message, "The browser connection is gone; run `tabcap browser start`.");
  if (e instanceof CdpError) return fail("cdp", e.message, "Retry; if the page changed, run `tabcap snapshot` again first.");
  return toFail(e);
}

const DEFERRED = "<deferred to the end event>";

/**
 * Small, non-sensitive summary of a result for the `cmd` event. A `receipt`
 * object of short strings is kept as is (docs/09 §13.3 draft: `recon` names
 * its dossier file there).
 */
export function summarize(data: unknown): unknown {
  if (!isRecord(data)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (["tree", "value", "valueText", "textPreview", "hits", "requests", "body", "bodyBase64"].includes(k)) continue;
    // docs/04 §53.5: how many notices, and the first three texts.
    if (k === "notices" && Array.isArray(v)) {
      out[k] = { count: v.length, first: v.slice(0, 3).map((x) => (isRecord(x) && typeof x["text"] === "string" ? x["text"].slice(0, 120) : "")) };
      continue;
    }
    if (k === "receipt" && isRecord(v)) {
      const r = Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string" && x.length <= 200).slice(0, 8));
      if (Object.keys(r).length > 0) out[k] = r;
    } else if (v === null || typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 200)) out[k] = v;
    if (Object.keys(out).length >= 12) break;
  }
  return out;
}

export async function handleCommand(d: Daemon, body: unknown, shutdown: () => void): Promise<Envelope<unknown>> {
  if (!isRecord(body) || typeof body["action"] !== "string") return fail("usage", "request must be {action, args, session}", "Use the tabcap CLI.");
  const action = body["action"];
  const args = isRecord(body["args"]) ? body["args"] : {};
  const session = typeof body["session"] === "string" && body["session"] !== "" ? body["session"] : "default";
  const argv = Array.isArray(body["argv"]) ? body["argv"].filter((x): x is string => typeof x === "string") : null;
  if (action === "daemon.shutdown") {
    setTimeout(shutdown, 50);
    return ok({ stopping: true, pid: process.pid });
  }
  // Owner 10-21 (docs/07 §1): a CLI of another version would have its new flags ignored here; it says its
  // version, the daemon refuses (shutdown above never is: that is the restart). No version (POST /fetch, scripts): no check.
  const cli = typeof body["version"] === "string" ? body["version"].slice(0, 64) : null;
  if (cli !== null && cli !== TOOL_VERSION) {
    log.info("command refused: another version", { action, cli });
    return daemonVersionFail(TOOL_VERSION, cli);
  }
  if (action === "daemon.status") return markFetchAuth(d, ok(statusData(d)));
  // 0.7-B: read-only and daemon-wide, so it opens no cmd window and is never refused while a session waits.
  if (action === "status") {
    // 0.7-E: a hand-off screenshot still being taken is waited for (bounded), so `screenshot` is its path
    await d.guard.shotTaken(null);
    // Owner 2026-10-22: a config.json that cannot be read is `config.error` inside the answer (statusConfig,
    // docs/04 §44); this catch only covers anything else statusOf throws.
    let st: Envelope<unknown>;
    try {
      st = ok(statusOf(d, daemonFacts(d)));
    } catch (e) {
      st = toEnvelope(e);
    }
    return markFetchAuth(d, st);
  }
  // status, daemon.status and daemon.shutdown are answered above (tools/registry.ts DAEMON_ACTIONS).
  const known = TOOLS[action];
  if (known === undefined) return fail("usage", `unknown action: ${action}`, "Run `tabcap --help`.");
  // Sites may have been added by `tabcap site add` (another process) since the last command.
  d.refreshSecrets();
  // docs/05 s15: while the session waits for the human, nothing acts on the page.
  const blockedBy = d.guard.blocking(session, action, typeof args["url"] === "string" ? args["url"] : null);
  if (blockedBy !== null) await d.guard.shotTaken(blockedBy.session);
  // docs/04 §52.2: a tab someone else navigated is not acted on until the session acknowledges it.
  const tabsNow = d.browser?.tabs ?? null;
  const tabArg = action !== "tab.close" && action !== "tab.use" && typeof args["tab"] === "string" ? args["tab"] : null;
  // docs/04 §52.3: `--target` reads a tab that is not the session's: no session tab is involved.
  const viewing = typeof args["target"] === "string";
  const currentTab = () => (viewing ? null : (tabArg ?? tabsNow?.session(session)?.current ?? null));
  // 1.3-D (docs/04 §61): a used-up host budget refuses page commands on its host and navigations to what it limits;
  // 0.4-D: an account over its configured hourly budget does not act on pages either (the host budget is reported first).
  const overBudget = blockedBy === null ? (hostBudgetBlock(d, session, action, args, budgetTabUrl(tabsNow, action === "navigate" && args["newTab"] === true ? null : currentTab())) ?? budgetBlock(d, session, action)) : null;
  const changedTabId = action === "tab.use" ? (typeof args["tab"] === "string" ? args["tab"] : null) : currentTab();
  const changedTab = changedTabId === null ? undefined : tabsNow?.tabs.get(changedTabId);
  const change = changedTab !== undefined && changedTab.session === session && !changedTab.closed ? (tabsNow?.changedOf(changedTab.id) ?? null) : null;
  const decision = decideChange(action, change, !(action === "navigate" && args["newTab"] === true));
  if (decision === "acknowledge" && changedTab !== undefined && blockedBy === null && overBudget === null) tabsNow?.acknowledge(changedTab.id);
  const refusedChange = blockedBy === null && overBudget === null && decision === "refuse" && change !== null && changedTab !== undefined ? tabChangedError(changedTab.id, change) : null;
  const tool: typeof known =
    blockedBy !== null ? () => Promise.reject(waitingError(blockedBy)) : overBudget !== null ? () => Promise.reject(overBudget) : refusedChange !== null ? () => Promise.reject(refusedChange) : known;
  const started = Date.now();
  // docs/04 §14: a `cmd` start event before the tool runs, an end event after;
  // everything the recorder writes in between carries cmd: "c-<start seq>".
  // Text typed into the page may turn out to be a password only once the tool
  // has looked at the field, so the start event defers it to the end event.
  const deferText = TEXT_ACTIONS.has(action) && typeof args["text"] === "string";
  const scrubbed = () => {
    const input = scrubValue(d.secrets, { action, ...(action === "fetch" ? fetchInput(args) : args) });
    return { argv: argv === null ? null : argv.map((a) => d.secrets.scrub(a)), input: isRecord(input) ? input : {} };
  };
  const startArgs = () => (deferText ? { argv: null, input: { ...scrubbed().input, text: DEFERRED } } : scrubbed());
  const recAtStart = d.recorders.get(session);
  const startId = recAtStart?.cmdStart({ tab: currentTab(), ...startArgs() }) ?? null;
  d.noteAction(session, { action, at: started, cmd: startId });
  // Owner 2026-11-06: a window a page opens is handed back to the human's app only around such a command (front.ts).
  const pageCommand = BLOCKED_WHILE_WAITING.has(action) && blockedBy === null && overBudget === null && refusedChange === null;
  if (pageCommand) d.browser?.t.pageCommandStart();
  // docs/04 §52.1: a window on the tab the command acts on, recorded or not (a refused command acts on nothing).
  const windowId = blockedBy === null && overBudget === null && refusedChange === null ? (tabsNow?.openWindow(session, currentTab()) ?? null) : null;
  let env: Envelope<unknown>;
  try {
    const raw = withDownloadNotices(d, session, started, await tool(d, args, session, { cmd: startId }));
    // docs/04 §52.2: read-only commands on a changed tab say so.
    const changedNow = decision === "pass" && change !== null && changedTab !== undefined ? tabsNow?.changedOf(changedTab.id) : null;
    const data = changedNow !== null && changedNow !== undefined && action !== "tabs" && isRecord(raw) && !("changed" in raw) ? { ...raw, changed: changeField(changedNow) } : raw;
    // While recording, action commands say which command window they were (`net list --since c-<n>`).
    const out = startId !== null && ACTION_COMMANDS.has(action) && isRecord(data) && !("cmd" in data) ? { ...data, cmd: startId } : data;
    // 0.8.2 (docs/04 §18): a document this command loaded is judged by the guard before the answer goes out.
    const tabNow = BLOCKED_WHILE_WAITING.has(action) ? currentTab() : null;
    const recNow = d.recorders.get(session);
    if (tabNow !== null && recNow !== undefined) await recNow.documentsIndexed(tabNow, GUARD_JUDGE_MS);
    // 1.3-D (docs/04 §61.3): navigations say what is left of the budgets their URL matches (after their document was counted).
    const answered = NAV_ACTIONS.has(action) && isRecord(out) ? { ...out, ...navBudgetFields(d, session, [navUrlOf(action, args), typeof out["url"] === "string" ? out["url"] : null]) } : out;
    const h = d.guard.get(session);
    if (h !== null && h.state === "waiting" && h.since >= started && BLOCKED_WHILE_WAITING.has(action)) {
      // This very command ran into the challenge: stop here, with its own result attached
      // (0.7-E: and with the screenshot, which the tab takes once this command let go of it).
      await d.guard.shotTaken(session);
      env = toFail(waitingError(h));
      if (!env.ok) env.error["result"] = answered;
    } else {
      const notice = action.startsWith("handoff.") ? null : (d.guard.waitingNotice(session) ?? d.guard.takeNotice(session));
      env = ok(notice !== null && isRecord(answered) ? { ...answered, handoff: notice } : answered);
    }
  } catch (e) {
    env = toEnvelope(e);
  } finally {
    if (windowId !== null) tabsNow?.closeWindow(windowId);
  }
  env = markFetchAuth(d, env);
  env = withTraceField(d, session, env);
  const durationMs = Date.now() - started;
  if (pageCommand) d.browser?.t.pageCommandEnd();
  // Which app the human is in, for handing the foreground back when a page opens a window.
  d.browser?.t.noteFront();
  log.info("command", { action, session, ok: env.ok, durationMs, ...(env.ok ? {} : { code: env.error.code }) });
  const rec = d.recorders.get(session);
  if (rec !== undefined) {
    // A recording this command started (net start) gets its window opened now.
    const id = rec === recAtStart && startId !== null ? startId : rec.cmdStart({ tab: currentTab(), ...startArgs() });
    if (id !== null) {
      // 0.6-A: a fetch's end event lists the requests it sent (by fetchId), stopped or not.
      const fetched = action === "fetch" ? rec.index.filter((e) => e.fetchId !== undefined && e.fetchId.startsWith(`${id}:`)).map((e) => e.id) : null;
      const summary = env.ok ? summarize(env.data) : null;
      rec.cmdEnd(id, {
        tab: currentTab(),
        ok: env.ok,
        error: env.ok ? null : scrubValue(d.secrets, withoutResult(env.error)),
        durationMs,
        outputSummary: fetched === null ? (env.ok ? scrubValue(d.secrets, summary) : null) : scrubValue(d.secrets, { ...(isRecord(summary) ? summary : {}), requests: fetched }),
        ...(deferText ? scrubbed() : {}),
      });
    }
  }
  return env;
}

/** The URL of the tab a command acts on, for the host budgets (null: no such tab). */
function budgetTabUrl(tabs: Pick<Tabs, "tabs"> | null, id: string | null): string | null {
  const t = id === null ? undefined : tabs?.tabs.get(id);
  return t === undefined || t.closed ? null : t.url;
}

/** The navigation commands whose answers carry host budgets (docs/04 §61.3). */
const NAV_ACTIONS: ReadonlySet<string> = new Set(["navigate", "reload", "go"]);

/** The URL a navigation command was asked to load: navigate's argument; reload and go: null (the answer's url is where the tab is). */
function navUrlOf(action: string, args: Record<string, unknown>): string | null {
  return action === "navigate" && typeof args["url"] === "string" ? args["url"] : null;
}

/**
 * 0.9-D (docs/04 §48): downloads that began on this session's tabs while the command ran on them
 * and were canceled because the session does not record: `downloads` in the answer, and a `next`
 * that says how to keep the file (after the tool's own `next`, if it has one).
 */
export function withDownloadNotices(d: { readonly browser: { readonly downloads: Pick<Downloads, "takeNotices"> } | null }, session: string, started: number, data: unknown): unknown {
  const list = d.browser?.downloads.takeNotices(session, started) ?? [];
  if (list.length === 0 || !isRecord(data)) return data;
  const own = typeof data["next"] === "string" ? `${data["next"]} ` : "";
  return { ...data, downloads: list, next: `${own}${NOT_RECORDING_NEXT}` };
}

/**
 * A fetch's request body can be megabytes: the `cmd` start event keeps text
 * fields up to 4096 chars. 0.6-P: it always says which credentials mode the
 * page fetch() used (the default `include` too); a batch counts its lines per mode.
 */
export function fetchInput(args: Record<string, unknown>): Record<string, unknown> {
  const cut = (v: unknown): unknown => (typeof v === "string" && v.length > 4096 ? `${v.slice(0, 4096)}… (${v.length} chars)` : v);
  // Validation comes later (a bad mode is a usage error); here the value as given, cut, or the default.
  const modeOf = (v: unknown): string => (typeof v === "string" ? v.slice(0, 40) : v === undefined || v === null ? DEFAULT_FETCH_CREDENTIALS : typeof v);
  const out: Record<string, unknown> = {};
  const batch = args["batch"];
  for (const [k, v] of Object.entries(args)) {
    if (k === "batch" && Array.isArray(v)) {
      const modes: Record<string, number> = {};
      for (const line of v) {
        const m = modeOf(isRecord(line) ? line["credentials"] : undefined);
        modes[m] = (modes[m] ?? 0) + 1;
      }
      out[k] = { requests: v.length, credentials: modes };
    } else if (k === "json") out[k] = cut(JSON.stringify(v) ?? null);
    else out[k] = cut(v);
  }
  if (batch === undefined || batch === null) out["credentials"] = modeOf(args["credentials"]);
  return out;
}

/** The end event keeps a stopped fetch's error without the response it carries (the request event has it). */
function withoutResult(e: Record<string, unknown>): Record<string, unknown> {
  if (!("result" in e) || e["code"] !== "fetch.stopped") return e;
  return Object.fromEntries(Object.entries(e).filter(([k]) => k !== "result"));
}

/** `POST /fetch` (0.6-A): one `tabcap fetch` for a script; same auth as /command, same envelope as the CLI. */
export async function handleFetch(d: Daemon, body: unknown, shutdown: () => void): Promise<Envelope<unknown>> {
  if (!isRecord(body)) return fail("usage", "POST /fetch needs a JSON object {session, url, method?, headers?, body?|json?|form?, credentials?, tab?, timeoutMs?, stopOn?, endOn?, rawBody?, reveal?}", "See _tabcap_fetch.py (tabcap replay export-python ships it).");
  if ("batch" in body) return fail("usage", "POST /fetch takes one request", "Send one request per call, or use `tabcap fetch --batch <file.jsonl>`.");
  if ("out" in body) return fail("usage", "POST /fetch has no out: the body comes back inline (text up to 8 KB), as bodyFile, or base64 with rawBody", "Leave out `out`.");
  const args = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "session"));
  const session = body["session"];
  return handleCommand(d, { action: "fetch", args, ...(typeof session === "string" ? { session } : {}) }, shutdown);
}

/**
 * AGENTS.md: instrumentation is marked in the output. While the proxy auth
 * handler (browser-level Fetch, 0.4-D) is on, every command output says
 * `fetchAuth: "on"`.
 */
export function markFetchAuth(d: Daemon, env: Envelope<unknown>): Envelope<unknown> {
  if (!d.pool.fetchAuth) return env;
  if (!env.ok) return { ok: false, error: { ...env.error, fetchAuth: "on" } };
  return isRecord(env.data) ? ok({ ...env.data, fetchAuth: "on" }) : env;
}

/**
 * 0.4-F: while trace mode is on in the session every answer carries
 * `"trace": "on"`; while the session waits for the human it says `"paused"`
 * and why (failures included: the `waiting` error itself).
 */
export function withTraceField(d: Daemon, session: string, env: Envelope<unknown>): Envelope<unknown> {
  const tr = d.tracers.get(session);
  if (tr === undefined || tr.stoppedNow) return env;
  const field: Record<string, unknown> = tr.paused ? { trace: "paused", traceNote: TRACE_PAUSED_NOTE } : { trace: "on" };
  if (!env.ok) return { ok: false, error: { ...env.error, ...field } };
  return isRecord(env.data) ? ok({ ...env.data, ...field }) : env;
}

/** The wire form of every daemon answer: known secret values replaced (docs/04 §8.1). */
export function scrubbedBody(d: Daemon, env: Envelope<unknown>): string {
  return d.secrets.scrub(JSON.stringify(env));
}

let listening: Listening["describe"] | null = null;

/** The process part of `tabcap status` (0.7-B). */
function daemonFacts(d: Daemon): StatusDaemon {
  return {
    running: true,
    pid: process.pid,
    version: TOOL_VERSION,
    listener: d.paths.listener,
    socket: d.paths.listener === "unix" ? d.paths.socket : null,
    ...(listening !== null && listening.listener === "tcp" ? { port: listening.port } : {}),
    startedAt: d.startedAt,
  };
}

function statusData(d: Daemon): unknown {
  return {
    running: true,
    pid: process.pid,
    version: TOOL_VERSION,
    listener: d.paths.listener,
    socket: d.paths.listener === "unix" ? d.paths.socket : null,
    socketFallback: d.paths.socketFallback,
    ...(listening !== null && listening.listener === "tcp" ? { port: listening.port } : {}),
    startedAt: d.startedAt,
    store: d.store?.path ?? null,
    handoffs: d.guard.all().map((h) => ({ session: h.session, state: h.state, reason: h.reason })),
    // Without config.json: daemon status answers whatever the file holds (review wave 3).
    browser: browserFacts(d),
    recordings: [...d.recorders.values()].map((r) => r.status()),
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function runDaemon(paths: Paths): Promise<void> {
  mkdirSync(paths.config, { recursive: true, mode: 0o700 });
  const unix = paths.listener === "unix";
  const socket = paths.newSocket;
  if (unix && dirname(socket).startsWith("/tmp/tabcap-")) ensurePrivateDir(dirname(socket));
  chmodSync(paths.config, 0o700);
  if (existsSync(paths.pidFile)) {
    const old = Number(readFileSync(paths.pidFile, "utf8").trim());
    const bound = unix ? existsSync(paths.socket) : existsSync(paths.daemonInfo);
    if (Number.isSafeInteger(old) && old > 0 && old !== process.pid && pidAlive(old) && bound) {
      throw new TabcapError("conflict", `a daemon is already running (pid ${old})`, "Use it, or run `tabcap daemon stop` first.");
    }
  }
  if (unix && existsSync(socket)) unlinkSync(socket);
  // docs/04 §8.1: the store must be 0600 in a 0700 directory, or the daemon does not start.
  const store = Store.open(paths.config);
  const d = new Daemon({ ...paths, socket, socketFallback: paths.newSocket !== paths.socket || paths.socketFallback }, { screenshot: guardShot, pageInfo });
  d.store = store;
  // 0.7.1-A: the test-only `e2e.human-input` action, read once at start (docs/04 §37).
  d.e2eHuman = envVar("E2E_HUMAN") === "1";
  d.refreshSecrets();
  setLogScrubber((line) => d.secrets.scrub(line));
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log.info("daemon stopping");
    // 0.8.2 (docs/04 §18): `daemon stop` waits 15 s, then kills the daemon; a browser stop still
    // running then left Chrome behind (Windows CI, PR #29). Past the budget the browser is killed.
    const running = d.browser;
    await stopWithin(
      () => browserStop(d),
      SHUTDOWN_BROWSER_MS,
      async () => {
        if (running === null) return;
        log.warn("browser stop ran out of time; killing the browser", { ms: SHUTDOWN_BROWSER_MS, pid: running.info.pid });
        await running.t.kill();
      },
    ).catch((e: unknown) => log.error("browser stop failed", { error: String(e) }));
    await d.decodeHost.close();
    server.stop(true);
    store.close();
    for (const f of unix ? [socket, paths.pidFile, paths.daemonInfo] : [paths.pidFile, paths.daemonInfo]) {
      try {
        unlinkSync(f);
      } catch {
        // already gone
      }
    }
    process.exit(0);
  };
  const bound = listen(unix ? { kind: "unix", socket } : { kind: "tcp", token: newToken() }, async (req, srv) => {
      srv.timeout(req, 0); // commands may legitimately run for minutes (--timeout)
      const url = new URL(req.url);
      d.refreshSecrets();
      let env: Envelope<unknown>;
      if (req.method === "GET" && url.pathname === "/status") env = ok(statusData(d));
      else if (req.method === "POST" && url.pathname === "/command") {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          body = null;
        }
        env = await handleCommand(d, body, () => void shutdown());
      } else if (req.method === "POST" && url.pathname === "/fetch") {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          body = null;
        }
        env = await handleFetch(d, body, () => void shutdown());
      } else env = fail("not-found", `no route ${req.method} ${url.pathname}`, "Use POST /command, POST /fetch or GET /status.");
      return new Response(scrubbedBody(d, env), { headers: { "content-type": "application/json" } });
  });
  const server = bound.server;
  listening = bound.describe;
  if (unix) chmodSync(socket, 0o600);
  writeFileSync(paths.pidFile, `${process.pid}\n`, { mode: 0o600 });
  // Clients read where to connect from here (the socket may live outside
  // config/, see paths.ts; on Windows the port and the token).
  const info = unix ? { pid: process.pid, socket, startedAt: d.startedAt } : { pid: process.pid, ...bound.record, startedAt: d.startedAt };
  writeFileSync(paths.daemonInfo, JSON.stringify(info) + "\n", { mode: 0o600 });
  // 0.4-D: periodic proxy health checks, only when config.json pool.health.url is set (owner rule 10-16).
  const health = setInterval(() => {
    void d.pool.healthTick(store).catch((e: unknown) => log.warn("pool: health check failed", { error: String(e) }));
  }, HEALTH_TICK_MS);
  health.unref();
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  log.info("daemon listening", { ...bound.describe, pid: process.pid });
}

/** Guard screenshot of a tab at the moment it was handed to the human. */
async function guardShot(d: Daemon, session: string, tab: string): Promise<string | null> {
  const r = await screenshot(d, { tab }, session);
  return isRecord(r) && typeof r["path"] === "string" ? r["path"] : null;
}

const PAGE_INFO = `(() => ({ url: location.href, title: document.title, text: document.body ? document.body.innerText.slice(0, 4000) : null }))()`;

/** Short page excerpt for challenge handlers (scrubbed by the guard). */
async function pageInfo(d: Daemon, session: string, tab: string): Promise<{ url: string | null; title: string | null; text: string | null }> {
  const { t, tabs } = d.need();
  const target = tabs.pick(session, tab);
  const r = await t.send("Runtime.evaluate", { expression: PAGE_INFO, returnByValue: true }, target.sessionId, 5000);
  const res = isRecord(r["result"]) && isRecord(r["result"]["value"]) ? r["result"]["value"] : {};
  const s = (k: string) => (typeof res[k] === "string" ? res[k] : null);
  return { url: s("url"), title: s("title"), text: s("text") };
}

/** /tmp fallback: our own 0700 directory, not a symlink, owned by us. */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.() ?? -1;
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw new TabcapError("conflict", `${dir} is not a private directory owned by this user`, `Remove ${dir} or set a shorter $TABCAP_HOME.`);
  }
}
