// One owner of the CDP `Debugger` domain per CDP session (docs/04 §60.3,
// 1.3-C): trace mode (0.4-F / 0.6-L) and `tabcap scripts` can be on together
// and neither turns the other's debugger off or changes how the other handles
// pauses. A reference count per session: the first owner sends
// `Debugger.enable`, the last `Debugger.disable`.
//
// Pauses (measured CfT 157, 1.3-C spike, docs/04 §60 偏离):
// - `Debugger.setSkipAllPauses` sent while the domain is off survives the next
//   `Debugger.enable` (spike G, K); `Debugger.disable` resets it (spike F);
// - setting skip while the page is paused does not resume it (spike L);
//   `Debugger.disable` does (spike M).
// So: an owner that handles pauses (trace) says so; skip is on unless some
// handler wants pauses (trace not paused for a handoff). Skip goes out BEFORE
// `Debugger.enable` (no window in which a page `debugger;` statement could
// pause with nobody to resume it). When the last pause handler leaves and
// another owner keeps the domain, skip goes on and the page is resumed. A
// `Debugger.paused` on a session with no handler is resumed at once (a safety
// net; with skip on none should arrive).
//
// The hub also remembers the `scriptParsed` payloads of the scripts still
// alive per session (pruned when their execution context goes): an owner that
// joins a domain already enabled gets them, as a fresh `Debugger.enable`
// would have replayed them (V8 replays live scripts before its answer, spike H).

import { log } from "../../shared/log.ts";
import { num, str } from "../../shared/json.ts";
import type { CdpEvent, Transport } from "../transport/types.ts";

export type DebuggerOwner = "trace" | "scripts";

/** What an owner wants of pauses: `handlesPauses` (it resumes them itself), `skip` (it wants them skipped now). */
export type DebuggerClaim = { handlesPauses: boolean; skip: boolean };

type SessionState = {
  owners: Map<DebuggerOwner, DebuggerClaim>;
  /** Skip as last sent (false after a fresh enable without one). */
  skip: boolean;
  /** scriptId -> scriptParsed params, scripts whose context is alive. */
  live: Map<string, Record<string, unknown>>;
};

const CMD_MS = 5000;
/** Live scripts remembered per session (oldest dropped first). */
const LIVE_MAX = 20_000;

export class DebuggerHub {
  private states = new Map<string, SessionState>();
  private chains = new Map<string, Promise<unknown>>();
  private offs: Array<() => void> = [];

