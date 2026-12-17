// `tabcap scripts` (docs/04 §60, 1.3-C): every script a session's tabs parse —
// pages, cross-origin frames, dedicated workers; `eval` / `new Function` /
// inline / `//# sourceURL=` code included — recorded as `script` events with
// the source in the bundle's blob store. Record-only: nothing in the page is
// changed, nothing in the source is read for meaning (page content is data).
//
// Mechanism (measured CfT 157, 1.3-C spike, docs/04 §60 偏离):
// - per CDP session the Debugger domain is taken through the DebuggerHub
//   (browser/debugger.ts), shared with trace mode; `scriptParsed` arrives for
//   every script compiled from then on, and a fresh `Debugger.enable` first
//   replays the scripts still alive (before its answer);
// - `Debugger.getScriptSource` is asked right at `scriptParsed` (at most
//   SOURCE_INFLIGHT at once, the rest queued in parse order); the source of a
//   `new Function` whose function is already collected is still served while
//   the domain stays on (spike B); a script that is gone answers "No script
//   for id": its row is written without a source (`sourceMissing: "gone"`);
// - `nav` (the tab's epoch), `frame`, `context` are taken when the
//   `scriptParsed` is handled, not when the source returns: the old document's
//   scripts are parsed before the new document's `Page.frameNavigated` moves
//   the epoch (both are handled in CDP event order);
// - pauses: scripts never handles them; with trace off every pause is skipped
//   (`Debugger.setSkipAllPauses`), with trace on the tracer resumes them;
// - not recorded: isolated worlds (tabcap's own), the scripts tabcap's own
//   evaluations compiled (transport/ownscripts.ts), anything while the session
//   waits for the human (counted), past SCRIPTS_MAX (counted as dropped).
// Workers wait for the debugger at attach (transport/direct/attach.ts): the
// attach hook takes the domain before their first script runs.

import { log } from "../../shared/log.ts";
import { parseScriptParsed, SCRIPTS_MAX, sourceBytes, type ParsedScript } from "../../bundle/scripts.ts";
import type { ScriptFields } from "../../bundle/types.ts";
import type { Recorder } from "../capture/recorder.ts";
import type { DebuggerHub } from "../browser/debugger.ts";
import type { Tab, Tabs } from "../browser/targets.ts";
import type { AttachedTarget, CdpEvent, Transport } from "../transport/types.ts";

export const SCRIPTS_NOTICE =
  "scripts mode turns the debugger on in the session's tabs, frames and workers: every script the page parses (eval and new Function included) is stored with its source; page `debugger;` statements do not stop (Debugger.setSkipAllPauses, or trace mode resumes them), but the page can still notice the debugger by timing";
export const SNAPSHOT_NOTE =
  "snapshot: only the scripts still alive in the page now; code it ran and dropped (an eval or new Function nothing refers to any more) is gone — run `tabcap scripts start` before `navigate` to keep everything";
export const SCRIPTS_PAUSED_NOTE = "scripts mode is paused while the session waits for the human: scripts parsed meanwhile are counted, not stored";

/** getScriptSource calls in flight at once per session watch. */
const SOURCE_INFLIGHT = 8;
/** Answer budget for one source: a 16 MiB script over the pipe. */
const SOURCE_MS = 15_000;

type Sess = { sid: string; tab: Tab; type: "page" | "iframe" | "worker"; targetId: string };

/** One script waiting for its source. */
type Job = { st: Sess; p: ParsedScript; rec: Recorder; fields: Omit<ScriptFields, "length" | "sha256" | "blob" | "truncated"> };

export type ScriptsCounts = {
  recorded: number;
  /** Past SCRIPTS_MAX. */
  dropped: number;
  /** Rows written without a source: the script was gone ("No script for id"). */
  gone: number;
  /** Not recorded: tabcap's own evaluations and isolated worlds. */
  tabcap: number;
  /** Not recorded: parsed while the session waited for the human. */
  paused: number;
  /** Not recorded: no recording open at the time. */
  unrecorded: number;
  /** Malformed scriptParsed payloads skipped. */
  malformed: number;
};

