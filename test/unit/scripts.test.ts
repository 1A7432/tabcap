// 1.3-C `tabcap scripts` (docs/04 §60): the pure parts and the Debugger
// domain's shared ownership. Oracles: the §60.1 file-name rule (literal
// names below follow it by hand), the scriptParsed payload shapes measured on
// CfT 157 in the 1.3-C spike (docs/04 §60 偏离: eval / new Function carry the
// calling frame in stackTrace; sourceURL sets hasSourceURL; isolated worlds
// have aux type "isolated"; WebAssembly has scriptLanguage "WebAssembly"),
// and the pause facts of that spike (skip set before enable survives it;
// skip does not resume a paused page; disable does) as the CDP sequence the
// hub must send.
// Reproduce: TABCAP_HOME="$(mktemp -d)" bun test test/unit/scripts.test.ts

import { describe, expect, test } from "bun:test";
import { filterRows, parseScriptParsed, planFiles, scriptFileName, scriptName, scriptRowOf, sourceBytes, SCRIPT_SOURCE_MAX, SCRIPTS_MAX } from "../../src/bundle/scripts.ts";
import type { RawEvent } from "../../src/bundle/types.ts";
import { DebuggerHub } from "../../src/daemon/browser/debugger.ts";
import { frameOf } from "../../src/daemon/trace/scripts.ts";
import { OwnScripts } from "../../src/daemon/transport/ownscripts.ts";
import type { AttachedTarget, CdpEvent, CdpParams, Transport } from "../../src/daemon/transport/types.ts";

const AUX = { isDefault: true, type: "default", frameId: "F1" };

describe("scriptParsed payloads (untrusted)", () => {
  test("eval: no URL, dynamic, parsedBy is the calling frame", () => {
    const p = parseScriptParsed({ scriptId: "5", url: "", hasSourceURL: false, executionContextId: 2, executionContextAuxData: AUX, stackTrace: { callFrames: [{ functionName: "", scriptId: "3", url: "http://h/s86/outer.js", lineNumber: 1, columnNumber: 1 }] }, scriptLanguage: "JavaScript" }, false);
    expect(p).toEqual({ scriptId: "5", url: "", dynamic: true, parsedBy: { url: "http://h/s86/outer.js", line: 1, col: 1 }, language: "javascript", context: "page", frameId: "F1", executionContextId: 2, hasStack: true });
  });
  test("sourceURL name: dynamic though it has a URL; inline / external scripts are not", () => {
    expect(parseScriptParsed({ scriptId: "7", url: "s86-named.js", hasSourceURL: true, executionContextAuxData: AUX }, false)?.dynamic).toBe(true);
    expect(parseScriptParsed({ scriptId: "4", url: "http://h/s86", hasSourceURL: false, executionContextAuxData: AUX }, false)).toMatchObject({ dynamic: false, parsedBy: null, hasStack: false });
  });
  test("contexts: isolated world, worker; WebAssembly", () => {
    expect(parseScriptParsed({ scriptId: "1", url: "", executionContextAuxData: { isDefault: false, type: "isolated", frameId: "F1" } }, false)?.context).toBe("isolated");
    expect(parseScriptParsed({ scriptId: "1", url: "" }, true)?.context).toBe("worker");
    expect(parseScriptParsed({ scriptId: "9", url: "wasm://wasm/e50e5ec2", scriptLanguage: "WebAssembly" }, false)?.language).toBe("wasm");
  });
  test("malformed: no scriptId, a non-string url, not an object → null; a bad stack frame → parsedBy null", () => {
    expect(parseScriptParsed({ url: "" }, false)).toBeNull();
    expect(parseScriptParsed({ scriptId: 5 }, false)).toBeNull();
    expect(parseScriptParsed({ scriptId: "5", url: 3 }, false)).toBeNull();
    expect(parseScriptParsed("x", false)).toBeNull();
    expect(parseScriptParsed({ scriptId: "5", url: "", stackTrace: { callFrames: [{ url: "u", lineNumber: -1, columnNumber: 0 }] } }, false)?.parsedBy).toBeNull();
    expect(parseScriptParsed({ scriptId: "5", url: "", stackTrace: { callFrames: "x" } }, false)?.parsedBy).toBeNull();
  });
});

