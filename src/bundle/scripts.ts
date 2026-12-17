// `tabcap scripts` (docs/04 §60, 1.3-C): the pure parts — reading an untrusted
// `Debugger.scriptParsed` payload, the `script` event row read back from a
// bundle, the output file names and the dedupe of `scripts save`. No daemon
// imports: the paired-samples exporter (§62) reuses `scriptFileName`.
// Oracle for the classification: the 1.3-C spike on CfT 157 (docs/04 §60
// 偏离): a page `eval` / `new Function` has `url` "" and its calling frame in
// `stackTrace`; `//# sourceURL=x` gives `url` "x" with `hasSourceURL` true;
// inline scripts carry the document URL; isolated worlds have
// `executionContextAuxData.type` "isolated" (`isDefault` false); a
// WebAssembly module has `scriptLanguage` "WebAssembly".

import { isRecord, num, str } from "../shared/json.ts";
import type { RawEvent, ScriptFields, ScriptParsedBy } from "./types.ts";

/** One script's stored source at most (§60.2): longer ones keep their first 16 MiB, `truncated: true`. */
export const SCRIPT_SOURCE_MAX = 16 * 1024 * 1024;
/** Scripts recorded per `scripts start` (§60.2); later ones are only counted (`dropped`). */
export const SCRIPTS_MAX = 2000;
/** The name part of an output file (§60.1). */
export const SCRIPT_NAME_MAX = 60;

/** What tabcap takes from one `Debugger.scriptParsed` (untrusted). */
export type ParsedScript = {
  scriptId: string;
  url: string;
  dynamic: boolean;
  parsedBy: ScriptParsedBy | null;
  language: "javascript" | "wasm";
  context: ScriptFields["context"];
  /** `executionContextAuxData.frameId`, else null. */
  frameId: string | null;
  executionContextId: number | null;
  hasStack: boolean;
};

const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * Read a `scriptParsed` payload; null when it is malformed (no string
 * `scriptId`, a non-string `url`). `worker`: the CDP session is a worker's.
 */
export function parseScriptParsed(params: unknown, worker: boolean): ParsedScript | null {
  if (!isRecord(params)) return null;
  const scriptId = str(params, "scriptId");
  if (scriptId === null || scriptId === "") return null;
  const rawUrl = params["url"];
  if (rawUrl !== undefined && typeof rawUrl !== "string") return null;
  const url = rawUrl ?? "";
  const aux = isRecord(params["executionContextAuxData"]) ? params["executionContextAuxData"] : null;
  const isolated = aux !== null && (aux["type"] === "isolated" || aux["isDefault"] === false);
  const stack = isRecord(params["stackTrace"]) ? params["stackTrace"] : null;
  const frames = stack !== null && Array.isArray(stack["callFrames"]) ? stack["callFrames"] : [];
  const top = isRecord(frames[0]) ? frames[0] : null;
  let parsedBy: ScriptParsedBy | null = null;
  if (top !== null) {
    const line = int(top["lineNumber"]);
    const col = int(top["columnNumber"]);
    const by = typeof top["url"] === "string" ? top["url"] : null;
    if (by !== null && line !== null && col !== null) parsedBy = { url: by, line, col };
  }
  return {
    scriptId,
    url,
    dynamic: url === "" || params["hasSourceURL"] === true,
    parsedBy,
    language: params["scriptLanguage"] === "WebAssembly" ? "wasm" : "javascript",
    context: isolated ? "isolated" : worker ? "worker" : "page",
    frameId: aux === null ? null : str(aux, "frameId"),
    executionContextId: num(params, "executionContextId"),
    hasStack: top !== null,
  };
}

/** The bytes stored for a source: its UTF-8, cut at `max` (§60.2). */
export function sourceBytes(source: string, max = SCRIPT_SOURCE_MAX): { bytes: Uint8Array; length: number; truncated: boolean } {
  const all = new TextEncoder().encode(source);
  return all.length <= max ? { bytes: all, length: all.length, truncated: false } : { bytes: all.subarray(0, max), length: all.length, truncated: true };
}