export type ScriptsOptions = {
  session: string;
  t: Transport;
  tabs: Tabs;
  hub: DebuggerHub;
  recorder: () => Recorder | undefined;
  paused: boolean;
  /** tabcap's own evaluation scripts (transport/ownscripts.ts). */
  isOwn: (sessionId: string, scriptId: string) => boolean;
};

/** The `frame` of a script row: "root" for the tab's main frame, the frame id otherwise, null in workers (as `signal`). */
export function frameOf(st: { type: Sess["type"]; targetId: string; tab: { targetId: string } }, frameId: string | null): string | null {
  if (st.type === "worker") return null;
  const f = frameId ?? (st.type === "iframe" ? st.targetId : null);
  return f === null || f === st.tab.targetId ? "root" : f;
}

export class ScriptsWatch {
  readonly session: string;
  readonly startedAt = Date.now();
  paused: boolean;
  private readonly o: ScriptsOptions;
  private sessions = new Map<string, Sess>();
  private seen = new Set<string>();
  private queue: Job[] = [];
  private inflight = 0;
  private idle: Array<() => void> = [];
  /** Recorded + queued: the SCRIPTS_MAX count. */
  private taken = 0;
  private offs: Array<() => void> = [];
  private recHooks = new Map<Recorder, () => void>();
  private stopped = false;
  readonly counts: ScriptsCounts = { recorded: 0, dropped: 0, gone: 0, tabcap: 0, paused: 0, unrecorded: 0, malformed: 0 };

  private constructor(o: ScriptsOptions) {
    this.o = o;
    this.session = o.session;
    this.paused = o.paused;
  }

  static async start(o: ScriptsOptions): Promise<ScriptsWatch> {
    const w = new ScriptsWatch(o);
    w.offs.push(
      o.t.onEvent((e) => w.onEvent(e)),
      o.t.onAttach((x) => w.onAttach(x)),
      o.t.onDetach((x) => {
        w.sessions.delete(x.sessionId);
      }),
      o.tabs.onTabAdded((tab) => (tab.session === o.session ? w.enable(tab.sessionId, tab, tab.targetId, "page") : Promise.resolve())),
    );
    for (const tab of o.tabs.sessionTabs(o.session)) {
      await w.enable(tab.sessionId, tab, tab.targetId, "page");
      for (const child of o.t.targets()) {
        if (child.type !== "iframe" && child.type !== "worker") continue;
        if (child.parentSessionId === null || o.tabs.hostOf(child.parentSessionId)?.id !== tab.id) continue;
        await w.enable(child.sessionId, tab, child.targetId, child.type);
      }
    }
    const rec = o.recorder();
    rec?.event("note", { text: `scripts window opened: ${SCRIPTS_NOTICE}`, refs: [] });
    return w;
  }

  /** CDP sessions watched now. */
  targets(): Array<{ type: Sess["type"]; tab: string }> {
    return [...this.sessions.values()].map((s) => ({ type: s.type, tab: s.tab.id }));
  }

  get stoppedNow(): boolean {
    return this.stopped;
  }

  /** Sources still being fetched or queued. */
  get pending(): number {
    return this.queue.length + this.inflight;
  }

  private async enable(sid: string, tab: Tab, targetId: string, type: Sess["type"]): Promise<void> {
    if (this.stopped || this.sessions.has(sid)) return;
    const st: Sess = { sid, tab, type, targetId };
    this.sessions.set(sid, st);
    try {
      const got = await this.o.hub.acquire(sid, "scripts", { handlesPauses: false, skip: true });
      // Already on (trace mode): the scripts alive, as a fresh enable would have replayed them.
      for (const params of got.known) this.handle(st, params);
    } catch (e) {
      this.sessions.delete(sid);
      log.warn("scripts: enabling a target failed", { type, error: String(e) });
    }
  }

  private async onAttach(x: AttachedTarget): Promise<void> {
    if (this.stopped || x.parentSessionId === null || (x.type !== "iframe" && x.type !== "worker")) return;
    const host = this.o.tabs.hostOf(x.parentSessionId);
    if (host === undefined || host.session !== this.session) return;
    await this.enable(x.sessionId, host, x.targetId, x.type);
  }

