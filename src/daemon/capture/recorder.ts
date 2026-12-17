// Per-session network recorder → evidence bundle (docs/04 §3–§5).
// Body rules (§5.2): Network.enable with large buffers; on loadingFinished fetch
// the body immediately; Fetch interception (Response stage) for XHR / Fetch /
// Document rescues bodies of requests cut by a navigation (spike 2); a root
// navigation commit closes the old document's unfinished requests as
// `incomplete` / `navigated` (§5.4); session stop closes the rest as `stopped`.
// Cookie snapshots (§4.1 `state`, P1): every session tab at recording start, at
// each root-frame `navigation` commit, and at stop (cookies.ts).
// A response the page never reads gets no loadingFinished from Chrome; when
// Fetch already holds its full body 1 s after responseReceived it is written
// as `finished` with `end: null`, `bodySource: "fetch"`, `unreadByPage: true`
// (docs/04 §5.2 rule 9, owner decision 10-15), so `net list` / `net wait` /
// the guard see it during the recording; the rest still closes at stop.
// The recorder is active instrumentation (Fetch pauses responses ~2 ms), so
// `net start` says so in its output (AGENTS.md: 默认最少打扰).
// Trace mode (0.4-F, daemon/trace/) writes `signal` events through `signal()`,
// opens / closes trace windows (`note` events, manifest `traceWindows`) and
// flushes what it has seen through a before-stop hook.
// Decode plugins (0.6-B, hooks/decode.ts): when a request or response body
// matches an enabled decode plugin, the plugin is asked after the body is
// captured, before the event is written; its plaintext is stored as a blob
// and referenced as `decoded` on the `request` / `response` side (docs/04
// §28). The original body is never changed. A plugin disabled after repeated
// failures gets a `note` event. 0.7-E: the plugin set is read per body, so a
// plugin enabled while the recording runs applies to the next body.
// Streaming responses (0.9-C, docs/04 §47): a text/event-stream or
// application/x-ndjson response is continued at the Response stage at once,
// without Fetch.getResponseBody (which only answers once the stream ended, so
// the page got nothing before: 0.8.1 buffered every stream it recorded), and
// read as it arrives with Network.streamResourceContent (stream.ts). A stream
// that ends normally is written from those bytes; one cut short (loadingFailed,
// a navigation commit, stop, tab close) keeps what arrived, `response.body.partial`.
// A text/event-stream body becomes one `sse` event per message right after its
// `request` event (shared/sse.ts). If the command fails, the old rule applies:
// Network.getResponseBody on loadingFinished.
// Downloads (0.9-D, docs/04 §48): capture/downloads.ts decides about each
// download and writes its `download` event through `download()`, with the
// command window and actor of when it began (`downloadStart()`). A response
// with `Content-Disposition: attachment` is continued at the Response stage
// at once, without Fetch.getResponseBody: that would only answer once the
// whole file arrived (the download itself waits meanwhile) and carry it over
// CDP; the request ends as loadingFailed net::ERR_ABORTED anyway.

import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { BundleWriter } from "../../bundle/writer.ts";
import { TOOL_VERSION } from "../../bundle/manifest.ts";
import type {
  Actor,
  BodyMissingReason,
  DownloadFields,
  EnvStateFields,
  EventFields,
  Headers,
  InitiatorFields,
  InlineOrBlob,
  ManifestTab,
  NavType,
  NoteFields,
  RawEvent,
  RequestDraft,
  ResourceType,
  ResponseFields,
  SignalFields,
  ScriptFields,
  TraceMode,
  UnsequencedKnown,
} from "../../bundle/types.ts";
import { isRecord, num, str } from "../../shared/json.ts";
import { log } from "../../shared/log.ts";
import { monotonicToMono, nowMs, wallTimeToTs } from "../../shared/time.ts";
import { windowCovers, type Tab, type Tabs } from "../browser/targets.ts";
import type { AttachedTarget, CdpEvent, Transport } from "../transport/types.ts";
import type { ConsoleEntry, ConsoleLog } from "./console.ts";
import {
  bodyBytes,
  bodyErrorReason,
  charsetOf,
  headerValue,
  mergeHeaders,
  noBodyReason,
  normalizeHeaders,
  requestTiming,
  resourceType,
} from "./cdpnet.ts";
import { framePayload, WS_INLINE_MAX, WsBook, type WsConn } from "./ws.ts";
import { StreamBody } from "./stream.ts";
import { isEventStream, isStreamingType, parseEventStream, type ByteSpan, type SseMessage } from "../../shared/sse.ts";
import { cookieArray, cookieStateFields, navCookieParams, navWantsCookies, stateOrigin, type StateReason } from "./cookies.ts";
import { continueHeaders, initiatorMatch, markerOf, withoutMarker, type FetchReg } from "./fetchmark.ts";
import type { FetchCredentials } from "../fetch/spec.ts";
import { decodedField, decodeSkip, type DecodeDirection, type DecodeJob, type DecodeOutcome } from "../hooks/decode.ts";
import { BODIES_DEFAULT, keepsBody, SKIPPED_REASON, type BodiesMode } from "../../shared/bodies.ts";
import { appendSidecar, readSidecar, type DecodedView } from "../../bundle/decoded.ts";

const NETWORK_ENABLE = { maxTotalBufferSize: 256 * 1024 * 1024, maxResourceBufferSize: 64 * 1024 * 1024, maxPostDataSize: 1024 * 1024 };
const FETCH_ENABLE = {
  patterns: [
    { resourceType: "XHR", requestStage: "Response" },
    { resourceType: "Fetch", requestStage: "Response" },
    { resourceType: "Document", requestStage: "Response" },
  ],
};
/**
 * 0.6-A: while a `tabcap fetch` with the marker header is in flight on a tab,
 * fetch() requests also pause at the Request stage, so the marker is removed
 * before the request leaves Chrome (fetchmark.ts).
 */
const FETCH_REQUEST_STAGE = { urlPattern: "*", resourceType: "Fetch", requestStage: "Request" };
const INLINE_POST_MAX = 64 * 1024;
const NAV_GRACE_MS = 500;
/** docs/04 §5.2 rule 9: how long after responseReceived a body the page never reads is written from Fetch. */
export const UNREAD_AFTER_MS = 1000;
/**
 * A main-frame document response is held at most this long while XHR / fetch
 * requests of the old document still wait for their bodies: once the new
 * document commits, Chrome cancels them and their bodies are gone (measured
 * 10-15 on a link whose click handler fires a fetch, 4 of 6 lost without it).
 */
const DOC_HOLD_MS = 50;

export type NetEntry = {
  id: string;
  tab: string;
  type: ResourceType;
  method: string;
  url: string;
  status: number | null;
  mime: string | null;
  size: number | null;
  outcome: "finished" | "failed" | "incomplete";
  blob: string | null;
  bodyMissing: string | null;
  /** The event's `cmd`: the command window open when the request started (`c-<seq>`), its own for a `tabcap fetch`, or null. */
  cmd: string | null;
  /** Written from the Fetch body because the page never read it (docs/04 §5.2 rule 9). */
  unreadByPage?: boolean;
  /** 0.6-A: the `tabcap fetch` this request belongs to (`c-N:f-K`). */
  fetchId?: string;
  /** The response body's decoded view (decode plugin, 0.6-B), when one was stored. */
  decoded?: { by: string; version: string; mime: string | null; blob: string; bytes: number };
  /** 0.6-I: the body was not stored because of `net start --bodies` (`response.body.skipped`). */
  bodySkipped?: string;
  /** 0.9-C: a streaming response that did not end normally; the body is what arrived (`response.body.partial`). */
  partial?: true;
  /** Daemon clock when the event was written. */
  at: number;
};

/** A request of a `tabcap fetch` as written: its index entry and the stored event. */
export type FetchRecord = { entry: NetEntry; event: Record<string, unknown> };

/** One `ws` event of the recording, for `net list --kind ws` / `net body <frame>`. */
export type WsFrameEntry = {
  /** `<handshake id>:<event seq>`, e.g. `r-12:34`. */
  id: string;
  ws: string;
  seq: number;
  tab: string;
  url: string;
  phase: "frame" | "close" | "error";
  direction: "send" | "recv" | null;
  opcode: 1 | 2 | null;
  size: number | null;
  ts: number;
  blob: string | null;
  /** Inline payload as stored in the event (text, or base64 for opcode 2). */
  inline: string | null;
  reason: string | null;
};

/** One `download` event of the recording (0.9-D, docs/04 §48), for `download list` / `download wait`. */
export type DownloadEntry = {
  /** `d-<seq>`. */
  id: string;
  seq: number;
  /** Daemon tab id. */
  tab: string;
  url: string;
  urlTruncated?: true;
  suggestedFilename: string;
  guid: string;
  state: DownloadFields["state"];
  reason: DownloadFields["reason"];
  bytes: number;
  totalBytes: number | null;
  /** "downloads/<sha256>" inside the bundle, or null. */
  file: string | null;
  sha256: string | null;
  startedTs: number;
  /** The command window open when it began. */
  cmd: string | null;
  /** Daemon clock when the event was written (the look-back of `download wait`). */
  at: number;
};

/** One `sse` event of the recording (0.9-C, docs/04 §47), for `net list --kind sse` / `net body` / `net show`. */
export type SseEntry = {
  /** `<request id>:<event seq>`, e.g. `r-12:34`. */
  id: string;
  request: string;
  seq: number;
  /** Daemon tab id. */
  tab: string;
  url: string;
  index: number;
  event: string;
  lastEventId: string;
  retry: number | null;
  /** UTF-8 bytes of the message data. */
  size: number;
  ts: number;
  at: number | null;
  blob: string | null;
  inline: string | null;
};

type Pending = {
  key: string;
  sessionId: string;
  tab: Tab;
  requestId: string;
  loaderId: string | null;
  frameId: string | null;
  type: ResourceType;
  method: string;
  url: string;
  urlFragment: string | null;
  initiator: Record<string, unknown> | null;
  headers: Headers;
  postData: string | null;
  hasPostData: boolean;
  startMono: number | null;
  wallTs: number | null;
  startedLocal: number;
  nav: string | null;
  redirectFrom: string | null;
  /** 0.6-D: the hop before this one is still storing its request body; resolves to its id (null: not written). */
  redirectPending: Promise<string | null> | null;
  response: Record<string, unknown> | null;
  responseMono: number | null;
  /** 0.6-A: the `tabcap fetch` (c-N:f-K) and its command window, when attributed. */
  fetchId: string | null;
  fetchCmd: string | null;
  /** 0.6-P: that fetch's credentials mode. */
  fetchCredentials: FetchCredentials | null;
  /** 0.7.1-A: who sent it, decided when it started (a request the human's click sent stays theirs after `handoff continue`). */
  actor: Actor;
  /**
   * The command window open when it started (requestWillBeSent; docs/04 §3, §4.1),
   * the event's `cmd` unless `fetchCmd` is set. Decided then, like `actor`: a
   * body that arrives after the command ended (or during the next one) does not
   * move the request to another window.
   */
  cmd: string | null;
};

/** Which `tabcap fetch` a request belongs to (0.6-A), and its credentials mode (0.6-P). */
type FetchAttribution = { fetchId: string; cmd: string | null; credentials: FetchCredentials | null };

/** Body (and response line) captured at the Fetch Response stage. */
type FetchedBody = { bytes: Uint8Array; response: Record<string, unknown> };