  constructor(private readonly t: Transport) {
    this.offs.push(
      t.onEvent((e) => this.onEvent(e)),
      t.onDetach((x) => {
        this.states.delete(x.sessionId);
        this.chains.delete(x.sessionId);
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.states.clear();
  }

  /** The owners of the domain on a CDP session (empty: off). */
  owners(sessionId: string): DebuggerOwner[] {
    return [...(this.states.get(sessionId)?.owners.keys() ?? [])];
  }

  /** CDP sessions where `owner` holds the domain. */
  sessionsOf(owner: DebuggerOwner): string[] {
    return [...this.states].filter(([, s]) => s.owners.has(owner)).map(([sid]) => sid);
  }

  /** The scriptParsed payloads of the scripts still alive on a session (in parse order). */
  liveScripts(sessionId: string): Record<string, unknown>[] {
    return [...(this.states.get(sessionId)?.live.values() ?? [])];
  }

  /**
   * Take the domain on a session for `owner`. `fresh`: this call enabled it
   * (the scripts alive came as real `scriptParsed` events before it returned);
   * else the domain was already on and `known` are the scripts alive, for the
   * new owner to take as replayed.
   */
  acquire(sessionId: string, owner: DebuggerOwner, claim: DebuggerClaim): Promise<{ fresh: boolean; known: Record<string, unknown>[] }> {
    return this.serial(sessionId, async () => {
      const have = this.states.get(sessionId);
      if (have !== undefined && have.owners.size > 0) {
        have.owners.set(owner, claim);
        await this.applySkip(sessionId, have);
        return { fresh: false, known: [...have.live.values()] };
      }
      const st: SessionState = { owners: new Map([[owner, claim]]), skip: false, live: new Map() };
      this.states.set(sessionId, st);
      try {
        // Before enable (spike G, K): a page `debugger;` never finds the domain on without its skip.
        const skip = wantSkip(st);
        if (skip) {
          await this.t.send("Debugger.setSkipAllPauses", { skip: true }, sessionId, CMD_MS);
          st.skip = true;
        }
        await this.t.send("Debugger.enable", {}, sessionId, CMD_MS);
      } catch (e) {
        this.states.delete(sessionId);
        throw e;
      }
      return { fresh: true, known: [] };
    });
  }

  /** Give up `owner`'s hold; the last owner turns the domain off. */
  release(sessionId: string, owner: DebuggerOwner): Promise<void> {
    return this.serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (st === undefined || !st.owners.delete(owner)) return;
      if (st.owners.size === 0) {
        this.states.delete(sessionId);
        // Disable resumes a paused page (spike M) and resets skip (spike F).
        await this.t.send("Debugger.disable", {}, sessionId, CMD_MS).catch(() => undefined);
        return;
      }
      await this.applySkip(sessionId, st);
      // The pause handler left while another owner keeps the domain: a pause it
      // no longer resumes must not hold the page (skip does not resume, spike L).
      if (!hasHandler(st)) await this.t.send("Debugger.resume", {}, sessionId, CMD_MS).catch(() => undefined);
    });
  }

  /** An owner's wish to skip pauses changed (trace: the session waits for the human, and back). */
  setSkip(sessionId: string, owner: DebuggerOwner, skip: boolean): Promise<void> {
    return this.serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      const c = st?.owners.get(owner);
      if (st === undefined || c === undefined) return;
      c.skip = skip;
      await this.applySkip(sessionId, st);
    });
  }

  private async applySkip(sessionId: string, st: SessionState): Promise<void> {
    const skip = wantSkip(st);
    if (skip === st.skip) return;
    st.skip = skip;
    await this.t.send("Debugger.setSkipAllPauses", { skip }, sessionId, CMD_MS).catch((e: unknown) => log.debug("debugger: setSkipAllPauses failed", { skip, error: String(e) }));
  }

  /** One operation at a time per session, in call order. */
  private serial<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const job = prev.then(fn, fn);
    this.chains.set(
      sessionId,
      job.catch(() => undefined),
    );
    return job;
  }

  private onEvent(e: CdpEvent): void {
    if (e.sessionId === null) return;
    const st = this.states.get(e.sessionId);
    if (st === undefined) return;
    const p = e.params;
    switch (e.method) {
      case "Debugger.scriptParsed": {
        const id = str(p, "scriptId");
        if (id === null) return;
        st.live.set(id, p);
        if (st.live.size > LIVE_MAX) {
          const first = st.live.keys().next().value;
          if (first !== undefined) st.live.delete(first);
        }
        return;
      }
      case "Debugger.paused":
        if (!hasHandler(st)) void this.t.send("Debugger.resume", {}, e.sessionId, CMD_MS).catch(() => undefined);
        return;
      case "Runtime.executionContextDestroyed": {
        const ctx = num(p, "executionContextId");
        if (ctx === null) return;
        for (const [id, s] of st.live) if (s["executionContextId"] === ctx) st.live.delete(id);
        return;
      }
      case "Runtime.executionContextsCleared":
        st.live.clear();
        return;
    }
  }
}

function hasHandler(st: SessionState): boolean {
  for (const c of st.owners.values()) if (c.handlesPauses) return true;
  return false;
}

/** Skip unless a pause handler wants pauses now; with no handler, always skip. */
function wantSkip(st: SessionState): boolean {
  const handlers = [...st.owners.values()].filter((c) => c.handlesPauses);
  if (handlers.length === 0) return true;
  return handlers.every((c) => c.skip);
}
