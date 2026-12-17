// `tabcap analyze compare <a> <b> [--a r-N] [--b r-M]`: a pairwise comparison
// of a request in bundle A (the caller's own) with the matching request in
// bundle B (the reference, usually a browser recording): path segments, query,
// headers, cookies and body fields (docs/04 §58).
// Spec: docs/04 §58.1 (command), §58.2 (pairing and its score), §58.3 (what is
// compared, the `kind`s, body encodings), docs/05 s84 (the range scenario).
// Oracle: test/unit/compare.test.ts (synthetic bundles with known content) and
// test/e2e/v13a.e2e.test.ts (the s84 range site's own record of what it received).
// Reproduce: bun test test/unit/compare.test.ts
//
// Offline, deterministic, read-only. Everything read from a bundle is
// untrusted: a malformed body is compared as opaque bytes and noted, never a crash.

import { TabcapError } from "../shared/envelope.ts";
import { sha256Hex } from "../shared/ids.ts";
import { bundleList } from "../shared/paths.ts";
import { resolve } from "node:path";
import { BundleReader } from "../bundle/reader.ts";
import type { Headers, RequestEvent } from "../bundle/types.ts";
import { cookiePairs, headerValues, MAX_BODY_BYTES, MAX_BODY_PARAMS } from "./diff.ts";
import { jsonPathIndex, jsonPathKey, parseJsonDoc } from "./decoders.ts";
import { AnalyzeRedactor } from "./redact.ts";
import { decodedPayload } from "./views.ts";

export const COMPARE_SCHEMA = "tabcap-compare/0";
const VALUE_CUT = 64;
const CANDIDATES_SHOWN = 3;
const COMPARED_TYPES: ReadonlySet<string> = new Set(["document", "xhr", "fetch"]);
/**
 * Headers that only describe the transport (docs/04 §58.3): not compared unless --all-headers. The two
 * proxy-* headers are an addition to the spec's list: a client recorded through `tabcap record` sends
 * `proxy-connection` to tabcap's proxy, which removes it before the origin sees anything.
 */
const TRANSPORT_HEADERS: ReadonlySet<string> = new Set(["host", "content-length", "connection", "accept-encoding", "proxy-connection", "proxy-authorization"]);

export type CompareWhere = "method" | "scheme" | "host" | "path" | "query" | "header" | "cookie" | "body";
export type CompareKind = "only-a" | "only-b" | "different" | "type";
/** A printed value: a string, a JSON null, or the list of a repeated name. */
export type CompareValue = string | null | string[];

export type CompareDifference = {
  where: CompareWhere;
  name: string;
  kind: CompareKind;
  /** Absent when the side does not have the item (`only-b`). */
  a?: CompareValue;
  b?: CompareValue;
  aType?: string;
  bType?: string;
  /** A body row read from a decode plugin's plaintext on this side (a, b or both). */
  decoded?: "a" | "b" | "both";
};

export type CompareSide = { request: string; method: string; url: string };
export type CompareMatch = { request: string; score: number | null; why: string[] };
export type CompareCandidate = { request: string; method: string; url: string; score: number; why: string[] };

export type ComparePair = {
  a: CompareSide;
  /** null: nothing in B to compare with. */
  b: CompareSide | null;
  match: CompareMatch | null;
  candidates: CompareCandidate[];
  differences: CompareDifference[];
  same: { query: number; header: number; cookie: number; body: number };
  responses: { a: { status: number | null; mime: string | null }; b: { status: number | null; mime: string | null } } | null;
  truncated?: true;
  note?: string;
  notes?: string[];
};

export type CompareResult = {
  schema: typeof COMPARE_SCHEMA;
  bundles: { short: string; dir: string }[];
  allHeaders: boolean;
  pairs: ComparePair[];
  summary: { pairs: number; matched: number; differences: number };
  warnings: string[];
};

export type CompareOptions = { a?: string | undefined; b?: string | undefined; allHeaders?: boolean; reveal?: boolean };

// ------------------------------------------------------------ value model

type Scalar = string | null;
/** One named item: its values in order (a repeated name has several) and, for JSON leaves, the JSON type. */
type Entry = { vals: Scalar[]; type?: string };
type Fields = Map<string, Entry>;

function addValue(m: Fields, name: string, v: Scalar): void {
  const e = m.get(name);
  if (e === undefined) m.set(name, { vals: [v] });
  else e.vals.push(v);
}