describe("file names (§60.1)", () => {
  test("last URL segment, eval without a URL, only [A-Za-z0-9._-], 60 chars", () => {
    expect(scriptName("http://h/s86/outer.js?v=1#x")).toBe("outer.js");
    expect(scriptName("")).toBe("eval");
    expect(scriptName("s86-named.js")).toBe("s86-named.js");
    expect(scriptName("http://h/a/%E4%B8%AD$x.js")).toBe("E4B8ADx.js");
    expect(scriptName(`http://h/${"a".repeat(80)}.js`)).toBe("a".repeat(60));
    expect(scriptName("http://h/")).toBe("h");
    expect(scriptName("http://h/!!!")).toBe("eval");
    expect(scriptFileName(3, "http://h/s86/outer.js", "2a3d5398747dc5a32940301ee296525c0e29c298b967342df0881d95269920f2")).toBe("0003-outer.js-2a3d5398.js");
    expect(scriptFileName(12, "", "be2b770f90d4d3a47a9f60f79a1671d89d67722f3e70c4a421813501244060c5")).toBe("0012-eval-be2b770f.js");
  });
  test("dedupe: one file per sha256, later rows point at it; rows without a source get none", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const plan = planFiles([
      { url: "", sha256: a },
      { url: "http://h/x.js", sha256: b },
      { url: "", sha256: a },
      { url: "wasm://w", sha256: null },
    ]);
    expect(plan.map((p) => [p.file, p.first])).toEqual([
      ["0001-eval-aaaaaaaa.js", true],
      ["0002-x.js-bbbbbbbb.js", true],
      ["0001-eval-aaaaaaaa.js", false],
      [null, false],
    ]);
  });
});

describe("caps and rows", () => {
  test("16 MiB per source: longer keeps its first 16 MiB, length is the whole", () => {
    expect(SCRIPT_SOURCE_MAX).toBe(16 * 1024 * 1024);
    expect(SCRIPTS_MAX).toBe(2000);
    const small = sourceBytes("中x", 4);
    expect([small.length, small.truncated, small.bytes.length]).toEqual([4, false, 4]);
    const cut = sourceBytes("abcdef", 4);
    expect([cut.length, cut.truncated, cut.bytes.length]).toEqual([6, true, 4]);
  });
  test("a script event reads back as a row; malformed ones are skipped; filters", () => {
    const ev = { seq: 9, ts: 1, mono: null, kind: "script", actor: "ai", tab: "t1", cmd: null, frame: "root", nav: "n-3", context: "page", scriptId: "5", url: "", dynamic: true, parsedBy: { url: "http://h/o.js", line: 0, col: 0 }, language: "javascript", length: 10, sha256: "c".repeat(64), blob: `sha256:${"c".repeat(64)}`, truncated: false } as RawEvent;
    const row = scriptRowOf(ev);
    expect(row).toMatchObject({ id: "s-9", tab: "t1", nav: "n-3", dynamic: true, sha256: "c".repeat(64) });
    expect(scriptRowOf({ ...ev, context: "elsewhere" } as RawEvent)).toBeNull();
    expect(scriptRowOf({ ...ev, kind: "signal" } as RawEvent)).toBeNull();
    expect(scriptRowOf({ ...ev, sha256: "XYZ" } as RawEvent)?.sha256).toBeNull();
    const rows = [
      { dynamic: true, url: "", tab: "t1" },
      { dynamic: false, url: "http://h/outer.js", tab: "t2" },
    ];
    expect(filterRows(rows, { dynamic: true, url: null, tab: null }).length).toBe(1);
    expect(filterRows(rows, { dynamic: false, url: "outer", tab: null }).length).toBe(1);
    expect(filterRows(rows, { dynamic: false, url: null, tab: "t2" }).length).toBe(1);
  });
  test("frame: root for the tab's frame, the frame id for others, null in workers (as signal)", () => {
    const tab = { targetId: "T1" };
    expect(frameOf({ type: "page", targetId: "T1", tab }, "T1")).toBe("root");
    expect(frameOf({ type: "page", targetId: "T1", tab }, "F9")).toBe("F9");
    expect(frameOf({ type: "iframe", targetId: "I1", tab }, null)).toBe("I1");
    expect(frameOf({ type: "worker", targetId: "W1", tab }, "T1")).toBeNull();
  });
});

