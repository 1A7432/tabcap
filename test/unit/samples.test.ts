// `bundle export samples` (1.3-E, src/bundle/samples.ts, docs/04 §62, docs/05 s88).
// Oracle: the bundles are built here with planted rounds (challenge page
// bytes, outer script bytes, cookie values); every expected value below is one
// of those planted constants, never the exporter's own output.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BundleReader } from "../../src/bundle/reader.ts";
import { exportSamples, parseCookieNames, type SampleBundle, type SamplesResult } from "../../src/bundle/samples.ts";
import { scriptFileName } from "../../src/bundle/scripts.ts";
import { TabcapError } from "../../src/shared/envelope.ts";
import { sha256Hex } from "../../src/shared/ids.ts";
import { isRecord } from "../../src/shared/json.ts";
import { buildBundle, idOf, tmp, type Build } from "./_analyze.ts";

const O = "http://127.0.0.1:4310";
const C = 1765900000000;
const CH1 = "<html><meta content='m-one'><script src='/s88/outer.js'></script></html>";
const CH2 = "<html><meta content='m-two'><script src='/s88/outer.js'></script></html>";
const CH3 = "<html><meta content='m-three'></html>";
const OUT1 = "/* outer one */ eval('1')";
const OUT2 = "/* outer two */ eval('2')";
const INNER1 = "window.__inner = function(){ return 'one' }";
const LATE = "/* parsed after the reload */";
const S1 = "srv-0000000000000001";
const S2 = "srv-0000000000000002";
const S3 = "srv-0000000000000003";
const T1 = "tok-aaaaaaaaaaaaaaaaaaaa";
const T2 = "tok-bbbbbbbbbbbbbbbbbbbb";
const T3 = "tok-cccccccccccccccccccc";

let root = "";
let b1 = "";
let b2 = "";
let bNoDoc = "";
const ids: Record<string, string> = {};

const open = (...dirs: string[]): SampleBundle[] => dirs.map((dir) => ({ dir, reader: BundleReader.open(dir) }));
const read = (...p: string[]): string => readFileSync(join(...p), "utf8");
const readJson = (...p: string[]): Record<string, unknown> => {
  const v: unknown = JSON.parse(read(...p));
  if (!isRecord(v)) throw new Error("not an object");
  return v;
};
const child = (o: Record<string, unknown>, k: string): Record<string, unknown> => {
  const v = o[k];
  if (!isRecord(v)) throw new Error(`${k} is not an object`);
  return v;
};
const outDir = (name: string): string => join(root, name);

async function script(b: Build, ts: number, text: string, dynamic: boolean, url = ""): Promise<void> {
  const put = await b.w.putBlob(text);
  if (put.outcome !== "stored") throw new Error("script blob not stored");
  b.w.append({ actor: "system", tab: "t1", cmd: null, ts, mono: null, kind: "script", frame: "root", context: "page", scriptId: String(ts), url, dynamic, parsedBy: null, language: "js", length: text.length, sha256: sha256Hex(text), blob: put.ref, truncated: false });
}

/** One round as the range's s88 plays it: 412 challenge page, outer script, reload with the computed cookie. */
async function round(b: Build, key: string, at: number, page: string, outer: string, s: string, t: string, before: string): Promise<void> {
  ids[`${key}.doc`] = idOf(await b.request({ url: `${O}/s88/`, type: "document", status: 412, mime: "text/html", body: page, reqHeaders: before === "" ? {} : { cookie: before }, respHeaders: { "set-cookie": `s88s=${s}; Path=/` }, ts: at }));
  const old = before.split("; ").find((p) => p.startsWith("s88t="));
  ids[`${key}.outer`] = idOf(await b.request({ url: `${O}/s88/outer.js`, type: "script", mime: "text/javascript", body: outer, reqHeaders: { cookie: [`s88s=${s}`, ...(old === undefined ? [] : [old])].join("; ") }, ts: at + 10 }));
  ids[`${key}.after`] = idOf(await b.request({ url: `${O}/s88/`, type: "document", status: 200, mime: "text/html", body: "<html>ok</html>", reqHeaders: { cookie: `s88s=${s}; s88t=${t}`, "user-agent": "UA-test/1" }, ts: at + 20 }));
}

