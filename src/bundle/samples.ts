// `tabcap bundle export samples <bundle>… --cookie a[,b] --out <dir> [--document <substr>]`
// (1.3-E, docs/04 §62): paired samples of a challenge that a page script
// answers with a cookie. One round = the challenge document as the server sent
// it, the scripts that document ran (recorded script responses, plus the
// dynamic ones when the bundle has `script` events, docs/04 §60) and the
// cookie values the browser ended up sending. Offline, read-only on the
// bundles; nothing here parses, runs or compares a script.
//
// Round (docs/04 §62.1): a new value of one of the named cookies, first seen in
// the `cookie` header of a request. Its challenge page is the latest main
// document response on the same tab before that request (with --document: one
// whose URL contains the substring). New values that share a challenge page
// are one round (a server `set-cookie` on the challenge page and the cookie
// the script computed from it belong together). A new value with no earlier
// main document is not a round; the answer counts it in `unmatched`.
//
// Files under --out (0600, directories 0700; --out must be missing or empty):
//   index.json                       {schema, cookies, rounds: [...]}
//   <n>/challenge.<ext>              the document response body, as recorded
//   <n>/scripts/<k>-<name>-<sha8>.js script responses the document loaded, then dynamic scripts
//                                    (named by bundle/scripts.ts scriptFileName, docs/04 §60.1)
//   <n>/cookies.json                 {cookies: {name: {value, firstSentBy, source}}, sentNames}
//   <n>/meta.json                    where it all came from, hashes, the status after the challenge
// Values: the files hold the recorded values (the caller chose the directory,
// as with `net body --out`); the command's answer only has names, lengths and
// sha256. The store's known secrets are replaced in cookie values and text
// files (docs/04 §8.1); a file changed that way is marked `scrubbed`.
//
// Which scripts belong to a challenge page: those of its navigation epoch
// (docs/04 §4.1 `nav`: the root `nav` event whose loaderId is the document
// request's; script requests and `script` events carry that `nav`). No clocks
// are compared then. A bundle without those ids (imported HAR, a `record`
// bundle) falls back to the time window between the challenge request and the
// request that closes the round, on the same tab.
// Order inside a bundle: `ts` (the wall clock of the request's start), then
// `seq`. Bundles are read in order of their `created`.
// Oracle: test/unit/samples.test.ts builds bundles with planted rounds and
// compares the files with the planted bytes; docs/05 s88 on the range.
// Reproduce: bun test test/unit/samples.test.ts

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { cookiePairs, headerValues } from "../analyze/diff.ts";
import { setCookiePairs } from "../analyze/deps.ts";
import { utf8 } from "../analyze/decoders.ts";
import { TabcapError } from "../shared/envelope.ts";
import { sha256Hex } from "../shared/ids.ts";
import { isRecord, str } from "../shared/json.ts";
import { tsToIso } from "../shared/time.ts";
import { writeFileAtomic } from "./manifest.ts";
import type { BundleReader } from "./reader.ts";
import { scriptFileName } from "./scripts.ts";
import type { RawEvent, RequestEvent } from "./types.ts";

export const SAMPLE_SCHEMA = "tabcap-sample/0";
export const SAMPLES_INDEX_SCHEMA = "tabcap-samples/0";
const COOKIE_NAME = /^[^\s=;,]{1,256}$/;

export type SampleBundle = { dir: string; reader: Pick<BundleReader, "manifest" | "requests" | "byKind" | "readBlob"> };

export type SamplesOptions = {
  out: string;
  /** Cookie names whose new values start a round. */
  cookies: readonly string[];
  /** Only challenge documents whose URL contains this. */
  document?: string;
  /** The store's known-secret replacement (identity without a store). */
  scrub?: (s: string) => string;
};

export type CookieSource = { kind: "set-cookie"; request: string } | { kind: "script" };

/** One cookie of a round as the answer and index.json show it: never the value. */
export type CookieSummary = { length: number; sha256: string; firstSentBy: string; source: CookieSource };

export type RoundSummary = {
  round: number;
  dir: string;
  bundle: string;
  tab: string | null;
  document: { request: string; url: string; status: number | null; at: string };
  after: { request: string; status: number | null };
  scripts: number;
  dynamicScripts: number | "not-recorded";
  cookies: Record<string, CookieSummary>;
};

export type SamplesResult = {
  out: string;
  rounds: number;
  index: string;
  files: number;
  cookies: string[];
  list: RoundSummary[];
  /** New cookie values that had no earlier main document on their tab. */
  unmatched: number;
  note?: string;
  warnings: string[];
};