describe("tabcap's own scripts (transport/ownscripts.ts)", () => {
  test("a Runtime.evaluate's stackless script takes its claim; a page eval (stack) does not; an unclaimed answer withdraws", () => {
    const o = new OwnScripts();
    const end = o.begin("S1", "Runtime.evaluate");
    o.onEvent("Debugger.scriptParsed", { scriptId: "20", url: "", stackTrace: { callFrames: [{ url: "u", lineNumber: 0, columnNumber: 0 }] } }, "S1");
    o.onEvent("Debugger.scriptParsed", { scriptId: "21", url: "" }, "S1");
    end();
    expect(o.isOwn("S1", "20")).toBe(false);
    expect(o.isOwn("S1", "21")).toBe(true);
    // no claim open: a page setTimeout string is the page's
    o.onEvent("Debugger.scriptParsed", { scriptId: "22", url: "" }, "S1");
    expect(o.isOwn("S1", "22")).toBe(false);
    // a claim withdrawn without a script leaves nothing behind
    o.begin("S1", "Runtime.callFunctionOn")();
    o.onEvent("Debugger.scriptParsed", { scriptId: "23", url: "" }, "S1");
    expect(o.isOwn("S1", "23")).toBe(false);
    // another session's claim is not this one's
    const e2 = o.begin("S2", "Runtime.evaluate");
    o.onEvent("Debugger.scriptParsed", { scriptId: "24", url: "" }, "S1");
    expect(o.isOwn("S1", "24")).toBe(false);
    e2();
    // evaluateOnCallFrame scripts carry the paused frame: still tabcap's
    const e3 = o.begin("S1", "Debugger.evaluateOnCallFrame");
    o.onEvent("Debugger.scriptParsed", { scriptId: "25", url: "", stackTrace: { callFrames: [{ url: "u", lineNumber: 0, columnNumber: 0 }] } }, "S1");
    e3();
    expect(o.isOwn("S1", "25")).toBe(true);
  });

  // Measured on s88 (1.3 integration): the script tabcap injects into every new isolated world arrives with an
  // empty URL and no stack while the navigate landing probe (a main-world Runtime.evaluate) is in flight.
  test("an isolated-world script does not take the claim of a main-world command", () => {
    const o = new OwnScripts();
    const iso = { executionContextAuxData: { isDefault: false, type: "isolated", frameId: "F" } };
    const main = { executionContextAuxData: { isDefault: true, type: "default", frameId: "F" } };
    const end = o.begin("S1", "Runtime.evaluate", { expression: "1" });
    o.onEvent("Debugger.scriptParsed", { scriptId: "30", url: "", ...iso }, "S1");
    o.onEvent("Debugger.scriptParsed", { scriptId: "31", url: "", ...main }, "S1");
    end();
    expect(o.isOwn("S1", "30")).toBe(false); // tabcap's by its context data, not by a claim
    expect(o.isOwn("S1", "31")).toBe(true);
    // a command that names a context may run in an isolated world: its script takes its claim
    const e2 = o.begin("S1", "Runtime.evaluate", { expression: "1", contextId: 7 });
    o.onEvent("Debugger.scriptParsed", { scriptId: "32", url: "", ...iso }, "S1");
    e2();
    expect(o.isOwn("S1", "32")).toBe(true);
    // both kinds open: the default-world script takes the main-world claim, the other stays for its own script
    const e3 = o.begin("S1", "Runtime.callFunctionOn", { objectId: "o1" });
    const e4 = o.begin("S1", "Runtime.evaluate", { expression: "2" });
    o.onEvent("Debugger.scriptParsed", { scriptId: "33", url: "", ...main }, "S1");
    o.onEvent("Debugger.scriptParsed", { scriptId: "34", url: "", ...iso }, "S1");
    e3();
    e4();
    expect(o.isOwn("S1", "33")).toBe(true);
    expect(o.isOwn("S1", "34")).toBe(true);
    // a command on an object of the default world: its default-world script takes the "any" claim
    const e5 = o.begin("S1", "Runtime.callFunctionOn", { objectId: "o2" });
    o.onEvent("Debugger.scriptParsed", { scriptId: "35", url: "", ...main }, "S1");
    e5();
    expect(o.isOwn("S1", "35")).toBe(true);
  });
});

// ---------------------------------------------------------------- the hub over a fake CDP

function fake() {
  const sent: Array<{ method: string; params: CdpParams; sessionId: string | null }> = [];
  const listeners = new Set<(e: CdpEvent) => void>();
  const detach = new Set<(t: AttachedTarget) => void>();
  const t: Transport = {
    kind: "direct",
    closed: new Promise<string>(() => undefined),
    send: async (method, params = {}, sessionId = null) => {
      sent.push({ method, params, sessionId });
      if (method === "Debugger.enable") emit("Debugger.scriptParsed", { scriptId: "1", url: "http://h/a.js", executionContextId: 7 }, sessionId);
      return {};
    },
    onEvent: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onAttach: () => () => undefined,
    onDetach: (fn) => {
      detach.add(fn);
      return () => detach.delete(fn);
    },
    attach: async () => {
      throw new Error("no");
    },
    detach: async () => undefined,
    waitAttached: async () => {
      throw new Error("no");
    },
    targets: () => [],
  };
  const emit = (method: string, params: Record<string, unknown>, sessionId: string | null = "S1") => {
    for (const l of [...listeners]) l({ method, params, sessionId });
  };
  const seq = () => sent.map((x) => (x.method === "Debugger.setSkipAllPauses" ? `skip:${String(x.params["skip"])}` : x.method));
  return { t, sent, emit, seq };
}