// ------------------------------------------------------------ request parts

type Meta = { ctype: string; length: number; sha256: string };
type BodyRep =
  | { kind: "none" }
  | { kind: "fields"; enc: "json" | "form" | "multipart"; fields: Fields; truncated: boolean; meta: Meta; json?: unknown }
  | { kind: "opaque"; meta: Meta };
type Body = { rep: BodyRep; decodedBy: string | null; notes: string[] };

type Parsed = {
  req: RequestEvent;
  url: URL | null;
  segments: string[];
  query: Fields;
  headers: Fields;
  cookies: Fields;
  body: Body;
};

function lowerHeaders(h: Headers): Fields {
  const m: Fields = new Map();
  for (const [k, v] of Object.entries(h)) {
    const name = k.toLowerCase();
    for (const x of Array.isArray(v) ? v : [v]) addValue(m, name, typeof x === "string" ? x : String(x));
  }
  return m;
}

function bodyBytes(reader: BundleReader, r: RequestEvent, notes: string[]): { bytes: Uint8Array; decodedBy: string | null; mime: string | null } | null {
  const view = decodedPayload(reader, r.request.decoded);
  if (view !== null) return { bytes: view.bytes, decodedBy: view.by, mime: view.mime };
  const pd = r.request.postData;
  if (pd === null) {
    if (r.request.postDataMissing !== undefined) notes.push(`${r.id}: request body missing (${r.request.postDataMissing.reason})`);
    return null;
  }
  if ("inline" in pd) return { bytes: new TextEncoder().encode(pd.inline), decodedBy: null, mime: null };
  const bytes = reader.readBlob(pd.blob);
  if (bytes === null) {
    notes.push(`${r.id}: request body blob missing`);
    return null;
  }
  return { bytes, decodedBy: null, mime: null };
}

const SIMPLE_FORM = /^[^=&\s]+=[^&\s]*(?:&[^=&\s]+=[^&\s]*)*&?$/;

function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v === "object" ? "object" : typeof v;
}

const scalarText = (v: string | number | boolean | null): Scalar => (typeof v === "string" ? v : v === null ? null : JSON.stringify(v));

/** JSON leaves by path, empty containers included, capped at MAX_BODY_PARAMS leaves. */
function jsonFields(root: unknown): { fields: Fields; truncated: boolean } {
  const fields: Fields = new Map();
  const stack: { v: unknown; p: string }[] = [{ v: root, p: "$" }];
  let truncated = false;
  while (stack.length > 0) {
    const top = stack.pop();
    if (top === undefined) break;
    const { v, p } = top;
    let leaf: Entry | null = null;
    if (Array.isArray(v)) {
      if (v.length === 0) leaf = { vals: ["[]"], type: "array" };
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], p: jsonPathIndex(p, i) });
    } else if (typeof v === "object" && v !== null) {
      const entries = Object.entries(v);
      if (entries.length === 0) leaf = { vals: ["{}"], type: "object" };
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e !== undefined) stack.push({ v: e[1], p: jsonPathKey(p, e[0]) });
      }
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      leaf = { vals: [scalarText(v)], type: jsonType(v) };
    }
    if (leaf !== null) {
      if (fields.size >= MAX_BODY_PARAMS) {
        truncated = true;
        break;
      }
      fields.set(p, leaf);
    }
  }
  return { fields, truncated };
}

function formFields(text: string): { fields: Fields; truncated: boolean } {
  const fields: Fields = new Map();
  let n = 0;
  for (const [k, v] of new URLSearchParams(text.trim())) {
    if (n++ >= MAX_BODY_PARAMS) return { fields, truncated: true };
    addValue(fields, k, v);
  }
  return { fields, truncated: false };
}

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

/**
 * multipart/form-data by part name. A text part is the name's value; a file part (it has a filename)
 * is three items `name#filename`, `name#content-type` and `name#sha256` (the content is only hashed).
 */