export type RecorderOptions = {
  session: string;
  dir: string;
  t: Transport;
  tabs: Tabs;
  /** `launch`: 0.8.1-A, the command line as it goes into the manifest (docs/04 §42). */
  browser: { version: string; userAgent: string; webdriver: "hidden" | "visible"; launch?: { args: string[]; extraArgs: string[]; dropArgs: string[] } };
  /** Console collector; its entries for this session's tabs become `console` events. */
  console?: ConsoleLog | null;
  /** Known-secret replacement for page-provided text (console). */
  scrub?: (s: string) => string;
  /** Store site, account and proxy bound to the session (`session start --site`), for the manifest. */
  site?: { site: string; account: string | null; proxy: string | null } | null;
  /**
   * Applied to every line written to raw/cdp.jsonl and events.jsonl (known
   * proxy credentials, 0.4-D: Chrome reports `Proxy-Authorization: Basic …`
   * in Network.requestWillBeSentExtraInfo). Must keep the line valid JSON.
   */
  scrubOut?: (line: string) => string;
  /** Called after every cookie `state` snapshot (the pool writes the account's cookies back). */
  onCookieState?: () => void;
  /** Called once when the bundle is finished (store bundle index). */
  onFinished?: (dir: string) => void;
  /** docs/04 §5.2 rule 9 delay (tests shorten it); default UNREAD_AFTER_MS. */
  unreadAfterMs?: number;
  /** Decode plugins of this recording (0.6-B); null / absent: none. */
  decode?: RecorderDecode | null;
  /** 0.6-I `net start --bodies`: which response bodies are stored (default all). */
  bodies?: BodiesMode;
  /** 0.7.1-A docs/04 §16: true while the session's hand-off is in its human-active state (events become `actor:"human"`). */
  humanActive?: () => boolean;
  /** 0.7.1-A: the browser has the take-over listener on (manifest `mode.humanRecorder`). */
  humanRecorder?: boolean;
};

/** The kinds daemon code outside the recorder writes through `Recorder.event` (docs/04 §4.1, §4.2). */
export type DaemonEventKind = "guard" | "handoff" | "finding" | "note" | "action" | "protection";

/** What the recorder needs from the decode plugins (hooks/decode.ts DecodeSession). */
export type RecorderDecode = {
  readonly empty: boolean;
  readonly plugins?: ReadonlyArray<{ readonly name: string }>;
  /** 0.7-E: names of every plugin the recording has had in its set (the set follows `plugin enable` / `disable`). */
  readonly used?: readonly string[];
  decode(job: DecodeJob): Promise<DecodeOutcome | null>;
};

/** docs/04 §52.4: the `from` field of a borrowed tab's `tab` event when it was taken from another session. */
const fromField = (from: string | null): { from?: string } => (from === null ? {} : { from });

export class Recorder {
  readonly dir: string;
  readonly session: string;
  /** 0.6-I: which response bodies this recording stores (manifest `record.bodies`). */
  readonly bodies: BodiesMode;
  /** Daemon clock when the recording started. */
  readonly startedAt = Date.now();
  /** Daemon clock at each command's start event, by `c-<seq>` (net list / net wait --since). */
  readonly cmdStarts = new Map<string, number>();
  readonly index: NetEntry[] = [];
  readonly frames: WsFrameEntry[] = [];
  /** 0.9-C: the `sse` events written so far, in order. */
  readonly sse: SseEntry[] = [];
  /** 0.9-D: the `download` events written so far, in order. */
  readonly downloads: DownloadEntry[] = [];
  private downloadListeners = new Set<(e: DownloadEntry) => void>();
  private ws = new WsBook();
  /** Keeps `ws` events in CDP order even when a large payload goes to a blob first. */
  private wsChain: Promise<void> = Promise.resolve();
  private writer: BundleWriter;
  private raw: WriteStream;
  private sessions = new Map<string, Tab>(); // CDP sessionId -> host tab
  private bundleTab = new Map<string, string>(); // daemon tab id -> bundle tab id
  private navOf = new Map<string, string>(); // daemon tab id -> bundle nav id
  private urlOf = new Map<string, string>();
  private lastCommit = new Map<string, number>(); // daemon tab id -> performance.now()
  private pending = new Map<string, Pending>();
  private extraReq = new Map<string, Headers>();
  private extraResp = new Map<string, Headers>();
  private fetched = new Map<string, FetchedBody>();
  /** 0.9-C: streaming responses being read as they arrive, by request key. */
  private streams = new Map<string, StreamBody>();
  private unreadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Set<Promise<void>>();
  /** Requests that left `pending` and whose write (body, blob, decode) has not reached the index yet. */
  private writing = new Map<string, Pending>();
  private offs: Array<() => void> = [];
  private stopping = false;
  private readonly t: Transport;
  private readonly opts: RecorderOptions;

  private constructor(writer: BundleWriter, raw: WriteStream, o: RecorderOptions) {
    this.writer = writer;
    this.raw = raw;
    this.dir = o.dir;
    this.session = o.session;
    this.bodies = o.bodies ?? BODIES_DEFAULT;
    this.t = o.t;
    this.opts = o;
  }

  /** Every line the recorder writes itself, typed per kind (docs/04 §4; bundle/types.ts EventFields). */
  private put(ev: UnsequencedKnown | ((seq: number) => UnsequencedKnown)): RawEvent {
    return this.writer.append(ev);
  }