/** `--cookie a,b` (repeatable): the names, in order, without duplicates. */
export function parseCookieNames(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const raw of v.split(",")) {
      const name = raw.trim();
      if (name === "") continue;
      if (!COOKIE_NAME.test(name)) throw new TabcapError("usage", `--cookie: not a cookie name: ${JSON.stringify(name)}`, "Pass cookie names separated by commas, e.g. --cookie token,sid.");
      if (!out.includes(name)) out.push(name);
    }
  }
  if (out.length === 0) throw new TabcapError("usage", "missing --cookie <name>[,<name>…]", "Name the cookie(s) the page computes; `tabcap net show r-N` lists the cookies a request sent.");
  return out;
}

function challengeExt(mime: string | null): string {
  const m = (mime ?? "").toLowerCase();
  if (m === "text/html" || m === "application/xhtml+xml") return "html";
  if (m === "application/json") return "json";
  if (m.startsWith("text/")) return "txt";
  return "bin";
}

function ensureEmptyDir(dir: string): void {
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory()) throw new TabcapError("usage", `--out is not a directory: ${dir}`, "Pass a new or empty directory.");
    if (readdirSync(dir).length > 0) throw new TabcapError("conflict", `--out directory is not empty: ${dir}`, "Pass a new or empty directory; samples are never written over earlier files.");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

const byStart = (a: RequestEvent, b: RequestEvent): number => a.ts - b.ts || a.seq - b.seq;

/** The request's cookies by name (the last one wins when a name repeats). */
function sentCookies(r: RequestEvent): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of headerValues(r.request.headers, "cookie")) for (const [k, v] of cookiePairs(h)) out.set(k, v);
  return out;
}

/** Main documents: `document` requests whose loader is a root navigation's; every document when the bundle cannot tell (no CDP ids). */
function mainDocuments(requests: readonly RequestEvent[], navs: readonly RawEvent[]): RequestEvent[] {
  const docs = requests.filter((r) => r.type === "document" && r.response !== null && r.response.status !== null);
  const rootLoaders = new Set<string>();
  for (const n of navs) {
    const loader = n["loaderId"];
    if (n["frame"] === "root" && typeof loader === "string" && loader !== "") rootLoaders.add(loader);
  }
  const known = docs.filter((r) => r.cdp !== null && r.cdp.loaderId !== null && rootLoaders.has(r.cdp.loaderId));
  return known.length > 0 ? known : docs;
}

type Dynamic = { tab: string | null; ts: number; seq: number; nav: string | null; url: string; blob: string; dynamic: boolean };

/** The navigation epoch a main document started: the root `nav` event of its tab with its loaderId; null when the bundle cannot tell. */
function epochOf(doc: RequestEvent, navs: readonly RawEvent[]): string | null {
  const loader = doc.cdp?.loaderId ?? null;
  if (loader === null || loader === "") return null;
  for (const n of navs) if (n.tab === doc.tab && n["frame"] === "root" && n["loaderId"] === loader && typeof n["nav"] === "string") return n["nav"];
  return null;
}

/** `script` events (docs/04 §60.2) with a source blob; anything malformed is left out. */
function scriptSources(events: readonly RawEvent[]): Dynamic[] {
  const out: Dynamic[] = [];
  for (const e of events) {
    const blob = e["blob"];
    if (typeof blob !== "string" || blob === "") continue;
    out.push({ tab: e.tab, ts: e.ts, seq: e.seq, nav: str(e, "nav"), url: str(e, "url") ?? "", blob, dynamic: e["dynamic"] === true });
  }
  return out;
}

type NewValue = { name: string; value: string; first: RequestEvent };
type Round = { bundle: SampleBundle; doc: RequestEvent; values: NewValue[] };

function roundsOf(b: SampleBundle, o: SamplesOptions, requests: RequestEvent[], unmatched: { n: number; sentAny: boolean }): Round[] {
  const docs = mainDocuments(requests, b.reader.byKind("nav")).filter((d) => o.document === undefined || d.url.includes(o.document));
  const seen = new Map<string, Set<string>>();
  const byDoc = new Map<string, Round>();
  for (const r of requests) {
    const sent = sentCookies(r);
    for (const name of o.cookies) {
      const value = sent.get(name);
      if (value === undefined) continue;
      unmatched.sentAny = true;
      let values = seen.get(name);
      if (values === undefined) seen.set(name, (values = new Set()));
      if (values.has(value)) continue;
      values.add(value);
      let doc: RequestEvent | null = null;
      for (const d of docs) if (d.tab === r.tab && d.id !== r.id && byStart(d, r) < 0) doc = d;
      if (doc === null) {
        unmatched.n++;
        continue;
      }
      let round = byDoc.get(doc.id);
      if (round === undefined) byDoc.set(doc.id, (round = { bundle: b, doc, values: [] }));
      // One value per name and round: the first new one after the challenge page.
      if (!round.values.some((v) => v.name === name)) round.values.push({ name, value, first: r });
    }
  }
  return [...byDoc.values()].sort((x, y) => byStart(x.doc, y.doc));
}