function multipartFields(bytes: Uint8Array, boundary: string): { fields: Fields; truncated: boolean } | null {
  const text = latin1(bytes);
  const delim = `--${boundary}`;
  const chunks = text.split(delim);
  if (chunks.length < 2) return null;
  const fields: Fields = new Map();
  let n = 0;
  for (const raw of chunks.slice(1)) {
    if (raw.startsWith("--")) break; // closing delimiter
    const body = raw.startsWith("\r\n") ? raw.slice(2) : raw;
    const split = body.indexOf("\r\n\r\n");
    if (split < 0) return null;
    const head = body.slice(0, split);
    let content = body.slice(split + 4);
    if (content.endsWith("\r\n")) content = content.slice(0, -2);
    const hdr = new Map<string, string>();
    for (const line of head.split("\r\n")) {
      const c = line.indexOf(":");
      if (c > 0) hdr.set(line.slice(0, c).trim().toLowerCase(), line.slice(c + 1).trim());
    }
    const disp = hdr.get("content-disposition") ?? "";
    const name = /(?:^|;)\s*name="([^"]*)"/.exec(disp)?.[1];
    if (name === undefined) return null;
    const file = /;\s*filename="([^"]*)"/.exec(disp)?.[1];
    if (n++ >= MAX_BODY_PARAMS) return { fields, truncated: true };
    const decode = (s: string): string => Buffer.from(s, "latin1").toString("utf8");
    if (file !== undefined) {
      addValue(fields, `${name}#filename`, decode(file));
      addValue(fields, `${name}#content-type`, hdr.get("content-type") ?? "");
      addValue(fields, `${name}#sha256`, sha256Hex(Buffer.from(content, "latin1")));
    } else addValue(fields, name, decode(content));
  }
  return { fields, truncated: false };
}

