// Which `Debugger.scriptParsed` scripts are tabcap's own (docs/04 §60.2,
// 1.3-C). Every `Runtime.evaluate` / `Runtime.callFunctionOn` /
// `Runtime.compileScript` / `Debugger.evaluateOnCallFrame` tabcap sends
// compiles one script; with the Debugger domain on, its `scriptParsed`
// arrives on the same session before the command's answer (measured CfT 157,
// 1.3-C spike: `url` "" and no `stackTrace` for Runtime.* — a page `eval` /
// `new Function` carries the calling frame in `stackTrace`, a page script
// element its document URL; a page `setTimeout("code")` looks like tabcap's).
// So each such command leaves one claim per session; the first script with an
// empty URL and no stack (any frame for `evaluateOnCallFrame`) takes the
// oldest open claim and is tabcap's. An answer whose script was never claimed
// (Debugger off, compile error) withdraws its claim. A page string timer that
// fires in the instant between a command's send and its own parse can take
// that claim (then the command's script is filed as the page's): accepted.
// Isolated-world scripts are filtered by their context aux data elsewhere;
// they still take their command's claim here.

import { isRecord, str } from "../../shared/json.ts";

/** CDP commands that compile a script in the target. */
export const SCRIPT_MAKING = new Set(["Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.compileScript", "Debugger.evaluateOnCallFrame"]);

type Claim = { method: string; taken: boolean };

/** Bounded set of the script ids claimed per session. */
const OWN_MAX = 4096;

export class OwnScripts {
  private open = new Map<string, Claim[]>();
  private own = new Map<string, Set<string>>();

  /** A script-making command goes out on `sessionId`; call the returned function when it settles. */
  begin(sessionId: string, method: string): () => void {
    const c: Claim = { method, taken: false };
    const list = this.open.get(sessionId) ?? [];
    list.push(c);
    this.open.set(sessionId, list);
    return () => {
      const l = this.open.get(sessionId);
      if (l === undefined) return;
      const i = l.indexOf(c);
      if (i >= 0) l.splice(i, 1);
      if (l.length === 0) this.open.delete(sessionId);
    };
  }

  /** Every CDP event: a `Debugger.scriptParsed` that takes a claim is remembered as tabcap's. */
  onEvent(method: string, params: Record<string, unknown>, sessionId: string | null): void {
    if (sessionId === null) return;
    if (method === "Runtime.executionContextsCleared") {
      this.own.delete(sessionId);
      return;
    }
    if (method !== "Debugger.scriptParsed") return;
    const id = str(params, "scriptId");
    const url = params["url"];
    if (id === null || (url !== "" && url !== undefined)) return;
    const list = this.open.get(sessionId);
    if (list === undefined) return;
    const stacked = isRecord(params["stackTrace"]);
    const c = list.find((x) => !x.taken && (!stacked || x.method === "Debugger.evaluateOnCallFrame"));
    if (c === undefined) return;
    c.taken = true;
    let set = this.own.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.own.set(sessionId, set);
    }
    set.add(id);
    if (set.size > OWN_MAX) {
      const first = set.values().next().value;
      if (first !== undefined) set.delete(first);
    }
  }

  isOwn(sessionId: string, scriptId: string): boolean {
    return this.own.get(sessionId)?.has(scriptId) === true;
  }

  /** A session went away. */
  forget(sessionId: string): void {
    this.open.delete(sessionId);
    this.own.delete(sessionId);
  }
}