  static async start(o: RecorderOptions): Promise<Recorder> {
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    mkdirSync(join(o.dir, "raw"), { recursive: true, mode: 0o700 });
    const writer = await BundleWriter.open(o.dir, {
      init: {
        producer: {
          tool: "tabcap",
          version: TOOL_VERSION,
          daemon: TOOL_VERSION,
          extension: null,
          browser: { name: "Chrome for Testing", version: o.browser.version.replace(/^[^/]*\//, ""), userAgent: o.browser.userAgent, webdriver: o.browser.webdriver, ...(o.browser.launch ?? {}) },
          platform: `${process.platform}-${process.arch}`,
        },
        session: { name: o.session, site: o.site?.site ?? null, account: o.site?.account ?? null, proxy: o.site?.proxy ?? null },
        mode: { capture: "mixed", trace: false, raw: true, humanRecorder: o.humanRecorder === true },
      },
      ...(o.scrubOut === undefined ? {} : { scrubLine: o.scrubOut }),
    });
    const raw = createWriteStream(join(o.dir, "raw", "cdp.jsonl"), { flags: "a", mode: 0o600 });
    const r = new Recorder(writer, raw, o);
    r.writer.updateManifest((m) => {
      m.record = { bodies: r.bodies };
    });
    r.put({ ts: nowMs(), mono: null, kind: "session", actor: "system", tab: null, cmd: null, phase: "start", name: o.session, mode: { capture: "mixed", trace: false, raw: true } });
    r.offs.push(
      o.t.onEvent((e) => r.onEvent(e)),
      o.t.onAttach((x) => r.onChildAttach(x)),
      o.t.onDetach((x) => r.onDetach(x)),
      o.tabs.onTabAdded((tab) => (tab.session === o.session ? r.addTab(tab, tab.reason === "borrowed" ? "attach" : "open") : Promise.resolve())),
      o.tabs.onNav((tab, e) => r.onNav(tab, e)),
      o.tabs.onTabTaken((tab, by) => r.onTaken(tab, by)),
    );
    if (o.console !== undefined && o.console !== null) r.offs.push(o.console.onEntry((tabId, en) => r.onConsole(tabId, en)));
    for (const tab of o.tabs.sessionTabs(o.session)) {
      await r.addTab(tab, "attach");
      // Children (OOPIFs, workers) that attached before recording started.
      for (const child of o.t.targets()) if (child.parentSessionId === tab.sessionId) await r.enableOn(child);
    }
    for (const tab of o.tabs.sessionTabs(o.session)) await r.cookieState(tab, "session-start");
    return r;
  }

  /** `state` snapshots written so far (docs/04 §4.1), for `daemon status`. */
  stateCount = 0;

  /**
   * One `state` cookies event for a tab (docs/04 §4.1): Network.getCookies on
   * the tab's session as CDP returns it, stored as a blob. A tab that is gone,
   * or a CDP error, writes nothing (logged): a snapshot is evidence, never a
   * reason to fail the recording. `committed`: the URL of a root commit (the
   * `nav` snapshot), asked for explicitly (navCookieParams).
   */
  private async cookieState(tab: Tab, reason: StateReason, committed: string | null = null): Promise<void> {
    const bt = this.bundleTab.get(tab.id);
    if (bt === undefined || tab.closed || this.writerClosed) return;
    const url = committed ?? tab.url;
    let cookies: Record<string, unknown>[];
    try {
      cookies = cookieArray(await this.t.send("Network.getCookies", committed === null ? {} : navCookieParams(committed), tab.sessionId, 5000));
    } catch (e) {
      log.warn("recorder: cookie snapshot failed", { tab: tab.id, reason, error: String(e) });
      return;
    }
    const put = await this.writer.putBlob(JSON.stringify(cookies));
    if (put.outcome !== "stored" || this.writerClosed) return;
    this.put({ ts: nowMs(), mono: null, kind: "state", actor: "system", tab: bt, cmd: this.cmdRef(tab.id), ...cookieStateFields(stateOrigin(url), put.ref, cookies.length, reason) });
    this.stateCount++;
    try {
      this.opts.onCookieState?.();
    } catch (e) {
      log.warn("recorder: onCookieState failed", { error: String(e) });
    }
  }

  /**
   * docs/04 §16: in `direct` mode the human only steps in at a handoff, so every
   * event is the AI's unless a handoff is in its human-active state (0.7.1-A:
   * the session waits and the take-over listener saw the human's input since).
   * The old "outside a command window = human" rule mislabelled the requests a
   * navigate leaves running. The `cmd` field still says which command window
   * an event fell into.
   */
  private actor(tabId: string | null): Actor {
    if (this.opts.humanActive?.() === true) return "human";
    // docs/04 §52.1 (11-12): a navigation on this tab that neither the session nor the page made, and its nav epoch.
    return tabId !== null && this.opts.tabs.external(tabId) ? "external" : "ai";
  }

  private async enableOn(x: { sessionId: string; type: string }): Promise<void> {
    const sid = x.sessionId;
    const host = this.sessions.get(sid) ?? this.opts.tabs.bySession(sid);
    if (host === undefined) return;
    this.sessions.set(sid, host);
    await this.t.send("Network.enable", NETWORK_ENABLE, sid, 10_000);
    if (x.type === "page" || x.type === "iframe") await this.t.send("Fetch.enable", FETCH_ENABLE, sid, 10_000);
  }

  private async addTab(tab: Tab, phase: "open" | "attach"): Promise<void> {
    if (this.stopping || this.bundleTab.has(tab.id)) return;
    const bt = `t${this.bundleTab.size + 1}`;
    this.bundleTab.set(tab.id, bt);
    this.sessions.set(tab.sessionId, tab);
    this.put({
      ts: nowMs(),
      mono: null,
      kind: "tab",
      actor: "system",
      tab: bt,
      cmd: this.cmdRef(tab.id),
      phase,
      chromeTabId: null,
      targetId: tab.targetId,
      owned: tab.owned,
      url: tab.url,
      title: tab.title,
      reason: tab.reason,
      ...fromField(this.opts.tabs.takenFromOf(tab.id)),
    });
    const entry: ManifestTab = { tab: bt, chromeTabId: null, owned: tab.owned, firstUrl: tab.url };
    this.writer.updateManifest((m) => m.session.tabs.push(entry));
    if (tab.url !== "" && tab.url !== "about:blank") this.writeNav(tab, tab.url, "navigation", null, true);
    await this.t.send("Network.enable", NETWORK_ENABLE, tab.sessionId, 10_000);
    await this.t.send("Fetch.enable", FETCH_ENABLE, tab.sessionId, 10_000);
  }

  private async onChildAttach(x: AttachedTarget): Promise<void> {
    if (this.stopping || x.parentSessionId === null) return;
    const host = this.sessions.get(x.parentSessionId);
    if (host === undefined) return;
    this.sessions.set(x.sessionId, host);
    const type = x.type === "iframe" || x.type === "service_worker" || x.type === "worker" ? x.type : "worker";
    this.put({
      ts: nowMs(),
      mono: null,
      kind: "tab",
      actor: "system",
      tab: this.bundleTab.get(host.id) ?? null,
      cmd: this.cmdRef(host.id),
      phase: "attach",
      target: { id: x.targetId, type, url: x.url, sessionId: x.sessionId },
    });
    await this.enableOn(x);
  }

  /**
   * docs/04 §52.4: another session took this recording's tab. The tab event says so,
   * requests still open on it end as `detached`, and this recording's instrumentation
   * leaves the tab (the taking session's recording, if any, turns its own on after this).
   */
  private async onTaken(tab: Tab, by: string): Promise<void> {
    const bt = this.bundleTab.get(tab.id);
    if (bt === undefined || this.stopping || this.writerClosed) return;
    const sids = [...this.sessions].filter(([, host]) => host.id === tab.id).map(([sid]) => sid);
    this.flush((p) => sids.includes(p.sessionId), "detached");
    for (const sid of sids) this.sessions.delete(sid);
    this.put({ ts: nowMs(), mono: null, kind: "tab", actor: "system", tab: bt, cmd: null, phase: "detach", reason: "taken", by, url: tab.url });
    for (const sid of sids) {
      await this.t.send("Fetch.disable", {}, sid, 5000).catch(() => undefined);
      if (sid === tab.sessionId && tab.emulation.networkConditions !== undefined) continue;
      await this.t.send("Network.disable", {}, sid, 5000).catch(() => undefined);
    }
  }

  private onDetach(x: AttachedTarget): void {
    const host = this.sessions.get(x.sessionId);
    if (host === undefined || this.stopping) return;
    this.flush((p) => p.sessionId === x.sessionId, "detached");
    this.sessions.delete(x.sessionId);
    if (x.sessionId === host.sessionId) {
      this.put({ ts: nowMs(), mono: null, kind: "tab", actor: "system", tab: this.bundleTab.get(host.id) ?? null, cmd: this.cmdRef(host.id), phase: "close", reason: "closed", url: host.url });
    }
  }

  private writeNav(tab: Tab, url: string, type: NavType, loaderId: string | null, initial = false): void {
    const bt = this.bundleTab.get(tab.id) ?? null;
    const from = this.urlOf.get(tab.id) ?? null;
    const ev = this.put((seq) => ({
      ts: nowMs(),
      mono: null,
      kind: "nav",
      actor: this.actor(tab.id),
      tab: bt,
      cmd: this.cmdRef(tab.id),
      frame: "root",
      nav: `n-${seq}`,
      url,
      from,
      type,
      loaderId,
      loadEvent: null,
      ...(initial ? { initial: true } : {}),
    }));
    this.navOf.set(tab.id, typeof ev["nav"] === "string" ? ev["nav"] : `n-${ev.seq}`);
    this.urlOf.set(tab.id, url);
  }

  private onNav(tab: Tab, e: CdpEvent): void {
    if (this.stopping || !this.bundleTab.has(tab.id)) return;
    if (e.method === "Page.frameNavigated") {
      const f = isRecord(e.params["frame"]) ? e.params["frame"] : {};
      const loaderId = str(f, "loaderId");
      this.lastCommit.set(tab.id, performance.now());
      // Requests of the old document will get no further events (spike 2).
      this.flush((p) => p.sessionId === tab.sessionId && p.loaderId !== loaderId, "navigated", NAV_GRACE_MS);
      const type = tab.navType ?? "navigation";
      const url = str(f, "url") ?? tab.url;
      this.writeNav(tab, url, type, loaderId);
      // The new document's own request started before the commit; it belongs to the new epoch.
      const nav = this.navOf.get(tab.id) ?? null;
      for (const q of this.pending.values()) if (q.sessionId === tab.sessionId && loaderId !== null && q.loaderId === loaderId) q.nav = nav;
      // Set-Cookie of the new document is stored by the time it commits.
      if (navWantsCookies(type, false)) this.track(this.cookieState(tab, "nav", url));
    } else {
      this.writeNav(tab, str(e.params, "url") ?? tab.url, "history", null);
    }
  }

  private raw_(e: CdpEvent): void {
    if (!/^(Network|Fetch)\.|^Page\.(frameNavigated|navigatedWithinDocument)$/.test(e.method)) return;
    const line = JSON.stringify({ t: nowMs(), sessionId: e.sessionId, method: e.method, params: e.params });
    this.raw.write((this.opts.scrubOut === undefined ? line : this.opts.scrubOut(line)) + "\n");
  }

  private onEvent(e: CdpEvent): void {
    if (this.stopping || e.sessionId === null) return;
    const tab = this.sessions.get(e.sessionId);
    if (tab === undefined) return;
    this.raw_(e);
    const p = e.params;
    const rid = str(p, "requestId");
    const key = rid === null ? "" : `${e.sessionId}|${rid}`;
    switch (e.method) {
      case "Network.requestWillBeSent":
        if (rid !== null) this.onRequest(e.sessionId, tab, rid, p);
        return;
      case "Network.requestWillBeSentExtraInfo":
        if (rid !== null) this.extraReq.set(key, normalizeHeaders(p["headers"]));
        return;
      case "Network.responseReceivedExtraInfo":
        if (rid !== null) this.extraResp.set(key, normalizeHeaders(p["headers"]));
        return;
      case "Network.responseReceived": {
        const q = this.pending.get(key);
        if (q === undefined) return;
        q.response = isRecord(p["response"]) ? p["response"] : null;
        q.responseMono = msOf(num(p, "timestamp"));
        q.type = resourceType(p["type"]);
        // 0.9-C: a streaming response is read as it arrives; rule 9 (the Fetch body of an unread response) never applies to it.
        if (q.response !== null && isStreamingType(str(q.response, "mimeType"))) this.streamStart(key, q);
        else this.armUnread(key, q);
        return;
      }
      case "Network.dataReceived":
        this.streams.get(key)?.data(p, msOf(num(p, "timestamp")));
        return;
      case "Network.loadingFinished": {
        const q = this.pending.get(key);
        if (q === undefined) return;
        this.pending.delete(key);
        this.disarmUnread(key);
        this.track(this.finishOk(q, msOf(num(p, "timestamp"))), [q]);
        return;
      }
      case "Network.loadingFailed": {
        const q = this.pending.get(key);
        if (q === undefined) return;
        this.pending.delete(key);
        this.disarmUnread(key);
        const error = {
          text: str(p, "errorText") ?? "failed",
          canceled: p["canceled"] === true,
          blockedReason: str(p, "blockedReason"),
        };
        const endMono = msOf(num(p, "timestamp"));
        const missing = { reason: "failed" as const, detail: error.text };
        const stream = this.streams.get(key);
        if (stream === undefined) {
          this.track(this.write(q, { outcome: "failed", endMono, body: null, missing, error }), [q]);
          return;
        }
        // 0.9-C: what arrived of a stream cut short is kept (partial).
        this.streams.delete(key);
        this.track(stream.ready.then(() => this.write(q, { outcome: "failed", endMono, error, ...cutShort(stream, missing) })), [q]);
        return;
      }
      case "Fetch.requestPaused":
        this.track(this.onPaused(e.sessionId, p));
        return;
      case "Network.webSocketCreated":
        if (rid !== null) this.wsConn(key, rid, tab, p);
        return;
      case "Network.webSocketWillSendHandshakeRequest": {
        if (rid === null) return;
        this.wsConn(key, rid, tab, p);
        const wall = num(p, "wallTime");
        this.ws.willSend(key, rid, p, msOf(num(p, "timestamp")), wall === null ? null : wallTimeToTs(wall));
        return;
      }
      case "Network.webSocketHandshakeResponseReceived":
        if (rid === null) return;
        this.wsConn(key, rid, tab, p);
        this.writeHandshake(this.ws.handshakeResponse(key, rid, p, msOf(num(p, "timestamp"))), e.sessionId, tab, "finished", null);
        return;
      case "Network.webSocketFrameSent":
      case "Network.webSocketFrameReceived":
        if (rid !== null) this.wsFrame(key, rid, e.sessionId, tab, e.method === "Network.webSocketFrameSent" ? "send" : "recv", p);
        return;
      case "Network.webSocketFrameError":
        if (rid !== null) this.wsEnd(key, e.sessionId, tab, "error", str(p, "errorMessage") ?? "websocket error", msOf(num(p, "timestamp")));
        return;
      case "Network.webSocketClosed":
        if (rid !== null) this.wsEnd(key, e.sessionId, tab, "close", null, msOf(num(p, "timestamp")));
        return;
    }
  }

  private wsConn(key: string, rid: string, tab: Tab, p: Record<string, unknown>): WsConn {
    const conn = this.ws.created(key, rid, p);
    if (conn.nav === null) conn.nav = this.navOf.get(tab.id) ?? null;
    return conn;
  }

  /** The handshake as a `request` event (type websocket); written once, before the first frame. */
  private writeHandshake(
    c: WsConn,
    sid: string,
    tab: Tab,
    outcome: "finished" | "failed" | "incomplete",
    error: { text: string; canceled: boolean; blockedReason: string | null } | null,
    missingReason: BodyMissingReason | null = null,
  ): string {
    if (c.handshake !== null) return c.handshake;
    const q: Pending = {
      key: c.key,
      sessionId: sid,
      tab,
      requestId: c.requestId,
      loaderId: null,
      frameId: null,
      type: "websocket",
      method: "GET",
      url: c.url,
      urlFragment: null,
      initiator: c.initiator,
      headers: c.reqHeaders,
      postData: null,
      hasPostData: false,
      startMono: c.startMono,
      wallTs: c.wallTs,
      startedLocal: performance.now(),
      nav: c.nav,
      redirectFrom: null,
      redirectPending: null,
      response: c.response,
      responseMono: c.responseMono,
      fetchId: null,
      fetchCmd: null,
      fetchCredentials: null,
      actor: this.actor(tab.id),
      cmd: this.cmdRef(tab.id),
    };
    const missing: { reason: BodyMissingReason; detail: string | null } =
      missingReason !== null
        ? { reason: missingReason, detail: null }
        : c.response === null
          ? { reason: "failed", detail: error?.text ?? "no handshake response" }
          : { reason: "unsupported", detail: "websocket handshake has no body" };
    const ev = this.buildEvent(q, {
      outcome,
      endMono: c.responseMono,
      body: null,
      missing,
      error,
      extraReq: this.extraReq.get(c.key) ?? null,
      extraResp: this.extraResp.get(c.key) ?? null,
    });
    this.extraReq.delete(c.key);
    this.extraResp.delete(c.key);
    c.handshake = this.appendRequest(q, ev, missing.reason);
    return c.handshake;
  }

  private wsFrame(key: string, rid: string, sid: string, tab: Tab, direction: "send" | "recv", p: Record<string, unknown>): void {
    // A socket opened before recording started: its frames still get a (response-less) handshake.
    const conn = this.ws.get(key) ?? this.wsConn(key, rid, tab, {});
    const ws = this.writeHandshake(conn, sid, tab, conn.response === null ? "incomplete" : "finished", null, conn.response === null ? "unsupported" : null);
    this.ws.frame(key, direction);
    const payload = framePayload(p["response"]);
    if (payload === null) return; // control frame or malformed: raw/cdp.jsonl keeps it
    const mono = msOf(num(p, "timestamp"));
    const ts = WsBook.tsOf(conn, mono) ?? nowMs();
    this.appendWs(tab, ws, conn.url, { ts, mono, phase: "frame", direction, opcode: payload.opcode, bytes: payload.bytes, inline: payload.inline, reason: null });
  }

  private wsEnd(key: string, sid: string, tab: Tab, phase: "close" | "error", reason: string | null, mono: number | null): void {
    const conn = phase === "close" ? this.ws.close(key) : this.ws.get(key);
    if (conn === undefined) return;
    const ws = this.writeHandshake(conn, sid, tab, "failed", { text: reason ?? "closed before the handshake completed", canceled: false, blockedReason: null });
    const ts = WsBook.tsOf(conn, mono) ?? nowMs();
    this.appendWs(tab, ws, conn.url, { ts, mono, phase, direction: null, opcode: null, bytes: null, inline: null, reason });
  }

  private appendWs(
    tab: Tab,
    ws: string,
    url: string,
    f: { ts: number; mono: number | null; bytes: Uint8Array | null; inline: string | null; reason: string | null } & (
      | { phase: "frame"; direction: "send" | "recv"; opcode: 1 | 2 }
      | { phase: "close" | "error"; direction: null; opcode: null }
    ),
  ): void {
    const actor = this.actor(tab.id);
    const cmd = this.cmdRef(tab.id);
    const bt = this.bundleTab.get(tab.id) ?? null;
    this.wsChain = this.wsChain
      .then(async () => {
        let payload: InlineOrBlob | null = null;
        let reason = f.reason;
        if (f.inline !== null) payload = { inline: f.inline };
        else if (f.bytes !== null) {
          const put = await this.writer.putBlob(f.bytes);
          if (put.outcome === "stored") payload = { blob: put.ref, size: put.size };
          else reason = `payload too large: ${put.size} bytes > ${put.cap}`;
        }
        if (this.writerClosed) return;
        const stored = this.put({
          ts: f.ts,
          mono: f.mono,
          kind: "ws",
          actor,
          tab: bt,
          cmd,
          ...(f.phase === "frame" ? { ws, phase: f.phase, direction: f.direction, opcode: f.opcode, payload, reason } : { ws, phase: f.phase, reason }),
        });
        this.frames.push({
          id: `${ws}:${stored.seq}`,
          ws,
          seq: stored.seq,
          tab: tab.id,
          url,
          phase: f.phase,
          direction: f.direction,
          opcode: f.opcode,
          size: f.bytes === null ? null : f.bytes.length,
          ts: f.ts,
          blob: payload !== null && "blob" in payload ? payload.blob : null,
          inline: payload !== null && "inline" in payload ? payload.inline : null,
          reason,
        });
      })
      .catch((e: unknown) => log.error("recorder: ws write failed", { error: String(e) }));
    this.track(this.wsChain);
  }

  private onRequest(sid: string, tab: Tab, rid: string, p: Record<string, unknown>): void {
    const key = `${sid}|${rid}`;
    const req = isRecord(p["request"]) ? p["request"] : {};
    let redirectFrom: string | null = null;
    let redirectPending: Promise<string | null> | null = null;
    const prev = this.pending.get(key);
    // 0.6-A: a redirect hop stays with the fetch it belongs to.
    let fetch: FetchAttribution | null = prev !== undefined && prev.fetchId !== null ? { fetchId: prev.fetchId, cmd: prev.fetchCmd, credentials: prev.fetchCredentials } : null;
    if (prev !== undefined && isRecord(p["redirectResponse"])) {
      this.pending.delete(key);
      this.disarmUnread(key);
      prev.response = p["redirectResponse"];
      const reqHeadersExtra = this.extraReq.get(key);
      const respExtra = this.extraResp.get(key);
      this.extraReq.delete(key);
      this.extraResp.delete(key);
      // 0.6-D (docs/05 s49): the redirected hop keeps its own request body, under the same rules as any
      // request (write()): inline up to INLINE_POST_MAX, else a blob; Network.getRequestPostData when the
      // event only said hasPostData. Before, this event was built without postData (a 302 answered POST
      // was recorded with postData null).
      const ev = this.buildEvent(prev, {
        outcome: "finished",
        endMono: msOf(num(p, "timestamp")),
        body: null,
        missing: { reason: "redirect", detail: null },
        error: null,
        extraReq: reqHeadersExtra ?? null,
        extraResp: respExtra ?? null,
        postData: prev.postData !== null && prev.postData.length <= INLINE_POST_MAX ? { inline: prev.postData } : null,
      });
      const inlineOnly = prev.postData === null ? !prev.hasPostData : prev.postData.length <= INLINE_POST_MAX;
      if (inlineOnly && prev.redirectPending === null) redirectFrom = this.appendRequest(prev, ev);
      else {
        // The body goes to blob storage (or is asked for) first; the next hop waits for this hop's id.
        const before = prev.redirectPending;
        redirectPending = (async () => {
          if (before !== null) prev.redirectFrom = await before;
          const post = inlineOnly ? null : await this.postOf(prev);
          if (this.writerClosed) return null;
          const req = ev.request;
          const request = post === null ? req : { ...req, postData: post.postData, ...(post.postDataMissing === null ? {} : { postDataMissing: post.postDataMissing }) };
          return this.appendRequest(prev, { ...ev, request, redirect: prev.redirectFrom === null ? null : { from: prev.redirectFrom } });
        })();
        const tracked = redirectPending;
        this.track(tracked.then(() => undefined));
      }
    }
    const url = str(req, "url") ?? "";
    const frag = str(req, "urlFragment");
    let postData = str(req, "postData");
    if (postData === null && Array.isArray(req["postDataEntries"])) {
      const parts = req["postDataEntries"].map((x) => (isRecord(x) && typeof x["bytes"] === "string" ? Buffer.from(x["bytes"], "base64") : Buffer.alloc(0)));
      if (parts.length > 0) postData = Buffer.concat(parts).toString("utf8");
    }
    fetch ??= this.attribute(sid, req["headers"], p["initiator"]);
    if (fetch !== null) this.fetchOfKey.set(key, fetch.fetchId);
    this.pending.set(key, {
      key,
      sessionId: sid,
      tab,
      requestId: rid,
      loaderId: str(p, "loaderId"),
      frameId: str(p, "frameId"),
      type: resourceType(p["type"]),
      method: str(req, "method") ?? "GET",
      url,
      urlFragment: frag,
      initiator: isRecord(p["initiator"]) ? p["initiator"] : null,
      headers: normalizeHeaders(req["headers"]),
      postData,
      hasPostData: req["hasPostData"] === true,
      startMono: msOf(num(p, "timestamp")),
      wallTs: num(p, "wallTime") === null ? null : wallTimeToTs(num(p, "wallTime") ?? 0),
      startedLocal: performance.now(),
      nav: this.navOf.get(tab.id) ?? null,
      redirectFrom,
      redirectPending,
      response: null,
      responseMono: null,
      fetchId: fetch?.fetchId ?? null,
      fetchCmd: fetch?.cmd ?? null,
      fetchCredentials: fetch?.credentials ?? null,
      actor: this.actor(tab.id),
      cmd: this.cmdRef(tab.id),
    });
  }

  // ---------------------------------------------------------------- 0.6-A tabcap fetch attribution

  /** Fetches in flight, by fetchId. */
  private fetchRegs = new Map<string, FetchReg>();
  /** Request key → fetchId, for preflights of attributed requests. */
  private fetchOfKey = new Map<string, string>();
  /** Requests written per fetchId (redirect hops, preflights, the final one). */
  private fetchWritten = new Map<string, FetchRecord[]>();
  private fetchWaiters = new Map<string, Array<(r: FetchRecord) => void>>();
  /** Request-stage interception holds per CDP session (refcount). */
  private requestStage = new Map<string, number>();

  /**
   * Which fetch a new request belongs to (deterministic): the marker header
   * the helper sent (same-origin), else the helper's function and scriptId on
   * the initiator stack (cross-origin), else a preflight's initiator request.
   */
  private attribute(sid: string, headers: unknown, initiator: unknown): FetchAttribution | null {
    if (this.fetchRegs.size === 0) return null;
    const of = (r: FetchReg): FetchAttribution => ({ fetchId: r.fetchId, cmd: r.cmd, credentials: r.credentials });
    const marker = markerOf(headers);
    const byMarker = marker === null ? undefined : this.fetchRegs.get(marker);
    if (byMarker !== undefined && byMarker.sessionId === sid) return of(byMarker);
    const byStack = initiatorMatch(initiator, this.fetchRegs.values(), sid);
    if (byStack !== null) return of(byStack);
    if (isRecord(initiator) && initiator["type"] === "preflight" && typeof initiator["requestId"] === "string") {
      const main = this.fetchOfKey.get(`${sid}|${initiator["requestId"]}`);
      const reg = main === undefined ? undefined : this.fetchRegs.get(main);
      if (reg !== undefined) return of(reg);
    }
    return null;
  }

  /** Register a fetch before its helper runs; `forgetFetch` when the command is done. */
  expectFetch(reg: FetchReg): void {
    this.fetchRegs.set(reg.fetchId, reg);
  }

  forgetFetch(fetchId: string): void {
    this.fetchRegs.delete(fetchId);
    this.fetchWritten.delete(fetchId);
    this.fetchWaiters.delete(fetchId);
    for (const [k, v] of this.fetchOfKey) if (v === fetchId) this.fetchOfKey.delete(k);
  }

  /** Requests written so far for a fetch (`r-N`, in order). */
  fetchRequests(fetchId: string): string[] {
    return (this.fetchWritten.get(fetchId) ?? []).map((r) => r.entry.id);
  }

  /** The fetch's final request once written (not a redirect hop, not a preflight), or null after `ms`. */
  waitFetch(fetchId: string, ms: number): Promise<FetchRecord | null> {
    const done = (this.fetchWritten.get(fetchId) ?? []).find(isFinalFetch);
    if (done !== undefined) return Promise.resolve(done);
    return new Promise((resolve) => {
      const wake = (r: FetchRecord) => {
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        const list = (this.fetchWaiters.get(fetchId) ?? []).filter((w) => w !== wake);
        if (list.length > 0) this.fetchWaiters.set(fetchId, list);
        else this.fetchWaiters.delete(fetchId);
        resolve(null);
      }, Math.max(0, ms));
      this.fetchWaiters.set(fetchId, [...(this.fetchWaiters.get(fetchId) ?? []), wake]);
    });
  }

  private noteFetchWritten(fetchId: string, r: FetchRecord): void {
    if (!this.fetchRegs.has(fetchId)) return;
    this.fetchWritten.set(fetchId, [...(this.fetchWritten.get(fetchId) ?? []), r]);
    if (!isFinalFetch(r)) return;
    const ws = this.fetchWaiters.get(fetchId) ?? [];
    this.fetchWaiters.delete(fetchId);
    for (const w of ws) w(r);
  }

  /**
   * Pause the tab's fetch() requests at the Request stage too while a marked
   * fetch is in flight, so the recorder removes the marker before the request
   * leaves Chrome; returns the release (the Response-stage patterns stay).
   */
  async holdRequestStage(sid: string): Promise<() => Promise<void>> {
    const n = this.requestStage.get(sid) ?? 0;
    this.requestStage.set(sid, n + 1);
    if (n === 0) await this.t.send("Fetch.enable", { patterns: [...FETCH_ENABLE.patterns, FETCH_REQUEST_STAGE] }, sid, 10_000);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const left = (this.requestStage.get(sid) ?? 1) - 1;
      if (left > 0) {
        this.requestStage.set(sid, left);
        return;
      }
      this.requestStage.delete(sid);
      if (this.stopping) return;
      await this.t.send("Fetch.enable", FETCH_ENABLE, sid, 10_000).catch((e: unknown) => log.warn("recorder: restoring the Fetch patterns failed", { error: String(e) }));
    };
  }