describe("DebuggerHub: one owner of the domain per CDP session", () => {
  test("scripts alone: skip before enable; the last release disables", async () => {
    const { t, seq } = fake();
    const hub = new DebuggerHub(t);
    const got = await hub.acquire("S1", "scripts", { handlesPauses: false, skip: true });
    expect(got.fresh).toBe(true);
    expect(hub.liveScripts("S1").map((x) => x["scriptId"])).toEqual(["1"]);
    await hub.release("S1", "scripts");
    expect(seq()).toEqual(["skip:true", "Debugger.enable", "Debugger.disable"]);
  });

  test("trace joins scripts: skip off, live scripts handed over; trace leaves: skip on and the page resumed; scripts leaves: disable", async () => {
    const { t, seq } = fake();
    const hub = new DebuggerHub(t);
    await hub.acquire("S1", "scripts", { handlesPauses: false, skip: true });
    const tr = await hub.acquire("S1", "trace", { handlesPauses: true, skip: false });
    expect(tr.fresh).toBe(false);
    expect(tr.known.map((x) => x["scriptId"])).toEqual(["1"]);
    expect(hub.owners("S1").sort()).toEqual(["scripts", "trace"]);
    await hub.release("S1", "trace");
    await hub.release("S1", "scripts");
    expect(seq()).toEqual(["skip:true", "Debugger.enable", "skip:false", "skip:true", "Debugger.resume", "Debugger.disable"]);
  });

  test("scripts joins trace: nothing sent; scripts leaves: trace keeps the domain and its pauses", async () => {
    const { t, seq } = fake();
    const hub = new DebuggerHub(t);
    await hub.acquire("S1", "trace", { handlesPauses: true, skip: false });
    await hub.acquire("S1", "scripts", { handlesPauses: false, skip: true });
    await hub.release("S1", "scripts");
    expect(seq()).toEqual(["Debugger.enable"]);
    await hub.setSkip("S1", "trace", true);
    await hub.setSkip("S1", "trace", false);
    await hub.release("S1", "trace");
    expect(seq()).toEqual(["Debugger.enable", "skip:true", "skip:false", "Debugger.disable"]);
  });

  test("a pause on a session with no pause handler is resumed at once; with trace on it is the tracer's", async () => {
    const { t, emit, sent } = fake();
    const hub = new DebuggerHub(t);
    await hub.acquire("S1", "scripts", { handlesPauses: false, skip: true });
    emit("Debugger.paused", { reason: "other", callFrames: [] });
    expect(sent.filter((x) => x.method === "Debugger.resume").length).toBe(1);
    await hub.acquire("S1", "trace", { handlesPauses: true, skip: false });
    emit("Debugger.paused", { reason: "other", callFrames: [] });
    expect(sent.filter((x) => x.method === "Debugger.resume").length).toBe(1);
    // A session the hub does not hold: not its business.
    emit("Debugger.paused", { reason: "other" }, "S9");
    expect(sent.filter((x) => x.method === "Debugger.resume").length).toBe(1);
  });

  test("live scripts are pruned with their context; a malformed scriptParsed is ignored", async () => {
    const { t, emit } = fake();
    const hub = new DebuggerHub(t);
    await hub.acquire("S1", "scripts", { handlesPauses: false, skip: true });
    emit("Debugger.scriptParsed", { scriptId: "2", url: "", executionContextId: 8 });
    emit("Debugger.scriptParsed", { url: "" });
    expect(hub.liveScripts("S1").length).toBe(2);
    emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
    expect(hub.liveScripts("S1").map((x) => x["scriptId"])).toEqual(["2"]);
    emit("Runtime.executionContextsCleared", {});
    expect(hub.liveScripts("S1")).toEqual([]);
  });

  test("a failed enable leaves the session off", async () => {
    const { t } = fake();
    const failing: Transport = { ...t, send: async (m, p, sid) => (m === "Debugger.enable" ? Promise.reject(new Error("gone")) : t.send(m, p, sid)) };
    const hub = new DebuggerHub(failing);
    await expect(hub.acquire("S1", "scripts", { handlesPauses: false, skip: true })).rejects.toThrow("gone");
    expect(hub.owners("S1")).toEqual([]);
  });
});