function parseBody(reader: BundleReader, r: RequestEvent): Body {
  const notes: string[] = [];
  const got = bodyBytes(reader, r, notes);
  if (got === null) return { rep: { kind: "none" }, decodedBy: null, notes };
  const { bytes, decodedBy } = got;
  const ctypeFull = ((got.mime ?? headerValues(r.request.headers, "content-type")[0]) ?? "").trim();
  const ctype = ctypeFull.toLowerCase().split(";")[0]?.trim() ?? "";
  const meta: Meta = { ctype, length: bytes.length, sha256: sha256Hex(bytes) };
  const opaque = (): Body => ({ rep: { kind: "opaque", meta }, decodedBy, notes });
  if (bytes.length > MAX_BODY_BYTES) {
    notes.push(`${r.id}: request body over ${MAX_BODY_BYTES} bytes, compared as opaque bytes`);
    return opaque();
  }
  if (ctype === "multipart/form-data") {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ctypeFull);
    const b = boundary?.[1] ?? boundary?.[2];
    const parts = b === undefined ? null : multipartFields(bytes, b);
    if (parts === null) {
      notes.push(`${r.id}: multipart body is malformed, compared as opaque bytes`);
      return opaque();
    }
    return { rep: { kind: "fields", enc: "multipart", fields: parts.fields, truncated: parts.truncated, meta }, decodedBy, notes };
  }
  const text = new TextDecoder().decode(bytes);
  if (ctype.includes("json") || /^\s*[[{]/.test(text)) {
    const doc = parseJsonDoc(text);
    if (doc !== null) {
      const j = jsonFields(doc.value);
      return { rep: { kind: "fields", enc: "json", fields: j.fields, truncated: j.truncated, meta, json: doc.value }, decodedBy, notes };
    }
    if (ctype.includes("json")) notes.push(`${r.id}: body is labelled JSON but does not parse, compared as opaque bytes`);
  }
  if (ctype === "application/x-www-form-urlencoded" || (ctype === "" && SIMPLE_FORM.test(text.trim()))) {
    const f = formFields(text);
    return { rep: { kind: "fields", enc: "form", fields: f.fields, truncated: f.truncated, meta }, decodedBy, notes };
  }
  return opaque();
}

function parseRequest(reader: BundleReader, r: RequestEvent): Parsed {
  let url: URL | null = null;
  try {
    url = new URL(r.url);
  } catch {
    url = null;
  }
  const query: Fields = new Map();
  if (url !== null) for (const [k, v] of url.searchParams) addValue(query, k, v);
  const headers = lowerHeaders(r.request.headers);
  const cookies: Fields = new Map();
  for (const c of headerValues(r.request.headers, "cookie")) for (const [k, v] of cookiePairs(c)) addValue(cookies, k, v);
  const segments = url === null ? [] : url.pathname.slice(1).split("/");
  return { req: r, url, segments, query, headers, cookies, body: parseBody(reader, r) };
}

// ------------------------------------------------------------ pairing

function sharedNames(a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): number {
  let n = 0;
  for (const k of a.keys()) if (b.has(k)) n++;
  return n;
}

const bodyNames = (p: Parsed): ReadonlyMap<string, Entry> => (p.body.rep.kind === "fields" ? p.body.rep.fields : new Map());

/** Common leading segments plus common trailing segments, never counting one segment twice. */
function sharedSegments(a: readonly string[], b: readonly string[]): number {
  const max = Math.min(a.length, b.length);
  let head = 0;
  while (head < max && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < max - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return head + tail;
}

type Scored = { p: Parsed; score: number; why: string[] };

/** docs/04 §58.2: null when the pair is not a candidate (host and method both differ). */
function scorePair(a: Parsed, b: Parsed): Scored | null {
  const sameMethod = a.req.method === b.req.method;
  const sameHost = a.url !== null && b.url !== null && a.url.host === b.url.host;
  if (!sameMethod && !sameHost) return null;
  const why: string[] = [];
  let score = 0;
  const add = (n: number, label: string) => {
    if (n <= 0) return;
    score += n;
    why.push(label);
  };
  if (sameMethod) add(1, "method");
  if (sameHost) add(1, "host");
  const seg = sharedSegments(a.segments, b.segments);
  if (seg > 0) add(seg, `path-segments=${seg}`);
  const q = sharedNames(a.query, b.query);
  if (q > 0) add(q, `query-names=${q}`);
  const f = sharedNames(bodyNames(a), bodyNames(b));
  if (f > 0) add(f, `body-fields=${f}`);
  return { p: b, score, why };
}

const isPreflight = (r: RequestEvent): boolean => r.method === "OPTIONS" && headerValues(r.request.headers, "access-control-request-method").length > 0;

/** When the request started, for "later in the recording": CDP monotonic start, else the order of the events. */
function startOf(r: RequestEvent, index: number): number {
  const t = r.timing?.start;
  return typeof t === "number" ? t : index;
}

// ------------------------------------------------------------ comparison

const same = (x: readonly Scalar[], y: readonly Scalar[]): boolean => x.length === y.length && x.every((v, i) => v === y[i]);

type Row = { name: string; a?: Entry; b?: Entry };

/** Names of A in order, then the names only B has. */
function rowsOf(a: ReadonlyMap<string, Entry>, b: ReadonlyMap<string, Entry>): Row[] {
  const rows: Row[] = [];
  for (const [name, ea] of a) {
    const eb = b.get(name);
    rows.push(eb === undefined ? { name, a: ea } : { name, a: ea, b: eb });
  }
  for (const [name, eb] of b) if (!a.has(name)) rows.push({ name, b: eb });
  return rows;
}

class Collector {
  readonly differences: CompareDifference[] = [];
  readonly counts = { query: 0, header: 0, cookie: 0, body: 0 };
  private readonly red: AnalyzeRedactor;
  private readonly reveal: boolean;

  constructor(red: AnalyzeRedactor, reveal: boolean) {
    this.red = red;
    this.reveal = reveal;
  }

  /** A printed value: masked by the name rules unless --reveal, then cut to 64 characters. */
  show(where: "query" | "header" | "cookie" | "body", name: string, e: Entry): CompareValue {
    const loc = where === "body" ? "json" : where;
    const one = (v: Scalar): Scalar => {
      if (v === null) return null;
      const m = this.reveal ? v : this.red.param(loc, name, v);
      return m.length > VALUE_CUT ? `${m.slice(0, VALUE_CUT - 1)}…` : m;
    };
    return e.vals.length === 1 ? one(e.vals[0] ?? null) : e.vals.map((v) => one(v) ?? "null");
  }

  /** Compare two keyed sections: `skipOnly(side)` says an only-a / only-b row cannot be trusted (that side's list was cut). */
  section(where: "query" | "header" | "cookie" | "body", rows: Row[], extra: Partial<CompareDifference> = {}, skip: { a?: boolean; b?: boolean } = {}): void {
    for (const r of rows) {
      const base = { where, name: r.name, ...extra };
      if (r.a !== undefined && r.b !== undefined) {
        const typed = r.a.type !== undefined && r.b.type !== undefined && r.a.type !== r.b.type;
        const eq = same(r.a.vals, r.b.vals);
        if (eq && !typed) {
          this.counts[where]++;
          continue;
        }
        this.differences.push({
          ...base,
          kind: typed ? "type" : "different",
          a: this.show(where, r.name, r.a),
          b: this.show(where, r.name, r.b),
          ...(typed ? { aType: r.a.type, bType: r.b.type } : {}),
        });
      } else if (r.a !== undefined) {
        if (skip.b === true) continue;
        this.differences.push({ ...base, kind: "only-a", a: this.show(where, r.name, r.a) });
      } else if (r.b !== undefined) {
        if (skip.a === true) continue;
        this.differences.push({ ...base, kind: "only-b", b: this.show(where, r.name, r.b) });
      }
    }
  }
}

/** The top-level fields of a parsed JSON body as text, for a JSON-against-form comparison. */
function topLevel(json: unknown): Fields {
  const m: Fields = new Map();
  if (typeof json === "object" && json !== null && !Array.isArray(json)) {
    for (const [k, v] of Object.entries(json)) m.set(k, { vals: [typeof v === "string" ? v : JSON.stringify(v)] });
  } else m.set("$", { vals: [JSON.stringify(json)] });
  return m;
}

function compareBodies(a: Parsed, b: Parsed, c: Collector): boolean {
  const ra = a.body.rep;
  const rb = b.body.rep;
  const dec: "a" | "b" | "both" | undefined = a.body.decodedBy !== null && b.body.decodedBy !== null ? "both" : a.body.decodedBy !== null ? "a" : b.body.decodedBy !== null ? "b" : undefined;
  const extra: Partial<CompareDifference> = dec === undefined ? {} : { decoded: dec };
  if (ra.kind === "none" && rb.kind === "none") return false;
  const one = (kind: CompareKind, side: "a" | "b", rep: BodyRep): void => {
    const desc = rep.kind === "none" ? null : rep.meta.ctype;
    c.differences.push({ where: "body", name: "(body)", kind, [side]: desc, ...extra });
  };
  if (ra.kind === "none") {
    one("only-b", "b", rb);
    return false;
  }
  if (rb.kind === "none") {
    one("only-a", "a", ra);
    return false;
  }
  if (ra.kind === "fields" && rb.kind === "fields") {
    if (ra.enc === rb.enc) {
      c.section("body", rowsOf(ra.fields, rb.fields), extra, { a: ra.truncated, b: rb.truncated });
      return ra.truncated || rb.truncated;
    }
    const jf = ra.enc === "json" ? ra : rb.enc === "json" ? rb : null;
    const ff = ra.enc === "form" ? ra : rb.enc === "form" ? rb : null;
    if (jf !== null && ff !== null) {
      c.differences.push({ where: "body", name: "(encoding)", kind: "different", a: ra.enc, b: rb.enc, ...extra });
      const ta = ra === jf ? topLevel(ra.json) : ra.fields;
      const tb = rb === jf ? topLevel(rb.json) : rb.fields;
      c.section("body", rowsOf(ta, tb), extra, { a: ra.truncated, b: rb.truncated });
      return ra.truncated || rb.truncated;
    }
  }
  // anything else: only the content type, the length and the hash
  const ma = ra.meta;
  const mb = rb.meta;
  const e = (name: string, x: string | number, y: string | number): void => {
    if (x !== y) c.differences.push({ where: "body", name, kind: "different", a: String(x), b: String(y), ...extra });
    else c.counts.body++;
  };
  e("(content-type)", ma.ctype, mb.ctype);
  e("(length)", ma.length, mb.length);
  e("(sha256)", ma.sha256, mb.sha256);
  return false;
}

const respOf = (r: RequestEvent): { status: number | null; mime: string | null } => ({ status: r.response?.status ?? null, mime: r.response?.mimeType ?? null });

function comparePair(a: Parsed, b: Parsed, red: AnalyzeRedactor, o: CompareOptions): { differences: CompareDifference[]; same: ComparePair["same"]; truncated: boolean; notes: string[] } {
  const c = new Collector(red, o.reveal === true);
  const d = c.differences;
  if (a.req.method !== b.req.method) d.push({ where: "method", name: "method", kind: "different", a: a.req.method, b: b.req.method });
  if (a.url !== null && b.url !== null) {
    if (a.url.protocol !== b.url.protocol) d.push({ where: "scheme", name: "scheme", kind: "different", a: a.url.protocol.replace(/:$/, ""), b: b.url.protocol.replace(/:$/, "") });
    if (a.url.host !== b.url.host) d.push({ where: "host", name: "host", kind: "different", a: a.url.host, b: b.url.host });
  }
  const n = Math.max(a.segments.length, b.segments.length);
  for (let i = 0; i < n; i++) {
    const x = a.segments[i];
    const y = b.segments[i];
    if (x === y) continue;
    if (x !== undefined && y !== undefined) d.push({ where: "path", name: String(i), kind: "different", a: x, b: y });
    else if (x !== undefined) d.push({ where: "path", name: String(i), kind: "only-a", a: x });
    else if (y !== undefined) d.push({ where: "path", name: String(i), kind: "only-b", b: y });
  }
  c.section("query", rowsOf(a.query, b.query));
  const skipHeader = (name: string): boolean => name === "cookie" || (o.allHeaders !== true && (TRANSPORT_HEADERS.has(name) || name.startsWith(":")));
  const keep = (m: Fields): Fields => new Map([...m].filter(([k]) => !skipHeader(k)));
  c.section("header", rowsOf(keep(a.headers), keep(b.headers)));
  c.section("cookie", rowsOf(a.cookies, b.cookies));
  const truncated = compareBodies(a, b, c);
  return { differences: d, same: { ...c.counts }, truncated, notes: [...a.body.notes, ...b.body.notes] };
}

// ------------------------------------------------------------ entry point

type Side = { reader: BundleReader; dir: string; parsed: Map<string, Parsed>; requests: RequestEvent[] };

function openSide(dir: string): Side {
  const reader = BundleReader.open(dir);
  return { reader, dir, parsed: new Map(), requests: reader.requests() };
}

function parsedOf(s: Side, r: RequestEvent): Parsed {
  let p = s.parsed.get(r.id);
  if (p === undefined) {
    p = parseRequest(s.reader, r);
    s.parsed.set(r.id, p);
  }
  return p;
}

/** Requests worth comparing: document / xhr / fetch; every request when the bundle has none of those (an external client's recording). */
function relevant(s: Side): RequestEvent[] {
  const typed = s.requests.filter((r) => COMPARED_TYPES.has(r.type));
  const via = s.reader.manifest["capture"];
  const recorded = typeof via === "object" && via !== null && "via" in via && via.via === "record";
  return recorded || typed.length === 0 ? s.requests : typed;
}

const showUrl = (red: AnalyzeRedactor, reveal: boolean, u: string): string => (reveal ? u : red.url(u));

export function compare(dirA: string, dirB: string, o: CompareOptions = {}): CompareResult {
  const A = openSide(dirA);
  const sameBundle = resolve(dirA) === resolve(dirB);
  const B = sameBundle ? A : openSide(dirB);
  const warnings: string[] = [];
  for (const [label, s] of [["a", A], ["b", B]] as const) if (!s.reader.isComplete()) warnings.push(`${label}: bundle is not finished`);
  if (sameBundle) warnings.splice(1);
  const red = new AnalyzeRedactor();
  const reveal = o.reveal === true;

  const find = (s: Side, id: string, which: string): RequestEvent => {
    const r = s.requests.find((x) => x.id === id);
    if (r === undefined) throw new TabcapError("not-found", `no request ${id} in ${s.dir}`, `Request ids are r-<seq>; list them with \`tabcap net list\` or \`tabcap analyze shape ${which === "a" ? "<a>" : "<b>"}\`.`);
    return r;
  };
  const targets = o.a !== undefined ? [find(A, o.a, "a")] : relevant(A);
  const fixedB = o.b !== undefined ? find(B, o.b, "b") : null;
  const candidatesB = relevant(B).filter((r) => r.response !== null && r.response.status !== null && !isPreflight(r));

  const pairs: ComparePair[] = [];
  for (const ra of targets) {
    const pa = parsedOf(A, ra);
    const side = (r: RequestEvent): CompareSide => ({ request: r.id, method: r.method, url: showUrl(red, reveal, r.url) });
    let chosen: RequestEvent | null = fixedB;
    let match: CompareMatch | null = null;
    let candidates: CompareCandidate[] = [];
    if (fixedB !== null) {
      match = { request: fixedB.id, score: null, why: ["--b"] };
    } else {
      const scored: { s: Scored; start: number }[] = [];
      B.requests.forEach((rb, i) => {
        if (!candidatesB.includes(rb)) return;
        if (sameBundle && rb.id === ra.id) return;
        const s = scorePair(pa, parsedOf(B, rb));
        if (s !== null) scored.push({ s, start: startOf(rb, i) });
      });
      // highest score; a tie goes to the one recorded later (the form the page ended up using)
      scored.sort((x, y) => y.s.score - x.s.score || y.start - x.start);
      const best = scored[0];
      if (best !== undefined) {
        chosen = best.s.p.req;
        match = { request: chosen.id, score: best.s.score, why: best.s.why };
        candidates = scored.slice(1, 1 + CANDIDATES_SHOWN).map((x) => ({ request: x.s.p.req.id, method: x.s.p.req.method, url: showUrl(red, reveal, x.s.p.req.url), score: x.s.score, why: x.s.why }));
      }
    }
    if (chosen === null) {
      pairs.push({ a: side(ra), b: null, match: null, candidates: [], differences: [], same: { query: 0, header: 0, cookie: 0, body: 0 }, responses: null, note: "no request in b to compare with (no document / xhr / fetch request with a response shares the method or the host)" });
      continue;
    }
    const r = comparePair(pa, parsedOf(B, chosen), red, o);
    pairs.push({
      a: side(ra),
      b: side(chosen),
      match,
      candidates,
      differences: r.differences,
      same: r.same,
      responses: { a: respOf(ra), b: respOf(chosen) },
      ...(r.truncated ? { truncated: true as const } : {}),
      ...(r.notes.length > 0 ? { notes: r.notes } : {}),
    });
  }
  return {
    schema: COMPARE_SCHEMA,
    bundles: bundleList([dirA, dirB]),
    allHeaders: o.allHeaders === true,
    pairs,
    summary: { pairs: pairs.length, matched: pairs.filter((p) => p.b !== null).length, differences: pairs.reduce((n, p) => n + p.differences.length, 0) },
    warnings,
  };
}

// ------------------------------------------------------------ text

const shown = (v: CompareValue | undefined): string => (v === undefined ? "" : JSON.stringify(v));

export function renderCompareText(r: CompareResult): string {
  const lines: string[] = [];
  lines.push(`compare ${r.bundles[0]?.dir ?? "a"} (a) with ${r.bundles[1]?.dir ?? "b"} (b): ${r.summary.pairs} request(s), ${r.summary.matched} matched, ${r.summary.differences} difference(s)`);
  for (const p of r.pairs) {
    lines.push("");
    lines.push(`a ${p.a.request} ${p.a.method} ${p.a.url}`);
    if (p.b === null || p.match === null) {
      lines.push(`  ${p.note ?? "no match"}`);
      continue;
    }
    lines.push(`b ${p.b.request} ${p.b.method} ${p.b.url}  match ${p.match.score === null ? "(--b)" : `score ${p.match.score}`} [${p.match.why.join(", ")}]`);
    for (const c of p.candidates) lines.push(`  also ${c.request} ${c.method} ${c.url} score ${c.score}`);
    for (const d of p.differences) {
      const types = d.kind === "type" ? ` (${d.aType} / ${d.bType})` : "";
      const dec = d.decoded === undefined ? "" : ` [decoded ${d.decoded}]`;
      lines.push(`  ${d.where} ${d.name}  ${d.kind}${d.a === undefined ? "" : `  a=${shown(d.a)}`}${d.b === undefined ? "" : `  b=${shown(d.b)}`}${types}${dec}`);
    }
    if (p.differences.length === 0) lines.push("  no differences");
    if (p.truncated === true) lines.push("  body compared up to its limit (truncated)");
    lines.push(`  same: query ${p.same.query}, header ${p.same.header}, cookie ${p.same.cookie}, body ${p.same.body}`);
    if (p.responses !== null) lines.push(`  responses: a ${p.responses.a.status ?? "-"} ${p.responses.a.mime ?? ""}; b ${p.responses.b.status ?? "-"} ${p.responses.b.mime ?? ""}`.trimEnd());
    for (const n of p.notes ?? []) lines.push(`  note: ${n}`);
  }
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  return lines.join("\n");
}