  /** True while an XHR / fetch of this session (other than `except`) has neither body nor response yet. */
  private oldDocBusy(sid: string, except: string | null): boolean {
    for (const q of this.pending.values()) {
      if (q.sessionId !== sid || q.requestId === except || (q.type !== "xhr" && q.type !== "fetch")) continue;
      if (q.response === null && !this.fetched.has(q.key)) return true;
    }
    return false;
  }

  private async onPaused(sid: string, p: Record<string, unknown>): Promise<void> {
    const interceptionId = str(p, "requestId");
    if (interceptionId === null) return;
    const networkId = str(p, "networkId");
    const tab = this.sessions.get(sid);
    if (num(p, "responseStatusCode") === null && str(p, "responseErrorReason") === null) {
      // 0.6-A Request stage (only while a marked `tabcap fetch` is in flight): drop the marker header.
      const req = isRecord(p["request"]) ? p["request"] : {};
      const marked = markerOf(req["headers"]) !== null;
      await this.t
        .send("Fetch.continueRequest", marked ? { requestId: interceptionId, headers: continueHeaders(req["headers"]) } : { requestId: interceptionId }, sid, 10_000)
        .catch((e: unknown) => log.debug("Fetch.continueRequest failed (tolerated)", { error: String(e) }));
      return;
    }
    try {
      // 0.9-C (docs/04 §47): a streaming response goes on at once (the finally below); Fetch.getResponseBody
      // would only answer once the stream ended, and the page would get nothing until then.
      if (isStreamingType(pausedHeader(p["responseHeaders"], "content-type"))) return;
      // 0.9-D (docs/04 §48): an attachment is a download; its body would be read whole first (see the header).
      if (isAttachment(pausedHeader(p["responseHeaders"], "content-disposition"))) return;
      if (p["resourceType"] === "Document" && tab !== undefined && str(p, "frameId") === tab.targetId) {
        const until = performance.now() + DOC_HOLD_MS;
        while (this.oldDocBusy(sid, networkId) && performance.now() < until) await Bun.sleep(2);
      }
      const status = num(p, "responseStatusCode");
      if (networkId !== null && status !== null && str(p, "responseErrorReason") === null && noBodyReason("GET", status) === null) {
        const r = await this.t.send("Fetch.getResponseBody", { requestId: interceptionId }, sid, 10_000);
        const body = str(r, "body");
        if (body !== null) {
          // Keep Fetch's own response line: Network may never deliver one for a request cut by navigation.
          const headers: Record<string, string> = {};
          for (const h of Array.isArray(p["responseHeaders"]) ? p["responseHeaders"] : []) {
            if (!isRecord(h)) continue;
            const name = str(h, "name");
            const value = str(h, "value");
            if (name === null || value === null) continue;
            const k = name.toLowerCase();
            headers[k] = headers[k] === undefined ? value : `${headers[k]}\n${value}`;
          }
          const ct = headers["content-type"] ?? null;
          const response = { status, statusText: str(p, "responseStatusText") ?? "", headers, mimeType: ct === null ? null : (ct.split(";")[0]?.trim() ?? null), fromFetch: true };
          this.fetched.set(`${sid}|${networkId}`, { bytes: bodyBytes(body, r["base64Encoded"] === true), response });
        }
      }
    } catch (e) {
      log.debug("Fetch.getResponseBody failed", { error: String(e) });
    } finally {
      // The request may have been cancelled meanwhile: "Invalid InterceptionId." is expected (spike 2).
      await this.t.send("Fetch.continueResponse", { requestId: interceptionId }, sid, 10_000).catch((e: unknown) => {
        log.debug("Fetch.continueResponse failed (tolerated)", { error: String(e) });
      });
    }
  }