beforeAll(async () => {
  root = tmp("tabcap-samples-");
  b1 = await buildBundle(join(root, "b1"), { name: "one", created: C, seed: 1 }, async (b) => {
    await round(b, "r1", C + 1000, CH1, OUT1, S1, T1, "");
    await script(b, C + 1012, INNER1, true);
    await script(b, C + 1013, OUT1, false, `${O}/s88/outer.js`); // not dynamic: the response is already there
    await script(b, C + 1030, LATE, true); // after the reload: not this round's
    ids["r1.api"] = idOf(await b.request({ url: `${O}/s88/api`, reqHeaders: { cookie: `s88s=${S1}; s88t=${T1}` }, body: "{}", mime: "application/json", ts: C + 1040 }));
    await round(b, "r2", C + 5000, CH2, OUT2, S2, T2, `s88s=${S1}; s88t=${T1}`);
  });
  // created later, listed first below: rounds are numbered by the bundles' `created`
  b2 = await buildBundle(join(root, "b2"), { name: "two", created: C + 100_000, seed: 2 }, async (b) => {
    await round(b, "r3", C + 101_000, CH3, OUT1, S3, T3, "");
  });
  bNoDoc = await buildBundle(join(root, "b3"), { name: "three", created: C + 200_000, seed: 3 }, async (b) => {
    await b.request({ url: `${O}/s88/api`, reqHeaders: { cookie: `s88t=${T1}` }, body: "{}", mime: "application/json", ts: C + 201_000 });
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("bundle export samples (docs/04 §62)", () => {
  let res: SamplesResult;
  let out = "";

  beforeAll(() => {
    out = outDir("out-all");
    res = exportSamples(open(b2, b1), { out, cookies: ["s88t", "s88s"] });
  });

  test("three rounds across two bundles, numbered by the bundles' created time", () => {
    expect(res.rounds).toBe(3);
    expect(res.list.map((r) => r.bundle)).toEqual([b1, b1, b2]);
    expect(res.list.map((r) => r.document.request)).toEqual([ids["r1.doc"] ?? "", ids["r2.doc"] ?? "", ids["r3.doc"] ?? ""]);
    expect(res.unmatched).toBe(0);
    expect(res.note).toBeUndefined();
    const index = readJson(out, "index.json");
    expect(index["schema"]).toBe("tabcap-samples/0");
    expect(index["cookies"]).toEqual(["s88t", "s88s"]);
    expect(Array.isArray(index["rounds"]) ? index["rounds"].length : -1).toBe(3);
  });

  test("the challenge page and the outer script are the planted bytes", () => {
    expect(read(out, "1", "challenge.html")).toBe(CH1);
    expect(read(out, "2", "challenge.html")).toBe(CH2);
    expect(read(out, "3", "challenge.html")).toBe(CH3);
    const meta = readJson(out, "1", "meta.json");
    expect(child(meta, "document")["sha256"]).toBe(sha256Hex(CH1));
    expect(child(meta, "document")["status"]).toBe(412);
    expect(child(meta, "after")["status"]).toBe(200);
    expect(child(meta, "after")["request"]).toBe(ids["r1.after"] ?? "");
    expect(meta["userAgent"]).toBeNull(); // the challenge request carried none and the manifest names no browser
    const files = readdirSync(join(out, "2", "scripts"));
    expect(files).toEqual([scriptFileName(1, `${O}/s88/outer.js`, sha256Hex(OUT2))]);
    expect(read(out, "2", "scripts", files[0] ?? "")).toBe(OUT2);
  });

  test("dynamic scripts of the round's window are added; later and non-dynamic ones are not", () => {
    const files = readdirSync(join(out, "1", "scripts")).sort();
    expect(files).toEqual([scriptFileName(1, `${O}/s88/outer.js`, sha256Hex(OUT1)), scriptFileName(2, "", sha256Hex(INNER1))]);
    expect(read(out, "1", "scripts", files[1] ?? "")).toBe(INNER1);
    expect(res.list[0]?.dynamicScripts).toBe(1);
    expect(res.list[0]?.scripts).toBe(1);
    // round 2 is in the same bundle (it has script events) but none fall into its window
    expect(res.list[1]?.dynamicScripts).toBe(0);
    // b2 has no script events at all
    expect(res.list[2]?.dynamicScripts).toBe("not-recorded");
    expect(readJson(out, "3", "meta.json")["dynamicScripts"]).toBe("not-recorded");
    for (const n of ["1", "2", "3"]) for (const f of readdirSync(join(out, n, "scripts"))) expect(read(out, n, "scripts", f)).not.toBe(LATE);
  });

  test("cookies.json: the values, who sent them first, server-set or script-made", () => {
    const c1 = child(readJson(out, "1", "cookies.json"), "cookies");
    expect(child(c1, "s88t")).toEqual({ value: T1, firstSentBy: ids["r1.after"] ?? "", source: { kind: "script" } });
    expect(child(c1, "s88s")).toEqual({ value: S1, firstSentBy: ids["r1.outer"] ?? "", source: { kind: "set-cookie", request: ids["r1.doc"] ?? "" } });
    const f2 = readJson(out, "2", "cookies.json");
    expect(child(child(f2, "cookies"), "s88t")["value"]).toBe(T2);
    expect(child(child(f2, "cookies"), "s88s")["value"]).toBe(S2);
    expect(f2["sentNames"]).toEqual(["s88s", "s88t"]);
    expect(f2["sentBy"]).toBe(ids["r2.after"] ?? "");
  });

  test("the answer and index.json carry no cookie value", () => {
    const text = JSON.stringify(res) + read(out, "index.json");
    for (const v of [T1, T2, T3, S1, S2, S3]) expect(text).not.toContain(v);
    expect(res.list[0]?.cookies["s88t"]).toEqual({ length: T1.length, sha256: sha256Hex(T1), firstSentBy: ids["r1.after"] ?? "", source: { kind: "script" } });
  });

  test("--document keeps only challenge pages whose URL contains it", () => {
    const hit = exportSamples(open(b1), { out: outDir("out-doc-hit"), cookies: ["s88t"], document: "/s88/" });
    expect(hit.rounds).toBe(2);
    const miss = exportSamples(open(b1), { out: outDir("out-doc-miss"), cookies: ["s88t"], document: "/elsewhere" });
    expect(miss.rounds).toBe(0);
    expect(miss.unmatched).toBe(2);
    expect(miss.note).toContain("/elsewhere");
  });

  test("no round: a note says which step did not match", () => {
    const none = exportSamples(open(b1), { out: outDir("out-none"), cookies: ["nosuch"] });
    expect(none.rounds).toBe(0);
    expect(none.note).toContain("no recorded request sent a cookie named nosuch");
    expect(existsSync(join(outDir("out-none"), "index.json"))).toBe(true);
    const noDoc = exportSamples(open(bNoDoc), { out: outDir("out-nodoc"), cookies: ["s88t"] });
    expect(noDoc.rounds).toBe(0);
    expect(noDoc.unmatched).toBe(1);
    expect(noDoc.note).toContain("no earlier main document");
  });

  test("the store's known secrets are replaced in cookie values and text files", () => {
    const o = outDir("out-scrub");
    const r = exportSamples(open(b2), { out: o, cookies: ["s88t"], scrub: (s) => s.split(T3).join("<secret:x.y>").split("m-three").join("<secret:x.z>") });
    expect(child(child(readJson(o, "1", "cookies.json"), "cookies"), "s88t")["value"]).toBe("<secret:x.y>");
    expect(read(o, "1", "challenge.html")).toBe(CH3.replace("m-three", "<secret:x.z>"));
    expect(child(readJson(o, "1", "meta.json"), "document")["scrubbed"]).toBe(true);
    expect(r.list[0]?.cookies["s88t"]?.length).toBe("<secret:x.y>".length);
  });

  test("refusals: a non-empty --out, the same bundle twice", () => {
    const o = outDir("out-busy");
    mkdirSync(o);
    writeFileSync(join(o, "keep.txt"), "x");
    const code = (f: () => unknown): string => {
      try {
        f();
      } catch (e) {
        return e instanceof TabcapError ? e.code : "other";
      }
      return "none";
    };
    expect(code(() => exportSamples(open(b1), { out: o, cookies: ["s88t"] }))).toBe("conflict");
    expect(readdirSync(o)).toEqual(["keep.txt"]);
    expect(code(() => exportSamples(open(b1, b1), { out: outDir("out-twice"), cookies: ["s88t"] }))).toBe("usage");
    expect(existsSync(outDir("out-twice"))).toBe(false);
  });
});

describe("bundle export samples: scripts by navigation epoch", () => {
  // A recorded bundle has CDP ids: the challenge document's loaderId names a root `nav` event, and the
  // scripts of that document carry its `nav`. The clocks below are deliberately misleading: the eval'd
  // script is stamped after the reload started, and a script of the next document before it.
  const INNER = "window.__epochInner = 1";
  const NEXT = "/* the reloaded document's own inline script */";
  const OUTER = "/* epoch outer */";
  let dir = "";
  let navOfChallenge = "";

  beforeAll(async () => {
    dir = await buildBundle(join(root, "b-epoch"), { name: "epoch", created: C + 300_000, seed: 4 }, async (b) => {
      const at = C + 301_000;
      const env = { actor: "system" as const, tab: "t1", cmd: null, mono: null, kind: "nav", frame: "root", from: null, type: "navigation", loadEvent: null };
      const cdp = (loaderId: string) => ({ cdp: { requestId: loaderId, loaderId, frameId: "F", sessionId: null } });
      const dyn = async (ts: number, text: string, nav: string): Promise<void> => {
        const put = await b.w.putBlob(text);
        if (put.outcome !== "stored") throw new Error("script blob not stored");
        b.w.append({ actor: "system", tab: "t1", cmd: null, ts, mono: null, kind: "script", nav, url: "", dynamic: true, blob: put.ref });
      };
      await b.request({ url: `${O}/s88/`, type: "document", status: 412, mime: "text/html", body: CH1, respHeaders: { "set-cookie": `s88s=${S1}` }, ts: at, extra: cdp("L-challenge") });
      const n1 = b.w.append((seq) => ({ ...env, ts: at + 1, nav: `n-${seq}`, url: `${O}/s88/`, loaderId: "L-challenge" }));
      navOfChallenge = String(n1["nav"]);
      await b.request({ url: `${O}/s88/outer.js`, type: "script", mime: "text/javascript", body: OUTER, reqHeaders: { cookie: `s88s=${S1}` }, ts: at + 5, extra: { nav: navOfChallenge } });
      await b.request({ url: `${O}/s88/`, type: "document", status: 200, mime: "text/html", body: "<html>ok</html>", reqHeaders: { cookie: `s88s=${S1}; s88t=${T1}` }, ts: at + 20, extra: { ...cdp("L-after"), nav: navOfChallenge } });
      const n2 = b.w.append((seq) => ({ ...env, ts: at + 25, nav: `n-${seq}`, url: `${O}/s88/`, loaderId: "L-after" }));
      await dyn(at + 30, INNER, navOfChallenge); // handled late, still the challenge document's
      await dyn(at + 10, NEXT, String(n2["nav"])); // inside the time window, but another document's
    });
  });

  test("the epoch decides, not the clock", () => {
    const o = outDir("out-epoch");
    const r = exportSamples(open(dir), { out: o, cookies: ["s88t"] });
    expect(r.rounds).toBe(1);
    expect(readJson(o, "1", "meta.json")["nav"]).toBe(navOfChallenge);
    const files = readdirSync(join(o, "1", "scripts")).sort();
    expect(files).toEqual([scriptFileName(1, `${O}/s88/outer.js`, sha256Hex(OUTER)), scriptFileName(2, "", sha256Hex(INNER))]);
    expect(read(o, "1", "scripts", files[1] ?? "")).toBe(INNER);
    expect(r.list[0]?.dynamicScripts).toBe(1);
  });
});

describe("bundle export samples: a script response without its body", () => {
  // Measured on s88: a page that reloads as soon as its script ran can leave that script's response
  // without a body (bodyMissing "navigated"). With `scripts start` on, the `script` event has the source.
  const OUTER = "/* the outer script, as the debugger read it */";
  const build = (name: string, seed: number, withEvent: boolean): Promise<string> =>
    buildBundle(join(root, name), { name, created: C + 400_000 + seed, seed }, async (b) => {
      const at = C + 401_000;
      await b.request({ url: `${O}/s88/`, type: "document", status: 412, mime: "text/html", body: CH1, ts: at });
      await b.request({ url: `${O}/s88/outer.js`, type: "script", mime: "text/javascript", bodyMissing: "navigated", ts: at + 5 });
      if (withEvent) await script(b, at + 6, OUTER, false, `${O}/s88/outer.js`);
      await b.request({ url: `${O}/s88/`, type: "document", status: 200, mime: "text/html", body: "<html>ok</html>", reqHeaders: { cookie: `s88t=${T1}` }, ts: at + 20 });
    });

  test("the script event's source stands in, and meta.json says so", async () => {
    const o = outDir("out-missing-a");
    const r = exportSamples(open(await build("b-missing-a", 5, true)), { out: o, cookies: ["s88t"] });
    expect(r.list[0]?.scripts).toBe(1);
    const files = readdirSync(join(o, "1", "scripts"));
    expect(files).toEqual([scriptFileName(1, `${O}/s88/outer.js`, sha256Hex(OUTER))]);
    expect(read(o, "1", "scripts", files[0] ?? "")).toBe(OUTER);
    const listed = readJson(o, "1", "meta.json")["scripts"];
    const first = Array.isArray(listed) && isRecord(listed[0]) ? listed[0] : {};
    expect(first["from"]).toBe("script-event");
    expect(first["bodyMissing"]).toBe("navigated");
    expect(r.list[0]?.dynamicScripts).toBe(0);
  });

  test("without a script event the row stays, with no file", async () => {
    const o = outDir("out-missing-b");
    const r = exportSamples(open(await build("b-missing-b", 6, false)), { out: o, cookies: ["s88t"] });
    expect(r.list[0]?.scripts).toBe(0);
    expect(existsSync(join(o, "1", "scripts"))).toBe(false);
    const listed = readJson(o, "1", "meta.json")["scripts"];
    const first = Array.isArray(listed) && isRecord(listed[0]) ? listed[0] : {};
    expect(first["file"]).toBeNull();
    expect(first["bodyMissing"]).toBe("navigated");
  });
});

describe("samples helpers", () => {
  test("parseCookieNames: commas, repeats, order, refusals", () => {
    expect(parseCookieNames(["a,b", " c ", "a"])).toEqual(["a", "b", "c"]);
    expect(() => parseCookieNames([])).toThrow(TabcapError);
    expect(() => parseCookieNames([","])).toThrow(TabcapError);
    expect(() => parseCookieNames(["a=b"])).toThrow(TabcapError);
    expect(() => parseCookieNames(["a b"])).toThrow(TabcapError);
  });
});