  private onEvent(e: CdpEvent): void {
    if (this.stopped || e.sessionId === null || e.method !== "Debugger.scriptParsed") return;
    const st = this.sessions.get(e.sessionId);
    if (st !== undefined) this.handle(st, e.params);
  }

  /** One scriptParsed (live or replayed): decide, stamp nav / frame now, queue the source. */
  private handle(st: Sess, params: Record<string, unknown>): void {
    const p = parseScriptParsed(params, st.type === "worker");
    if (p === null) {
      this.counts.malformed++;
      return;
    }
    const key = `${st.sid}\u0000${p.scriptId}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (p.context === "isolated" || this.o.isOwn(st.sid, p.scriptId)) {
      this.counts.tabcap++;
      return;
    }
    if (this.paused) {
      this.counts.paused++;
      return;
    }
    const rec = this.o.recorder();
    if (rec === undefined || !rec.recording) {
      this.counts.unrecorded++;
      return;
    }
    if (this.taken >= SCRIPTS_MAX) {
      this.counts.dropped++;
      return;
    }
    this.taken++;
    this.hookRecorder(rec);
    const fields = { frame: frameOf(st, p.frameId), nav: rec.navId(st.tab.id), context: p.context, scriptId: p.scriptId, url: p.url, dynamic: p.dynamic, parsedBy: p.parsedBy, language: p.language };
    if (p.language === "wasm") {
      // One row, no bytecode (§60.2).
      if (rec.script(st.tab.id, { ...fields, length: null, sha256: null, blob: null, truncated: false }) !== null) this.counts.recorded++;
      else this.counts.unrecorded++;
      return;
    }
    this.queue.push({ st, p, rec, fields });
    this.pump();
  }

  /** A recording this watch writes into waits for the sources in flight before it closes. */
  private hookRecorder(rec: Recorder): void {
    if (this.recHooks.has(rec)) return;
    this.recHooks.set(
      rec,
      rec.beforeStop(() => this.drain()),
    );
  }

  private pump(): void {
    while (this.inflight < SOURCE_INFLIGHT && this.queue.length > 0) {
      const job = this.queue.shift();
      if (job === undefined) break;
      this.inflight++;
      void this.fetchOne(job).finally(() => {
        this.inflight--;
        this.pump();
        if (this.inflight === 0 && this.queue.length === 0) for (const f of this.idle.splice(0)) f();
      });
    }
  }

  private async fetchOne(job: Job): Promise<void> {
    let source: string | null = null;
    try {
      const r = await this.o.t.send("Debugger.getScriptSource", { scriptId: job.p.scriptId }, job.st.sid, SOURCE_MS);
      source = typeof r["scriptSource"] === "string" ? r["scriptSource"] : null;
    } catch (e) {
      // "No script for id": collected, or its target went away.
      log.debug("scripts: getScriptSource failed", { error: String(e) });
    }
    try {
      if (source === null) {
        this.counts.gone++;
        if (job.rec.script(job.st.tab.id, { ...job.fields, length: null, sha256: null, blob: null, truncated: false, sourceMissing: "gone" }) !== null) this.counts.recorded++;
        else this.counts.unrecorded++;
        return;
      }
      const b = sourceBytes(source);
      const put = await job.rec.putBytes(b.bytes);
      if (put === null) {
        this.counts.unrecorded++;
        return;
      }
      const sha = put.blob.slice("sha256:".length);
      if (job.rec.script(job.st.tab.id, { ...job.fields, length: b.length, sha256: sha, blob: put.blob, truncated: b.truncated }) !== null) this.counts.recorded++;
      else this.counts.unrecorded++;
    } catch (e) {
      this.counts.unrecorded++;
      log.warn("scripts: storing a source failed", { error: String(e) });
    }
  }

  /** Resolves once every queued source is stored (or given up). */
  drain(): Promise<void> {
    if (this.inflight === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idle.push(r));
  }

  /** Handoff: scripts parsed while the session waits for the human are counted, not stored (§60.3). */
  setPaused(on: boolean): void {
    if (this.stopped || this.paused === on) return;
    this.paused = on;
    this.o.recorder()?.event("note", { text: on ? `scripts paused: ${SCRIPTS_PAUSED_NOTE}` : "scripts resumed: the handoff ended", refs: [] });
  }

  async stop(reason: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const off of this.offs) off();
    this.offs = [];
    await Promise.all([...this.sessions.keys()].map((sid) => this.o.hub.release(sid, "scripts").catch(() => undefined)));
    this.sessions.clear();
    await this.drain();
    for (const off of this.recHooks.values()) off();
    this.recHooks.clear();
    this.o.recorder()?.event("note", { text: `scripts window closed: ${reason}`, refs: [] });
  }

  status(): Record<string, unknown> {
    return {
      session: this.session,
      scripts: this.paused ? "paused" : "on",
      notice: SCRIPTS_NOTICE,
      ...(this.paused ? { scriptsNote: SCRIPTS_PAUSED_NOTE } : {}),
      since: this.startedAt,
      instrumentation: ["debugger"],
      targets: this.targets(),
      ...this.counts,
      pending: this.pending,
      limit: SCRIPTS_MAX,
      recording: this.o.recorder()?.dir ?? null,
    };
  }
}

/** One script of a one-shot snapshot (`scripts save` without `scripts start`). */
export type SnapshotScript = { tab: string; frame: string | null; nav: string | null; p: ParsedScript; source: Uint8Array | null; length: number | null; truncated: boolean };

/**
 * `scripts save` without `scripts start` (§60.1): take the domain on every CDP
 * session of the tabs for a moment — V8 replays the scripts alive (spike H) —
 * read their sources, give the domain back. Scripts already collected are not
 * there (SNAPSHOT_NOTE).
 */
export async function snapshotScripts(o: { t: Transport; tabs: Tabs; hub: DebuggerHub; only: Tab[]; isOwn: (sid: string, id: string) => boolean; navOf: (tab: Tab) => string | null }): Promise<{ scripts: SnapshotScript[]; counts: { tabcap: number; gone: number; malformed: number } }> {
  const sessions: Sess[] = [];
  for (const tab of o.only) {
    sessions.push({ sid: tab.sessionId, tab, type: "page", targetId: tab.targetId });
    for (const child of o.t.targets()) {
      if (child.type !== "iframe" && child.type !== "worker") continue;
      if (child.parentSessionId === null || o.tabs.hostOf(child.parentSessionId)?.id !== tab.id) continue;
      sessions.push({ sid: child.sessionId, tab, type: child.type, targetId: child.targetId });
    }
  }
  const counts = { tabcap: 0, gone: 0, malformed: 0 };
  const out: SnapshotScript[] = [];
  for (const st of sessions) {
    let got: { fresh: boolean; known: Record<string, unknown>[] };
    try {
      got = await o.hub.acquire(st.sid, "scripts", { handlesPauses: false, skip: true });
    } catch (e) {
      log.debug("scripts: snapshot enable failed", { type: st.type, error: String(e) });
      continue;
    }
    try {
      const payloads = got.fresh ? o.hub.liveScripts(st.sid) : got.known;
      for (const params of payloads) {
        const p = parseScriptParsed(params, st.type === "worker");
        if (p === null) {
          counts.malformed++;
          continue;
        }
        if (p.context === "isolated" || o.isOwn(st.sid, p.scriptId)) {
          counts.tabcap++;
          continue;
        }
        const base = { tab: st.tab.id, frame: frameOf(st, p.frameId), nav: o.navOf(st.tab), p };
        if (p.language === "wasm") {
          out.push({ ...base, source: null, length: null, truncated: false });
          continue;
        }
        let src: string | null = null;
        try {
          const r = await o.t.send("Debugger.getScriptSource", { scriptId: p.scriptId }, st.sid, SOURCE_MS);
          src = typeof r["scriptSource"] === "string" ? r["scriptSource"] : null;
        } catch {
          src = null;
        }
        if (src === null) {
          counts.gone++;
          out.push({ ...base, source: null, length: null, truncated: false });
          continue;
        }
        const b = sourceBytes(src);
        out.push({ ...base, source: b.bytes, length: b.length, truncated: b.truncated });
      }
    } finally {
      await o.hub.release(st.sid, "scripts").catch(() => undefined);
    }
  }
  return { scripts: out, counts };
}