  private async finishOk(q: Pending, endMono: number | null): Promise<void> {
    const status = q.response === null ? null : num(q.response, "status");
    let body: Uint8Array | null = null;
    let missing: { reason: BodyMissingReason; detail: string | null } | null = null;
    const pre = status === null ? null : noBodyReason(q.method, status);
    const viaFetch = this.fetched.get(q.key);
    this.fetched.delete(q.key);
    const stream = this.streams.get(q.key);
    this.streams.delete(q.key);
    if (stream !== undefined) await stream.ready;
    // 0.9-C: a stream read as it arrived is written from those bytes (same as Network.getResponseBody, one round trip less).
    const streamed = stream === undefined ? null : stream.bytes();
    let spans: ByteSpan[] | null = null;
    let skipped = false;
    if (pre !== null) missing = { reason: pre, detail: null };
    else if (q.type === "websocket") missing = { reason: "unsupported", detail: "websocket handshake has no body" };
    // 0.6-I: a body the --bodies mode skips is never asked from Chrome.
    else if (!keepsBody(this.bodies, q.type)) skipped = true;
    else if (stream !== undefined && stream.tooLarge) missing = tooLarge(stream);
    else if (stream !== undefined && streamed !== null) {
      body = streamed;
      spans = stream.spans();
    } else if (viaFetch !== undefined) body = viaFetch.bytes;
    else {
      try {
        const r = await this.t.send("Network.getResponseBody", { requestId: q.requestId }, q.sessionId, 20_000);
        body = bodyBytes(str(r, "body") ?? "", r["base64Encoded"] === true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const commit = this.lastCommit.get(q.tab.id);
        missing = { reason: bodyErrorReason(msg, commit !== undefined && commit > q.startedLocal, q.tab.closed), detail: msg };
      }
    }
    await this.write(q, { outcome: "finished", endMono, body, missing, error: null, skipped, spans });
  }

  private async write(
    q: Pending,
    o: {
      outcome: "finished" | "failed" | "incomplete";
      endMono: number | null;
      body: Uint8Array | null;
      missing: { reason: BodyMissingReason; detail: string | null } | null;
      error: { text: string; canceled: boolean; blockedReason: string | null } | null;
      unreadByPage?: boolean;
      /** 0.6-I: the --bodies mode skips this body (finishOk did not ask for it). */
      skipped?: boolean;
      /** 0.9-C: the body is what arrived of a stream that did not end normally. */
      partial?: true;
      /** 0.9-C: when the body's bytes arrived (a stream read as it arrived); null / absent: unknown. */
      spans?: ByteSpan[] | null;
    },
  ): Promise<void> {
    let bodyRef: { blob: string; size: number; partial?: true } | null = null;
    let missing = o.missing;
    // 0.6-I: a body Fetch rescued (navigation, unread by the page) is dropped too when the mode skips its type.
    const skipped = o.skipped === true || (o.body !== null && !keepsBody(this.bodies, q.type));
    if (skipped) missing = null;
    else if (o.body !== null) {
      const put = await this.writer.putBlob(o.body);
      if (put.outcome === "stored") bodyRef = { blob: put.ref, size: put.size, ...(o.partial === true ? { partial: true as const } : {}) };
      else missing = { reason: "too-large", detail: `${put.size} bytes > ${put.cap}` };
    }
    const { postData, postDataMissing, post } = await this.postOf(q);
    if (q.redirectPending !== null) q.redirectFrom = await q.redirectPending;
    const decoded = await this.decodeBodies(q, post, postData !== null, o.body !== null && bodyRef !== null ? o.body : null);
    // 0.9-C: the messages of a stored event stream body, large data in blobs first (docs/04 §47).
    const messages = o.body !== null && bodyRef !== null && q.response !== null && isEventStream(str(q.response, "mimeType")) ? await this.sseMessages(o.body, o.spans ?? null) : [];
    if (this.writerClosed) return;
    const ev = this.buildEvent(q, {
      outcome: o.outcome,
      endMono: o.endMono,
      body: bodyRef,
      missing,
      error: o.error,
      extraReq: this.extraReq.get(q.key) ?? null,
      extraResp: this.extraResp.get(q.key) ?? null,
      postData,
      postDataMissing,
      unreadByPage: o.unreadByPage === true && (bodyRef !== null || skipped),
      skipped,
      decoded,
    });
    this.extraReq.delete(q.key);
    this.extraResp.delete(q.key);
    this.appendRequest(q, ev, missing?.reason ?? null, messages.length === 0 ? undefined : (id) => this.appendSse(q, id, ev.ts, messages));
  }

  /** 0.9-C: parse an event stream body into messages; data over WS_INLINE_MAX bytes goes to a blob (docs/04 §47). */
  private async sseMessages(body: Uint8Array, spans: ByteSpan[] | null): Promise<SseOut[]> {
    const out: SseOut[] = [];
    for (const m of parseEventStream(body, spans)) {
      const bytes = new TextEncoder().encode(m.data);
      let data: InlineOrBlob = { inline: m.data };
      if (bytes.length > WS_INLINE_MAX) {
        // A message is part of a body already stored under the same cap, so the blob is never refused; inline if it were.
        const put = await this.writer.putBlob(bytes);
        if (put.outcome === "stored") data = { blob: put.ref, size: put.size };
      }
      out.push({ m, data, size: bytes.length });
    }
    return out;
  }

  /**
   * 0.9-C: the `sse` events of request `id`, written right after it (docs/04 §47):
   * envelope mono = `at`, ts from `at` on the request's clock (else the request's
   * ts), actor / cmd / nav the request's.
   */
  private appendSse(q: Pending, id: string, requestTs: number, messages: SseOut[]): void {
    const tab = this.bundleTab.get(q.tab.id) ?? null;
    for (const { m, data, size } of messages) {
      const ts = m.at !== null && q.wallTs !== null && q.startMono !== null ? Math.round((q.wallTs + (m.at - q.startMono)) * 1000) / 1000 : requestTs;
      const stored = this.put({ ts, mono: m.at, kind: "sse", actor: q.actor, tab, cmd: q.fetchCmd ?? q.cmd, sse: id, nav: q.nav, index: m.index, event: m.event, id: m.id, retry: m.retry, data, at: m.at });
      this.sse.push({
        id: `${id}:${stored.seq}`,
        request: id,
        seq: stored.seq,
        tab: q.tab.id,
        url: q.url,
        index: m.index,
        event: m.event,
        lastEventId: m.id,
        retry: m.retry,
        size,
        ts,
        at: m.at,
        blob: "blob" in data ? data.blob : null,
        inline: "inline" in data ? data.inline : null,
      });
    }
  }

  /** The request body of `q` as the bundle stores it (docs/04 §5.2): inline up to INLINE_POST_MAX, else a blob. */
  private async postOf(q: Pending): Promise<{ postData: InlineOrBlob | null; postDataMissing: { reason: string; detail: string | null } | null; post: string | null }> {
    let postData: InlineOrBlob | null = null;
    let postDataMissing: { reason: string; detail: string | null } | null = null;
    let post = q.postData;
    if (post === null && q.hasPostData) {
      try {
        post = str(await this.t.send("Network.getRequestPostData", { requestId: q.requestId }, q.sessionId, 5000), "postData");
      } catch (e) {
        postDataMissing = { reason: "unavailable", detail: e instanceof Error ? e.message : String(e) };
      }
    }
    if (post !== null) {
      if (post.length <= INLINE_POST_MAX) postData = { inline: post };
      else {
        const put = await this.writer.putBlob(post);
        if (put.outcome === "stored") postData = { blob: put.ref, size: put.size };
        else postDataMissing = { reason: "too-large", detail: null };
      }
    }
    return { postData, postDataMissing, post };
  }

  /**
   * Ask the decode plugins about the request body (as stored) and the response
   * body; the views go to blobs. Never throws: a failure is a `decoded` with
   * `ok: false`, an error here (bundle closed meanwhile) means no view.
   * 0.6-V: a CORS preflight and a 0-byte side are not offered (`decodeSkip`).
   */
  private async decodeBodies(q: Pending, post: string | null, postStored: boolean, body: Uint8Array | null): Promise<{ request: DecodedView | null; response: DecodedView | null }> {
    const none = { request: null, response: null };
    const dec = this.opts.decode;
    if (dec === undefined || dec === null || dec.empty) return none;
    // The plugin sees the headers as recorded: without a `tabcap fetch` marker (0.6-A).
    const reqH = mergeHeaders(withoutMarker(q.headers), this.extraReq.get(q.key) ?? null).headers;
    const side = async (direction: DecodeDirection, bytes: Uint8Array, mime: string | null, response: DecodeJob["response"]): Promise<DecodedView | null> => {
      if (decodeSkip({ method: q.method, initiatorType: q.initiator?.["type"], requestHeaders: reqH, body: bytes }) !== null) return null;
      try {
        const out = await dec.decode({ direction, id: null, url: q.url, method: q.method, requestHeaders: reqH, response, body: bytes, mime });
        if (out === null || this.writerClosed) return null;
        return await decodedField(out, (b) => this.writer.putBlob(b));
      } catch (e) {
        log.warn("recorder: decode failed", { error: String(e) });
        return null;
      }
    };
    const request = post !== null && postStored ? await side("request", new TextEncoder().encode(post), headerValue(reqH, "content-type"), null) : null;
    let response: DecodedView | null = null;
    if (body !== null && q.response !== null) {
      const respH = mergeHeaders(normalizeHeaders(q.response["headers"]), this.extraResp.get(q.key) ?? null).headers;
      response = await side("response", body, str(q.response, "mimeType") ?? headerValue(respH, "content-type"), { status: num(q.response, "status"), headers: respH });
    }
    return { request, response };
  }

  /** A `note` event from the daemon (decode plugin disabled …); written while the bundle is open, also during stop. */
  note(text: string, fields: Pick<NoteFields, "plugin"> = {}): number | null {
    if (this.writerClosed) return null;
    return this.put({ ts: nowMs(), mono: null, kind: "note", actor: "system", tab: null, cmd: this.cmdRef(null), text, refs: [], ...fields }).seq;
  }

  private writerClosed = false;
  private indexListeners = new Set<(e: NetEntry, event?: Record<string, unknown>) => void>();

  /** Called for every request written to the bundle (after its body is stored), with the stored event. */
  onIndexed(fn: (e: NetEntry, event?: Record<string, unknown>) => void): () => void {
    this.indexListeners.add(fn);
    return () => this.indexListeners.delete(fn);
  }

  /**
   * 0.8.2 (docs/04 §18): wait, at most `ms`, until every document of `tabId` whose response has
   * arrived is in the index, i.e. the guard has judged it. A navigation is ready once the new
   * document has a context, often before its loadingFinished and body write; on a slow machine
   * the answer went out first and missed the verify page the guard tripped on a moment later
   * (v07b, Windows CI, PR #29). False when the wait ran out.
   */
  async documentsIndexed(tabId: string, ms: number): Promise<boolean> {
    const doc = (q: Pending) => q.tab.id === tabId && q.type === "document" && q.response !== null;
    const waitFor = [...this.pending.values(), ...this.writing.values()].filter(doc);
    if (waitFor.length === 0) return true;
    const until = Date.now() + ms;
    while (waitFor.some((q) => this.pending.get(q.key) === q || this.writing.get(q.key) === q)) {
      if (this.writerClosed) return true;
      if (Date.now() >= until) return false;
      await Bun.sleep(10);
    }
    return true;
  }

  /** Requests of a tab (null: any tab) still waiting for loadingFinished / loadingFailed. */
  inflightOf(tabId: string | null): Array<{ key: string; method: string; url: string; loaderId: string | null }> {
    return [...this.pending.values()].filter((q) => tabId === null || q.tab.id === tabId).map((q) => ({ key: q.key, method: q.method, url: q.url, loaderId: q.loaderId }));
  }

  get recording(): boolean {
    return !this.writerClosed;
  }

  /**
   * 0.7-B `tabcap status`: the decode plugins of this recording, by name.
   * 0.7-E: the set follows `plugin enable` / `disable` during the recording;
   * this is every plugin it has had so far (enabled at `net start` or later).
   */
  get decodePlugins(): string[] {
    const d = this.opts.decode;
    if (d === undefined || d === null) return [];
    return d.used !== undefined ? [...d.used] : (d.plugins ?? []).map((p) => p.name);
  }

  /** For `daemon status`: where the bundle is and how much is in it. */
  status(): Record<string, unknown> {
    const m = this.writer.snapshot();
    return {
      session: this.session,
      bundle: this.dir,
      recording: !this.writerClosed,
      since: m.created,
      tabs: m.session.tabs.map((t) => t.tab),
      counts: { ...m.counts, wsFrames: this.frames.filter((f) => f.phase === "frame").length, console: this.consoleCount, state: this.stateCount, ...(this.signalCount > 0 ? { signals: this.signalCount } : {}), ...(this.scriptCount > 0 ? { scripts: this.scriptCount } : {}) },
      inflight: this.pending.size,
    };
  }

  private buildEvent(
    q: Pending,
    o: {
      outcome: "finished" | "failed" | "incomplete";
      endMono: number | null;
      body: { blob: string; size: number; partial?: true } | null;
      missing: { reason: BodyMissingReason; detail: string | null } | null;
      error: { text: string; canceled: boolean; blockedReason: string | null } | null;
      extraReq: Headers | null;
      extraResp: Headers | null;
      postData?: InlineOrBlob | null;
      postDataMissing?: { reason: string; detail: string | null } | null;
      unreadByPage?: boolean;
      decoded?: { request: DecodedView | null; response: DecodedView | null };
      skipped?: boolean;
    },
  ): RequestDraft {
    // 0.6-A: the marker of a `tabcap fetch` never reached the server (Request stage); the recorded headers say so.
    const reqH = mergeHeaders(withoutMarker(q.headers), o.extraReq);
    const r = q.response;
    // docs/04 §14: never `response: null`. No response at all (cut by a navigation,
    // failed before headers, still open at stop) → status null, empty headers, why.
    let response: ResponseFields =
      o.skipped === true
        ? { status: null, headers: {}, body: { skipped: SKIPPED_REASON }, bodyMissing: null }
        : { status: null, headers: {}, body: null, bodyMissing: o.missing ?? { reason: "unsupported", detail: "no response" } };
    if (r !== null) {
      const respH = mergeHeaders(normalizeHeaders(r["headers"]), o.extraResp);
      const ct = headerValue(respH.headers, "content-type");
      const port = num(r, "remotePort");
      const ip = str(r, "remoteIPAddress");
      response = {
        status: num(r, "status") ?? 0,
        statusText: str(r, "statusText") ?? "",
        headers: respH.headers,
        headersSource: respH.source,
        mimeType: str(r, "mimeType"),
        charset: str(r, "charset") ?? charsetOf(ct),
        protocol: str(r, "protocol"),
        remote: ip === null ? null : { ip, port },
        fromCache: r["fromDiskCache"] === true || r["fromPrefetchCache"] === true,
        fromServiceWorker: r["fromServiceWorker"] === true,
        fromPrefetch: r["fromPrefetchCache"] === true,
        body:
          o.skipped === true
            ? { skipped: SKIPPED_REASON }
            : o.body === null
              ? null
              : {
                  blob: o.body.blob,
                  size: o.body.size,
                  base64: false,
                  wireEncoding: headerValue(respH.headers, "content-encoding"),
                  truncated: false,
                  ...(o.body.partial === true ? { partial: true as const } : {}),
                },
        bodyMissing: o.body === null && o.skipped !== true ? (o.missing ?? { reason: "unsupported", detail: null }) : null,
        ...(o.decoded?.response === null || o.decoded?.response === undefined ? {} : { decoded: o.decoded.response }),
      };
    }
    const end = o.endMono;
    const ts = q.wallTs !== null && q.startMono !== null && end !== null ? Math.round((q.wallTs + (end - q.startMono)) * 1000) / 1000 : nowMs();
    const init = q.initiator;
    return {
      ts,
      mono: end,
      kind: "request",
      actor: q.actor,
      tab: this.bundleTab.get(q.tab.id) ?? null,
      // 0.6-A: a `tabcap fetch` request belongs to its own command window, whatever else is open;
      // any other request to the window open when it started (docs/04 §3), not when it is written.
      cmd: q.fetchCmd ?? q.cmd,
      ...(q.fetchId === null ? {} : { fetchId: q.fetchId }),
      ...(q.fetchId === null || q.fetchCredentials === null ? {} : { fetchCredentials: q.fetchCredentials }),
      nav: q.nav,
      cdp: { requestId: q.requestId, loaderId: q.loaderId, frameId: q.frameId, sessionId: q.sessionId },
      type: q.type,
      method: q.method,
      url: q.url,
      urlFragment: q.urlFragment,
      initiator: initiatorOf(init),
      request: {
        headers: reqH.headers,
        headersSource: reqH.source,
        postData: o.postData ?? null,
        ...(o.postDataMissing === undefined || o.postDataMissing === null ? {} : { postDataMissing: o.postDataMissing }),
        ...(o.decoded?.request === null || o.decoded?.request === undefined ? {} : { decoded: o.decoded.request }),
      },
      response,
      redirect: q.redirectFrom === null ? null : { from: q.redirectFrom },
      timing: { ...requestTiming(q.startMono, q.responseMono, end, r === null ? null : r["timing"]), cdp: r !== null && isRecord(r["timing"]) ? r["timing"] : null },
      outcome: o.outcome,
      error: o.error,
      // Incomplete requests whose body was still rescued by Fetch keep it; mark where it came from
      // (0.9-C: not the part of a stream that arrived, `body.partial`).
      ...(o.outcome === "incomplete" && o.body !== null && o.body.partial !== true && o.skipped !== true ? { bodySource: "fetch" } : {}),
      // docs/04 §5.2 rule 9: finished from the Fetch body, the page never read it (no loadingFinished).
      ...(o.unreadByPage === true ? (o.skipped === true ? { unreadByPage: true } : { bodySource: "fetch", unreadByPage: true }) : {}),
    };
  }

  private appendRequest(q: Pending, ev: RequestDraft, reason: string | null = null, after?: (id: string) => void): string {
    const stored = this.put((seq) => ({ ...ev, id: `r-${seq}` }));
    const id = `r-${stored.seq}`;
    // 0.9-C: the request's `sse` events follow it directly, before the index and its listeners (net wait) hear of it.
    after?.(id);
    const resp = isRecord(stored["response"]) ? stored["response"] : null;
    const body = resp !== null && isRecord(resp["body"]) ? resp["body"] : null;
    const missing = resp !== null && isRecord(resp["bodyMissing"]) ? str(resp["bodyMissing"], "reason") : null;
    const dv = resp !== null && isRecord(resp["decoded"]) ? resp["decoded"] : null;
    const dBlob = dv === null || dv["ok"] !== true ? null : str(dv, "blob");
    const skipped = body === null ? null : str(body, "skipped");
    this.index.push({
      id,
      tab: q.tab.id,
      type: q.type,
      method: q.method,
      url: q.url,
      status: resp === null ? null : num(resp, "status"),
      mime: resp === null ? null : str(resp, "mimeType"),
      size: body === null ? null : num(body, "size"),
      outcome: stored["outcome"] === "failed" ? "failed" : stored["outcome"] === "incomplete" ? "incomplete" : "finished",
      blob: body === null ? null : str(body, "blob"),
      bodyMissing: missing ?? (body === null ? reason : null),
      ...(skipped === null ? {} : { bodySkipped: skipped }),
      ...(body !== null && body["partial"] === true ? { partial: true as const } : {}),
      cmd: typeof stored["cmd"] === "string" ? stored["cmd"] : null,
      at: Date.now(),
      ...(stored["unreadByPage"] === true ? { unreadByPage: true } : {}),
      ...(q.fetchId === null ? {} : { fetchId: q.fetchId }),
      ...(dv === null || dBlob === null ? {} : { decoded: { by: str(dv, "by") ?? "", version: str(dv, "version") ?? "", mime: str(dv, "mime"), blob: dBlob, bytes: num(dv, "bytes") ?? 0 } }),
    });
    const entry = this.index[this.index.length - 1];
    if (entry !== undefined && q.fetchId !== null) this.noteFetchWritten(q.fetchId, { entry, event: stored });
    if (entry !== undefined) {
      for (const fn of [...this.indexListeners]) {
        try {
          fn(entry, stored);
        } catch (e) {
          log.warn("recorder: index listener failed", { error: String(e) });
        }
      }
    }
    return id;
  }

  /**
   * Close matching unfinished requests as `incomplete` (docs/04 §5.4), written
   * in the order they started. After a navigation, a Fetch-paused response of
   * the old document can still arrive a moment later (spike 2 "before-leave"),
   * so those are written after `graceMs` and pick up a rescued body if there
   * is one. The writes are chained, not parallel: each awaits blob storage (and
   * maybe Network.getRequestPostData), and in parallel a slower one landed
   * after a later request — measured 10-15 in the s15 e2e, where requests whose
   * body the page never read are closed at `net stop` and the last
   * /api/limited came out before /api/verified.
   */
  private flush(match: (p: Pending) => boolean, reason: BodyMissingReason, graceMs = 0): void {
    const batch = [...this.pending].filter(([, q]) => match(q));
    if (batch.length === 0) return;
    for (const [key] of batch) {
      this.pending.delete(key);
      this.disarmUnread(key);
    }
    const writeAll = async () => {
      if (graceMs > 0) await Bun.sleep(graceMs);
      for (const [key, q] of batch) {
        const viaFetch = this.fetched.get(key);
        this.fetched.delete(key);
        if (q.response === null && viaFetch !== undefined) q.response = viaFetch.response;
        // 0.9-C: a stream still open keeps what arrived (partial), read after the grace like a rescued body.
        const stream = this.streams.get(key);
        this.streams.delete(key);
        if (stream !== undefined) await stream.ready;
        const cut = stream === undefined ? null : cutShort(stream, { reason, detail: null });
        const body =
          cut !== null && (cut.body !== null || viaFetch === undefined)
            ? cut
            : { body: viaFetch?.bytes ?? null, missing: viaFetch === undefined ? { reason, detail: null } : null };
        // One failed write must not drop the rest of the batch.
        await this.write(q, {
          outcome: "incomplete",
          endMono: null,
          error: null,
          ...body,
        }).catch((e: unknown) => log.error("recorder: write failed", { request: q.url, error: String(e) }));
      }
    };
    this.track(writeAll(), batch.map(([, q]) => q));
  }

  /**
   * 0.9-C (docs/04 §47): read a streaming response as it arrives. The answer of
   * Network.streamResourceContent is what came before, every later
   * dataReceived carries the rest (stream.ts). A failure (Chrome without the
   * command, the request already over) is logged; the body is then read the
   * old way at loadingFinished. A body the --bodies mode skips is not asked for.
   */
  private streamStart(key: string, q: Pending): void {
    if (!keepsBody(this.bodies, q.type) || this.streams.has(key)) return;
    const stream = new StreamBody(this.writer.blobs.sizeCap);
    this.streams.set(key, stream);
    stream.ready = this.t.send("Network.streamResourceContent", { requestId: q.requestId }, q.sessionId, 10_000).then(
      (r) => stream.started(r),
      (e: unknown) => {
        stream.failed();
        log.warn("recorder: Network.streamResourceContent failed; the body is read when the response ends", { request: q.url, error: String(e) });
      },
    );
  }

  /** docs/04 §5.2 rule 9: check this request again `unreadAfterMs` after its response. */
  private armUnread(key: string, q: Pending): void {
    this.disarmUnread(key);
    const ms = this.opts.unreadAfterMs ?? UNREAD_AFTER_MS;
    this.unreadTimers.set(
      key,
      setTimeout(() => this.unread(key, q), ms),
    );
  }

  private disarmUnread(key: string): void {
    const timer = this.unreadTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.unreadTimers.delete(key);
  }

  /**
   * Still no loadingFinished / loadingFailed: if Fetch holds the full body, the
   * page has not read it — write it now as `finished` (end null, unreadByPage).
   * Without a Fetch body nothing happens; stop or a navigation closes it (§5.4).
   */
  private unread(key: string, q: Pending): void {
    this.unreadTimers.delete(key);
    if (this.stopping || this.writerClosed || this.pending.get(key) !== q) return;
    const viaFetch = this.fetched.get(key);
    if (viaFetch === undefined) return;
    this.pending.delete(key);
    this.fetched.delete(key);
    this.track(this.write(q, { outcome: "finished", endMono: null, body: viaFetch.bytes, missing: null, error: null, unreadByPage: true }), [q]);
  }

  private track(p: Promise<void>, writes: readonly Pending[] = []): void {
    for (const q of writes) this.writing.set(q.key, q);
    const tracked = p.catch((e: unknown) => log.error("recorder: write failed", { error: String(e) }));
    this.inflight.add(tracked);
    void tracked.finally(() => {
      this.inflight.delete(tracked);
      for (const q of writes) if (this.writing.get(q.key) === q) this.writing.delete(q.key);
    });
  }

  private onConsole(tabId: string, en: ConsoleEntry): void {
    const bt = this.bundleTab.get(tabId);
    if (bt === undefined || this.stopping || this.writerClosed) return;
    const scrub = this.opts.scrub ?? ((s: string) => s);
    this.put({
      ts: en.ts,
      mono: null,
      kind: "console",
      actor: this.actor(tabId),
      tab: bt,
      cmd: this.cmdRef(tabId),
      level: en.level,
      source: en.source,
      text: scrub(en.text),
      ...(en.truncated ? { truncated: true } : {}),
      args: en.args.map(scrub),
      url: en.url,
      line: en.line,
      col: en.col,
      stack: en.stack === null ? null : scrub(en.stack),
    });
    this.consoleCount++;
  }

  consoleCount = 0;

  /** Open AI command windows, oldest first (docs/04 §4.1 cmd, §14); `tab` is the daemon tab the command acts on. */
  private activeCmds: Array<{ id: string; started: number; tick: number; tab: string | null }> = [];

  /**
   * The `cmd` envelope field of an event on daemon tab `tabId` (docs/04 §3, §52.1):
   * the innermost open window that acts on that tab (its own tab, or a tab that
   * joined the session after it began), or null. Events of no tab take the
   * innermost window; an external navigation's events take none.
   */
  private cmdRef(tabId: string | null): string | null {
    if (tabId === null) return this.activeCmds[this.activeCmds.length - 1]?.id ?? null;
    if (this.opts.tabs.external(tabId)) return null;
    const tab = this.opts.tabs.tabs.get(tabId);
    const joinedAt = this.opts.tabs.joinedAt(tabId);
    for (let i = this.activeCmds.length - 1; i >= 0; i--) {
      const w = this.activeCmds[i];
      if (w === undefined) continue;
      // A tab the daemon no longer knows: the innermost window, as before §52.1.
      if (tab === undefined || windowCovers({ session: tab.session, tab: w.tab, started: w.tick }, tab, joinedAt)) return w.id;
    }
    return null;
  }

  /** The bundle's current nav epoch (`n-<seq>`) of a daemon tab, or null. */
  navId(tabId: string): string | null {
    return this.navOf.get(tabId) ?? null;
  }

  /**
   * 0.9-D (docs/04 §48): what a download beginning now on daemon tab `tabId`
   * belongs to — the open command window and the actor (as for a `request`,
   * decided when it starts), the tab's nav epoch. Null when the tab is not in
   * this recording or the recording is closing.
   */
  downloadStart(tabId: string): { cmd: string | null; actor: Actor; nav: string | null } | null {
    if (this.writerClosed || this.stopping || !this.bundleTab.has(tabId)) return null;
    return { cmd: this.cmdRef(tabId), actor: this.actor(tabId), nav: this.navOf.get(tabId) ?? null };
  }

  /**
   * Write a `download` event (§4.1, §48) when the download ended; `start` is
   * what `downloadStart` said when it began. Allowed during stop's before-stop
   * hooks (downloads still running are written then). Returns the entry, or
   * null when the bundle is closed.
   */
  download(tabId: string, fields: Omit<DownloadFields, "id">, start: { cmd: string | null; actor: Actor }): DownloadEntry | null {
    if (this.writerClosed) return null;
    const ev = this.put((seq) => ({ ts: nowMs(), mono: null, kind: "download", actor: start.actor, tab: this.bundleTab.get(tabId) ?? null, cmd: start.cmd, id: `d-${seq}`, ...fields }));
    const entry: DownloadEntry = {
      id: `d-${ev.seq}`,
      seq: ev.seq,
      tab: tabId,
      url: fields.url,
      ...(fields.urlTruncated === true ? { urlTruncated: true as const } : {}),
      suggestedFilename: fields.suggestedFilename,
      guid: fields.guid,
      state: fields.state,
      reason: fields.reason,
      bytes: fields.bytes,
      totalBytes: fields.totalBytes,
      file: fields.file,
      sha256: fields.sha256,
      startedTs: fields.startedTs,
      cmd: start.cmd,
      at: Date.now(),
    };
    this.downloads.push(entry);
    for (const fn of [...this.downloadListeners]) {
      try {
        fn(entry);
      } catch (e) {
        log.warn("recorder: download listener failed", { error: String(e) });
      }
    }
    return entry;
  }

  /** Called for every `download` event written (`download wait`). */
  onDownload(fn: (e: DownloadEntry) => void): () => void {
    this.downloadListeners.add(fn);
    return () => this.downloadListeners.delete(fn);
  }

  /** Record the store site / account / proxy (names only) of the session in the manifest (docs/04 §7, §8.1). */
  /** docs/04 §52.5: the session's purpose in the manifest (`session.purpose`). */
  setPurpose(purpose: string | null): void {
    if (this.writerClosed) return;
    this.writer.updateManifest((m) => {
      m.session.purpose = purpose;
    });
  }

  setSite(site: string | null, account: string | null, proxy: string | null = null): void {
    if (this.writerClosed) return;
    this.writer.updateManifest((m) => {
      m.session.site = site;
      m.session.account = account;
      m.session.proxy = proxy;
    });
  }

  /**
   * Append a daemon-side event (`guard`, `handoff`, `protection`, docs/04 §4.2;
   * `finding`, `note`, `action`, docs/04 §4.1) inside the current command
   * window; `fields` is typed by the kind (bundle/types.ts EventFields).
   * Returns its seq, or null when the bundle is closed.
   */
  event<K extends DaemonEventKind>(kind: K, fields: EventFields[K], o: { tab?: string | null; actor?: Actor; cmd?: null } = {}): number | null {
    if (this.writerClosed || this.stopping) return null;
    const ev = this.writer.append({
      ts: nowMs(),
      mono: null,
      kind,
      actor: o.actor ?? "system",
      tab: o.tab === undefined || o.tab === null ? null : (this.bundleTab.get(o.tab) ?? null),
      // 0.7.1-A: a human's input is no AI command's doing, whatever command window is open (cmd: null).
      cmd: o.cmd === null ? null : this.cmdRef(o.tab ?? null),
      ...fields,
    });
    return ev.seq;
  }

  /**
   * A `signal` event (docs/04 §4.1, trace mode). `tabId` is the daemon tab; the
   * envelope `mono` is the aggregate's first read. Returns the seq, or null
   * when the bundle is closed.
   */
  signal(tabId: string, fields: SignalFields, mono: number | null): number | null {
    if (this.writerClosed) return null;
    const ev = this.put({ ts: nowMs(), mono, kind: "signal", actor: this.actor(tabId), tab: this.bundleTab.get(tabId) ?? null, cmd: this.cmdRef(tabId), ...fields });
    this.signalCount++;
    return ev.seq;
  }

  signalCount = 0;

  /**
   * A `script` event (docs/04 §4.1 / §60.2, `tabcap scripts`). `tabId` is the
   * daemon tab; `fields.nav` was taken when the scriptParsed was handled.
   * Returns the seq, or null when the bundle is closed.
   */
  script(tabId: string, fields: ScriptFields): number | null {
    if (this.writerClosed) return null;
    const ev = this.put({ ts: nowMs(), mono: null, kind: "script", actor: this.actor(tabId), tab: this.bundleTab.get(tabId) ?? null, cmd: this.cmdRef(tabId), ...fields });
    this.scriptCount++;
    return ev.seq;
  }

  scriptCount = 0;

  /** Store bytes as a blob (`tabcap scripts` sources); null when the bundle is closed or the blob was refused. */
  async putBytes(bytes: Uint8Array): Promise<{ blob: string; size: number; existed: boolean } | null> {
    if (this.writerClosed) return null;
    const put = await this.writer.putBlob(bytes);
    return put.outcome === "stored" ? { blob: put.ref, size: put.size, existed: put.existed } : null;
  }

  /**
   * A `state` event {what:"env", source, origin, count, reason, fields}
   * (docs/04 §4.3; `fingerprint probe`, 0.4-G): the fields are inline, there
   * is no blob. `tabId` is the daemon tab the probe page ran in. Returns the
   * seq, or null when the bundle is closed.
   */
  envState(tabId: string, fields: EnvStateFields): number | null {
    if (this.writerClosed || this.stopping) return null;
    const ev = this.put({ ts: nowMs(), mono: null, kind: "state", actor: "system", tab: this.bundleTab.get(tabId) ?? null, cmd: this.cmdRef(tabId), ...fields });
    this.stateCount++;
    return ev.seq;
  }

  /** Store text as a blob (trace `signal.value` over 1 KB); null when the bundle is closed or the blob was refused. */
  async putText(text: string): Promise<{ blob: string; size: number } | null> {
    if (this.writerClosed) return null;
    const put = await this.writer.putBlob(text);
    return put.outcome === "stored" ? { blob: put.ref, size: put.size } : null;
  }

  /** Read a stored blob (0.6-L: the suspect test of a finished body); null when it is gone. */
  readBlob(ref: string): Uint8Array | null {
    return this.writer.blobs.tryRead(ref);
  }

  private sidecarSeq: number | null = null;

  /**
   * Append a decoded.jsonl sidecar line of the observe mode: 0.6-B's shape
   * `{seq, request, direction, decoded, at}`, `request: null` for an
   * unattributed row (docs/04 §33 D7). This recorder is the only writer of
   * the live bundle, so the seq continues the file's in memory. Returns the
   * line's seq, or null when the bundle is already closing.
   */
  async appendDecodedSidecar(request: string | null, decoded: Record<string, unknown>, at: number): Promise<number | null> {
    if (this.writerClosed || this.stopping) return null;
    if (this.sidecarSeq === null) this.sidecarSeq = readSidecar(this.dir)?.lastSeq ?? 0;
    const direction = typeof decoded["direction"] === "string" ? (decoded["direction"] as "request" | "response") : "response";
    const seq = this.sidecarSeq + 1;
    appendSidecar(this.dir, { seq, request, direction, decoded, at });
    this.sidecarSeq = seq;
    return seq;
  }

  private traceOpenSeq: number | null = null;

  /**
   * Open a trace window (docs/04 §7 `traceWindows`): a `note` event, its seq is
   * `fromSeq`; `mode.trace` takes these settings.
   */
  traceOpen(mode: TraceMode, text: string): void {
    if (this.writerClosed || this.stopping || this.traceOpenSeq !== null) return;
    const seq = this.event("note", { text, refs: [] });
    if (seq === null) return;
    this.traceOpenSeq = seq;
    this.writer.updateManifest((m) => {
      m.mode.trace = mode;
      m.traceWindows = [...(m.traceWindows ?? []), { fromSeq: seq, toSeq: null }];
    });
  }

  /** Close the open trace window with a `note` event (its seq is `toSeq`). */
  traceClose(text: string): void {
    if (this.writerClosed || this.traceOpenSeq === null) return;
    const from = this.traceOpenSeq;
    this.traceOpenSeq = null;
    const ev = this.put({ ts: nowMs(), mono: null, kind: "note", actor: "system", tab: null, cmd: this.cmdRef(null), text, refs: [] });
    this.writer.updateManifest((m) => {
      m.traceWindows = (m.traceWindows ?? []).map((w) => (w.fromSeq === from ? { ...w, toSeq: ev.seq } : w));
    });
  }

  get traceWindowOpen(): boolean {
    return this.traceOpenSeq !== null;
  }

  private beforeStopHooks = new Set<() => Promise<void>>();

  /** Run (and await) `fn` at the start of stop(), while events can still be written (trace mode flush). */
  beforeStop(fn: () => Promise<void>): () => void {
    this.beforeStopHooks.add(fn);
    return () => this.beforeStopHooks.delete(fn);
  }

  /** `cmd` start event; its id `c-<seq>` tags every event until the matching end. */
  cmdStart(c: { tab: string | null; argv: string[] | null; input: Record<string, unknown>; actor?: Actor }): string | null {
    if (this.writerClosed || this.stopping) return null;
    const ev = this.put((seq) => ({
      ts: nowMs(),
      mono: null,
      kind: "cmd",
      actor: c.actor ?? "ai",
      tab: c.tab === null ? null : (this.bundleTab.get(c.tab) ?? null),
      cmd: `c-${seq}`,
      id: `c-${seq}`,
      phase: "start",
      argv: c.argv,
      input: c.input,
    }));
    const id = `c-${ev.seq}`;
    this.activeCmds.push({ id, started: Date.now(), tick: this.opts.tabs.tick(), tab: c.tab });
    this.cmdStarts.set(id, Date.now());
    return id;
  }

  /** `cmd` end event for an open window (ignored when the window is unknown or already closed). */
  cmdEnd(
    id: string,
    c: { tab: string | null; ok: boolean; error: unknown; durationMs: number; outputSummary: unknown; argv?: string[] | null; input?: Record<string, unknown>; actor?: Actor },
  ): void {
    const i = this.activeCmds.findIndex((x) => x.id === id);
    if (i < 0 || this.writerClosed) return;
    this.activeCmds.splice(i, 1);
    this.put({
      ts: nowMs(),
      mono: null,
      kind: "cmd",
      actor: c.actor ?? "ai",
      tab: c.tab === null ? null : (this.bundleTab.get(c.tab) ?? null),
      cmd: id,
      phase: "end",
      ref: id,
      ok: c.ok,
      error: c.error,
      durationMs: c.durationMs,
      outputSummary: c.outputSummary,
      // fill / type: argv and input withheld from the start event (secret check happens in the tool)
      ...(c.input === undefined ? {} : { argv: c.argv ?? null, input: c.input }),
    });
  }

  /** Write buffered event lines now (net show reads events.jsonl while recording). */
  async flushEvents(): Promise<void> {
    if (!this.writerClosed) await this.writer.flush();
  }

  /** Stop: wait for in-flight bodies, close the rest as `stopped`, finish the bundle. */
  async stop(): Promise<{ dir: string; requests: number; counts: unknown }> {
    if (this.writerClosed) return { dir: this.dir, requests: this.index.length, counts: this.writer.snapshot().counts };
    // Trace mode writes what it has seen so far while the bundle is still open.
    for (const fn of [...this.beforeStopHooks]) {
      await fn().catch((e: unknown) => log.warn("recorder: before-stop hook failed", { error: String(e) }));
    }
    this.beforeStopHooks.clear();
    this.traceClose("trace window closed: the recording stopped");
    const deadline = Date.now() + 10_000;
    while (this.inflight.size > 0 && Date.now() < deadline) await Promise.race([...this.inflight, Bun.sleep(200)]);
    this.flush(() => true, "stopped");
    for (const c of this.ws.open()) {
      const tab = this.sessions.get(c.key.split("|")[0] ?? "");
      if (c.handshake === null && tab !== undefined) this.writeHandshake(c, c.key.split("|")[0] ?? "", tab, "incomplete", null, "stopped");
    }
    while (this.inflight.size > 0 && Date.now() < deadline) await Promise.race([...this.inflight, Bun.sleep(200)]);
    this.streams.clear();
    // docs/04 §4.1: the last cookie snapshot, while the tabs' sessions still answer.
    for (const tab of this.opts.tabs.sessionTabs(this.session)) await this.cookieState(tab, "session-stop");
    this.stopping = true;
    for (const off of this.offs) off();
    for (const [sid, host] of this.sessions) {
      await this.t.send("Fetch.disable", {}, sid, 5000).catch(() => undefined);
      // Emulated throttling on the tab needs Network kept on (tools/device.ts).
      if (sid === host.sessionId && host.emulation.networkConditions !== undefined) continue;
      await this.t.send("Network.disable", {}, sid, 5000).catch(() => undefined);
    }
    // The command that stops the recording (net stop, session stop …) ends inside it.
    for (const c of [...this.activeCmds]) {
      this.cmdEnd(c.id, { tab: null, ok: true, error: null, durationMs: Date.now() - c.started, outputSummary: { recordingStopped: true } });
    }
    this.put({ ts: nowMs(), mono: null, kind: "session", actor: "system", tab: null, cmd: null, phase: "stop", name: this.session, mode: { capture: "mixed", trace: this.writer.snapshot().mode.trace, raw: true } });
    this.writerClosed = true;
    const m = await this.writer.close();
    await new Promise<void>((r) => this.raw.end(() => r()));
    try {
      this.opts.onFinished?.(this.dir);
    } catch (e) {
      log.warn("recorder: onFinished failed", { error: String(e) });
    }
    return { dir: this.dir, requests: this.index.length, counts: m.counts };
  }
}

/**
 * docs/04 §5.1 initiator. Script initiators usually carry only a stack; its top
 * frame (or the first async parent's) gives url / line / col. CDP numbers as is (0-based).
 */
export function initiatorOf(init: Record<string, unknown> | null): InitiatorFields | null {
  if (init === null) return null;
  let url = str(init, "url");
  let line = num(init, "lineNumber");
  let col = num(init, "columnNumber");
  if (url === null || url === "") {
    let st: unknown = init["stack"];
    for (let depth = 0; isRecord(st) && depth < 8; depth++, st = st["parent"]) {
      const top = Array.isArray(st["callFrames"]) ? st["callFrames"].find(isRecord) : undefined;
      if (top !== undefined && (str(top, "url") ?? "") !== "") {
        url = str(top, "url");
        line = num(top, "lineNumber");
        col = num(top, "columnNumber");
        break;
      }
    }
  }
  return { type: str(init, "type") ?? "other", url: url === "" ? null : url, line, col, stack: null };
}

/** The request a `tabcap fetch` answers with: not a redirect hop, not a CORS preflight. */
function isFinalFetch(r: FetchRecord): boolean {
  const init = r.event["initiator"];
  return r.entry.bodyMissing !== "redirect" && !(isRecord(init) && init["type"] === "preflight");
}

function msOf(seconds: number | null): number | null {
  return seconds === null ? null : monotonicToMono(seconds);
}

/** 0.9-C: one parsed SSE message ready to write, its data inline or in a blob. */
type SseOut = { m: SseMessage; data: InlineOrBlob; size: number };

/** The first value of a header in Fetch.requestPaused `responseHeaders` ([{name, value}], untrusted), by lowercase name. */
function pausedHeader(list: unknown, name: string): string | null {
  if (!Array.isArray(list)) return null;
  for (const h of list) {
    if (!isRecord(h)) continue;
    const n = str(h, "name");
    const v = str(h, "value");
    if (n !== null && v !== null && n.toLowerCase() === name) return v;
  }
  return null;
}

/** 0.9-D: a `Content-Disposition` header value (untrusted) that makes the response a download: its type is `attachment`. */
export function isAttachment(value: string | null): boolean {
  if (value === null) return false;
  return (value.split(";")[0] ?? "").trim().toLowerCase() === "attachment";
}

/** 0.9-C: a stream past the blob cap (docs/04 §5.2 rule 4): nothing kept. */
function tooLarge(stream: StreamBody): { reason: BodyMissingReason; detail: string } {
  return { reason: "too-large", detail: `${stream.received} bytes > ${stream.cap}` };
}

/**
 * 0.9-C (docs/04 §47): the body of a stream that did not end normally: the
 * bytes that arrived, `partial`, with their arrival spans; nothing arrived (or
 * it was never read as it arrived) → `missing`, the old rule; past the cap →
 * too-large.
 */
function cutShort(
  stream: StreamBody,
  missing: { reason: BodyMissingReason; detail: string | null },
): { body: Uint8Array | null; missing: { reason: BodyMissingReason; detail: string | null } | null; partial?: true; spans?: ByteSpan[] } {
  if (stream.tooLarge) return { body: null, missing: tooLarge(stream) };
  const bytes = stream.bytes();
  if (bytes === null || bytes.length === 0) return { body: null, missing };
  return { body: bytes, missing: null, partial: true, spans: stream.spans() };
}