/** The name part of a file (§60.1): the URL's last path segment, "eval" without a URL; only [A-Za-z0-9._-], at most 60 chars. */
export function scriptName(url: string): string {
  let path = url;
  try {
    const u = new URL(url);
    path = u.pathname;
    if (path === "" || path === "/") path = u.hostname;
  } catch {
    // not an absolute URL (a `//# sourceURL=` name): its own last segment
    path = url.split(/[?#]/)[0] ?? "";
  }
  const seg = path.split("/").filter((x) => x !== "").pop() ?? "";
  const clean = seg.replace(/[^A-Za-z0-9._-]/g, "").slice(0, SCRIPT_NAME_MAX);
  return clean === "" ? "eval" : clean;
}

/** `<n>-<name>-<first 8 hex of sha256>.js` (§60.1); `n` is the 1-based order of the file in the export, 4 digits. */
export function scriptFileName(n: number, url: string, sha256: string): string {
  return `${String(n).padStart(4, "0")}-${scriptName(url)}-${sha256.slice(0, 8)}.js`;
}

/** One `scripts list` / `index.json` row (§60.1). */
export type ScriptRow = {
  id: string;
  seq: number;
  tab: string | null;
  frame: string | null;
  nav: string | null;
  context: ScriptFields["context"];
  scriptId: string;
  url: string;
  dynamic: boolean;
  parsedBy: ScriptParsedBy | null;
  language: ScriptFields["language"];
  length: number | null;
  sha256: string | null;
  truncated: boolean;
  blob: string | null;
  sourceMissing?: "gone";
};

const HEX64 = /^[0-9a-f]{64}$/;

/** A `script` event of a bundle as a row; null when it is not one or is malformed (bundles are untrusted input). */
export function scriptRowOf(e: RawEvent): ScriptRow | null {
  if (e.kind !== "script") return null;
  const scriptId = str(e, "scriptId");
  const url = str(e, "url");
  const context = e["context"];
  const language = e["language"];
  if (scriptId === null || url === null || (context !== "page" && context !== "worker" && context !== "isolated") || (language !== "javascript" && language !== "wasm")) return null;
  const pb = isRecord(e["parsedBy"]) ? e["parsedBy"] : null;
  const pbUrl = pb === null ? null : str(pb, "url");
  const pbLine = pb === null ? null : int(pb["line"]);
  const pbCol = pb === null ? null : int(pb["col"]);
  const sha = str(e, "sha256");
  const blob = str(e, "blob");
  return {
    id: `s-${e.seq}`,
    seq: e.seq,
    tab: e.tab,
    frame: str(e, "frame"),
    nav: str(e, "nav"),
    context,
    scriptId,
    url,
    dynamic: e["dynamic"] === true,
    parsedBy: pbUrl === null || pbLine === null || pbCol === null ? null : { url: pbUrl, line: pbLine, col: pbCol },
    language,
    length: int(e["length"]),
    sha256: sha !== null && HEX64.test(sha) ? sha : null,
    truncated: e["truncated"] === true,
    blob,
    ...(e["sourceMissing"] === "gone" ? { sourceMissing: "gone" as const } : {}),
  };
}

export type ScriptFilter = { dynamic: boolean; url: string | null; tab: string | null };

export function filterRows<T extends Pick<ScriptRow, "dynamic" | "url" | "tab">>(rows: readonly T[], f: ScriptFilter): T[] {
  return rows.filter((r) => (!f.dynamic || r.dynamic) && (f.url === null || r.url.includes(f.url)) && (f.tab === null || r.tab === f.tab));
}

/**
 * The file each row is written to (§60.1): rows with the same sha256 share the
 * file of the first of them; rows without a stored source get none. Files are
 * numbered 1, 2, … in row order.
 */
export function planFiles<T extends Pick<ScriptRow, "url" | "sha256">>(rows: readonly T[]): Array<{ row: T; file: string | null; first: boolean }> {
  const bySha = new Map<string, string>();
  let n = 0;
  return rows.map((row) => {
    if (row.sha256 === null) return { row, file: null, first: false };
    const have = bySha.get(row.sha256);
    if (have !== undefined) return { row, file: have, first: false };
    n++;
    const file = scriptFileName(n, row.url, row.sha256);
    bySha.set(row.sha256, file);
    return { row, file, first: true };
  });
}