class Out {
  files = 0;
  constructor(private readonly root: string) {}
  write(rel: string, data: string | Uint8Array): void {
    const abs = join(this.root, rel);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    writeFileAtomic(abs, data, 0o600);
    this.files++;
  }
}

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

/** The bytes to write: text goes through the secret replacement; `scrubbed` says it changed something. */
function scrubBytes(bytes: Uint8Array, scrub: (s: string) => string): { bytes: Uint8Array; scrubbed: boolean } {
  const text = utf8(bytes);
  if (text === null) return { bytes, scrubbed: false };
  const clean = scrub(text);
  return clean === text ? { bytes, scrubbed: false } : { bytes: new TextEncoder().encode(clean), scrubbed: true };
}

export function exportSamples(bundles: readonly SampleBundle[], o: SamplesOptions): SamplesResult {
  if (bundles.length === 0) throw new TabcapError("usage", "missing <bundle>", "Pass at least one bundle directory.");
  const dirs = new Set<string>();
  for (const b of bundles) {
    if (dirs.has(b.dir)) throw new TabcapError("usage", `the same bundle is listed twice: ${b.dir}`, "List each bundle once.");
    dirs.add(b.dir);
  }
  const scrub = o.scrub ?? ((s: string) => s);
  const warnings: string[] = [];
  const ordered = [...bundles].sort((a, b) => a.reader.manifest.created - b.reader.manifest.created);
  const unmatched = { n: 0, sentAny: false };
  const rounds: { round: Round; requests: RequestEvent[]; scriptEvents: RawEvent[]; navs: RawEvent[] }[] = [];
  for (const b of ordered) {
    const requests = b.reader.requests().sort(byStart);
    const scriptEvents = b.reader.byKind("script");
    const navs = b.reader.byKind("nav");
    for (const round of roundsOf(b, o, requests, unmatched)) rounds.push({ round, requests, scriptEvents, navs });
  }

  ensureEmptyDir(o.out);
  const out = new Out(o.out);
  const list: RoundSummary[] = [];
  rounds.forEach(({ round, requests, scriptEvents, navs }, i) => {
    const n = i + 1;
    const { doc, bundle } = round;
    const dir = String(n);
    // The request that closes the round: the last of the first senders.
    const after = round.values.map((v) => v.first).sort(byStart)[round.values.length - 1] ?? doc;
    const epoch = epochOf(doc, navs);
    const inWindow = (tab: string | null, ts: number, seq: number): boolean => tab === doc.tab && (ts - doc.ts || seq - doc.seq) > 0 && (ts - after.ts || seq - after.seq) < 0;
    /** Does an event of `tab` with this `nav` / start belong to the challenge document? */
    const ofDoc = (tab: string | null, nav: string | null, ts: number, seq: number): boolean => (epoch === null ? inWindow(tab, ts, seq) : tab === doc.tab && nav === epoch);

    // challenge page
    const resp = doc.response;
    let challenge: Record<string, unknown> = { file: null, sha256: null, bodyMissing: resp?.bodyMissing?.reason ?? resp?.bodySkipped ?? "not-recorded" };
    if (resp !== null && resp.body !== null) {
      const raw = bundle.reader.readBlob(resp.body.blob);
      if (raw === null) challenge = { file: null, sha256: null, bodyMissing: "blob-missing" };
      else {
        const { bytes, scrubbed } = scrubBytes(raw, scrub);
        const file = `challenge.${challengeExt(resp.mimeType)}`;
        out.write(join(dir, file), bytes);
        challenge = { file, sha256: sha256Hex(bytes), ...(scrubbed ? { scrubbed: true } : {}), ...(resp.body.truncated ? { truncated: true } : {}) };
      }
    }

    // scripts: recorded script responses of the document, then the dynamic ones
    const scripts: Record<string, unknown>[] = [];
    let k = 0;
    const addScript = (bytesIn: Uint8Array, url: string, more: Record<string, unknown>): void => {
      const { bytes, scrubbed } = scrubBytes(bytesIn, scrub);
      const hex = sha256Hex(bytes);
      const file = join("scripts", scriptFileName(++k, url, hex));
      out.write(join(dir, file), bytes);
      scripts.push({ ...more, url, file, sha256: hex, ...(scrubbed ? { scrubbed: true } : {}) });
    };
    let loaded = 0;
    const sources = scriptSources(scriptEvents).filter((s) => ofDoc(s.tab, s.nav, s.ts, s.seq));
    for (const r of requests) {
      if (r.type !== "script" || !ofDoc(r.tab, r.nav, r.ts, r.seq)) continue;
      const body = r.response?.body ?? null;
      const bytes = body === null ? null : bundle.reader.readBlob(body.blob);
      if (bytes === null) {
        const bodyMissing = r.response?.bodyMissing?.reason ?? r.response?.bodySkipped ?? "not-recorded";
        // A page that navigates away as soon as its script ran can leave the response without a
        // body (`navigated`); the debugger read the same script: take its source from the `script` event.
        let parsed: Uint8Array | null = null;
        for (const s of sources) if (parsed === null && !s.dynamic && s.url === r.url) parsed = bundle.reader.readBlob(s.blob);
        if (parsed === null) {
          scripts.push({ request: r.id, url: r.url, dynamic: false, file: null, sha256: null, bodyMissing });
          continue;
        }
        loaded++;
        addScript(parsed, r.url, { request: r.id, dynamic: false, from: "script-event", bodyMissing });
        continue;
      }
      loaded++;
      addScript(bytes, r.url, { request: r.id, dynamic: false });
    }
    let dynamic: number | "not-recorded" = "not-recorded";
    if (scriptEvents.length > 0) {
      dynamic = 0;
      const seenBlobs = new Set<string>();
      for (const s of sources) {
        if (!s.dynamic || seenBlobs.has(s.blob)) continue;
        const bytes = bundle.reader.readBlob(s.blob);
        if (bytes === null) continue;
        seenBlobs.add(s.blob);
        dynamic++;
        addScript(bytes, s.url, { request: null, dynamic: true });
      }
    }

    // cookies
    const cookieFile: Record<string, unknown> = {};
    const cookieSummary: Record<string, CookieSummary> = {};
    for (const v of round.values) {
      let source: CookieSource = { kind: "script" };
      for (const r of requests) {
        if (byStart(r, v.first) >= 0) break;
        if (setCookiePairs(r).some((p) => p.name === v.name && p.value === v.value)) source = { kind: "set-cookie", request: r.id };
      }
      const value = scrub(v.value);
      cookieFile[v.name] = { value, firstSentBy: v.first.id, source };
      cookieSummary[v.name] = { length: value.length, sha256: sha256Hex(value), firstSentBy: v.first.id, source };
    }
    out.write(join(dir, "cookies.json"), json({ cookies: cookieFile, sentBy: after.id, sentNames: [...sentCookies(after).keys()] }));

    const ua = headerValues(doc.request.headers, "user-agent")[0] ?? null;
    const browser = bundle.reader.manifest.producer.browser;
    const manifestUa = isRecord(browser) && typeof browser["userAgent"] === "string" ? browser["userAgent"] : null;
    const summary: RoundSummary = {
      round: n,
      dir,
      bundle: bundle.dir,
      tab: doc.tab,
      document: { request: doc.id, url: doc.url, status: resp?.status ?? null, at: tsToIso(doc.ts) },
      after: { request: after.id, status: after.response?.status ?? null },
      scripts: loaded,
      dynamicScripts: dynamic,
      cookies: cookieSummary,
    };
    out.write(
      join(dir, "meta.json"),
      json({
        schema: SAMPLE_SCHEMA,
        round: n,
        bundle: bundle.dir,
        bundleId: bundle.reader.manifest.id,
        tab: doc.tab,
        nav: epoch,
        document: { ...summary.document, ...challenge },
        userAgent: ua ?? manifestUa,
        scripts,
        dynamicScripts: dynamic,
        after: { ...summary.after, url: after.url },
        cookies: cookieSummary,
      }),
    );
    list.push(summary);
  });

  out.write("index.json", json({ schema: SAMPLES_INDEX_SCHEMA, cookies: [...o.cookies], rounds: list }));
  let note: string | undefined;
  if (list.length === 0) {
    note = !unmatched.sentAny
      ? `no recorded request sent a cookie named ${o.cookies.join(" / ")}`
      : `requests sent ${o.cookies.join(" / ")}, but no earlier main document was recorded on their tab${o.document === undefined ? "" : ` with ${JSON.stringify(o.document)} in its URL`} (start the recording before the navigation)`;
  }
  if (unmatched.n > 0 && list.length > 0) warnings.push(`${unmatched.n} new cookie value(s) had no earlier main document on their tab and are in no round`);
  return { out: o.out, rounds: list.length, index: join(o.out, "index.json"), files: out.files, cookies: [...o.cookies], list, unmatched: unmatched.n, ...(note === undefined ? {} : { note }), warnings };
}
