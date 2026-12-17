// analyze compare (docs/04 §58, docs/05 s84). Synthetic bundles whose requests
// differ in known, hand-listed ways; every expected row below comes from how
// the fixtures were built (path, query, header, cookie, body), never from the
// command's own output. Multipart bodies are hand-assembled bytes.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compare, renderCompareText, type CompareDifference, type CompareResult } from "../../src/analyze/compare.ts";
import { run } from "../../src/cli/main.ts";
import { buildBundle, tmp, type ReqSpec } from "./_analyze.ts";

const T = 1760500100000;
const ORIGIN = "http://127.0.0.1:4310";
const JSON_CT = { "content-type": "application/json" };

async function bundle(name: string, reqs: Omit<ReqSpec, "ts">[], opts: { seed?: number; withBlob?: (put: (data: string) => Promise<string>) => Promise<Partial<ReqSpec>[]> } = {}): Promise<string> {
  return buildBundle(tmp(`tabcap-cmp-${name}-`), { name, created: T, seed: opts.seed ?? 7 }, async (b) => {
    for (const [i, r] of reqs.entries()) await b.request({ mime: "application/json", body: "{}", ...r, ts: T + 1000 + i * 100 });
  });
}

const rows = (r: CompareResult, i = 0): CompareDifference[] => r.pairs[i]?.differences ?? [];
const find = (r: CompareResult, where: string, name: string, i = 0): CompareDifference | undefined => rows(r, i).find((d) => d.where === where && d.name === name);
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

describe("analyze compare (docs/04 §58)", () => {
  test("s84 shape: a wrong path, a missing header and cookie; the body is the same", async () => {
    const body = '{"acct":"6001","from":"","to":"","page":1}';
    const a = await bundle("a", [{ url: `${ORIGIN}/s84/b/list`, method: "POST", status: 403, mime: "text/html", body: "<p>no</p>", reqHeaders: { ...JSON_CT, accept: "*/*" }, postData: body }]);
    const b = await bundle("b", [
      { url: `${ORIGIN}/s84`, type: "document", mime: "text/html", body: "<html></html>" },
      { url: `${ORIGIN}/s84/f/list`, method: "POST", reqHeaders: { ...JSON_CT, accept: "*/*", "x-flow": "page", cookie: "sid=abc123def456" }, postData: body },
    ]);
    const r = compare(a, b);
    expect(r.pairs).toHaveLength(1);
    const p = r.pairs[0];
    expect(p?.match?.request).toBe("r-3");
    expect(p?.match?.why).toContain("method");
    expect(p?.match?.why).toContain("host");
    // the document `GET /s84` also shares host and one segment, but not the method and the body fields
    expect(p?.candidates.map((c) => c.request)).toEqual(["r-2"]);
    expect(rows(r).map((d) => `${d.where} ${d.name} ${d.kind}`).sort()).toEqual(["cookie sid only-b", "header x-flow only-b", "path 1 different"]);
    expect(find(r, "path", "1")).toMatchObject({ a: "b", b: "f" });
    expect(p?.same).toEqual({ query: 0, header: 2, cookie: 0, body: 4 });
    expect(p?.responses).toEqual({ a: { status: 403, mime: "text/html" }, b: { status: 200, mime: "application/json" } });
    // the cookie value is masked by default, shown with reveal
    expect(find(r, "cookie", "sid")?.b).toMatch(/^<redacted:[0-9a-f]{8}>$/);
    expect(find(compare(a, b, { reveal: true }), "cookie", "sid")?.b).toBe("abc123def456");
  });

  test("empty string, null and a missing field are three values; string against number is a type difference", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/x`, method: "POST", reqHeaders: JSON_CT, postData: '{"from":"00","to":"00","page":"1","k1":"","k2":null,"k3":"x","only":1,"e":{},"l":[]}' }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/x`, method: "POST", reqHeaders: JSON_CT, postData: '{"from":"","to":"","page":1,"k1":null,"k2":"","k3":"x","gone":2,"e":{},"l":[1]}' }]);
    const r = compare(a, b, { a: "r-2", b: "r-2" });
    expect(find(r, "body", "$.from")).toMatchObject({ kind: "different", a: "00", b: "" });
    expect(find(r, "body", "$.to")).toMatchObject({ kind: "different", a: "00", b: "" });
    expect(find(r, "body", "$.page")).toMatchObject({ kind: "type", a: "1", b: "1", aType: "string", bType: "number" });
    expect(find(r, "body", "$.k1")).toMatchObject({ kind: "type", a: "", b: null, aType: "string", bType: "null" });
    expect(find(r, "body", "$.k2")).toMatchObject({ kind: "type", a: null, b: "", aType: "null", bType: "string" });
    expect(find(r, "body", "$.only")).toEqual({ where: "body", name: "$.only", kind: "only-a", a: "1" });
    expect(find(r, "body", "$.gone")).toEqual({ where: "body", name: "$.gone", kind: "only-b", b: "2" });
    // the empty object is a leaf that is the same; the empty list against a one-item list differs by path
    expect(find(r, "body", "$.e")).toBeUndefined();
    expect(find(r, "body", "$.l")).toMatchObject({ kind: "only-a", a: "[]" });
    expect(find(r, "body", "$.l[0]")).toMatchObject({ kind: "only-b", b: "1" });
    expect(find(r, "body", "$.k3")).toBeUndefined();
    expect(r.pairs[0]?.same.body).toBe(2); // $.k3 and $.e
  });

  test("query: URL-decoded, a repeated name compares as a list, a value-less key is an item", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/q?q=%E5%91%A8&t=1&t=2&flag&p=1` }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/q?q=周&t=1&t=3&p=1&extra=9` }]);
    const r = compare(a, b, { a: "r-2", b: "r-2" });
    expect(find(r, "query", "q")).toBeUndefined();
    expect(find(r, "query", "t")).toMatchObject({ kind: "different", a: ["1", "2"], b: ["1", "3"] });
    expect(find(r, "query", "flag")).toMatchObject({ kind: "only-a", a: "" });
    expect(find(r, "query", "extra")).toMatchObject({ kind: "only-b", b: "9" });
    expect(r.pairs[0]?.same.query).toBe(2);
  });

  test("headers: transport headers are skipped unless --all-headers; cookie is compared as cookies; names are case-insensitive", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/h`, reqHeaders: { Host: "a.test", "Proxy-Connection": "Keep-Alive", "Content-Length": "5", Connection: "close", "Accept-Encoding": "gzip", "User-Agent": "curl/8", "Sec-Fetch-Mode": "cors", cookie: "a=1; b=2" } }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/h`, reqHeaders: { host: "b.test", "content-length": "7", connection: "keep-alive", "accept-encoding": "br", "user-agent": "Chrome", origin: ORIGIN, "sec-fetch-mode": "cors", cookie: "b=3; c=4" } }]);
    const r = compare(a, b, { a: "r-2", b: "r-2" });
    expect(rows(r).filter((d) => d.where === "header").map((d) => `${d.name} ${d.kind}`).sort()).toEqual(["origin only-b", "user-agent different"]);
    expect(rows(r).filter((d) => d.where === "cookie").map((d) => `${d.name} ${d.kind}`).sort()).toEqual(["a only-a", "b different", "c only-b"]);
    const all = compare(a, b, { a: "r-2", b: "r-2", allHeaders: true });
    expect(rows(all).filter((d) => d.where === "header").map((d) => d.name).sort()).toEqual(["accept-encoding", "connection", "content-length", "host", "origin", "proxy-connection", "user-agent"]);
    expect(rows(all).some((d) => d.where === "header" && d.name === "cookie")).toBe(false);
    // a sensitive header's value is masked, a plain one is not
    expect(find(r, "header", "user-agent")).toMatchObject({ a: "curl/8", b: "Chrome" });
  });

  test("form against form; JSON against form reports the encoding first, then the top-level fields", async () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const a = await bundle("a", [{ url: `${ORIGIN}/f`, method: "POST", reqHeaders: form, postData: "from=00&to=&n=1" }, { url: `${ORIGIN}/f2`, method: "POST", reqHeaders: JSON_CT, postData: '{"from":"","n":1,"deep":{"x":1}}' }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/f`, method: "POST", reqHeaders: form, postData: "from=&to=&n=1&extra=z" }, { url: `${ORIGIN}/f2`, method: "POST", reqHeaders: form, postData: "from=&n=1&deep=%7B%22x%22%3A1%7D" }]);
    const f = compare(a, b, { a: "r-2", b: "r-2" });
    expect(rows(f).map((d) => `${d.name} ${d.kind}`).sort()).toEqual(["extra only-b", "from different"]);
    const m = compare(a, b, { a: "r-3", b: "r-3" });
    const mb = rows(m).filter((d) => d.where === "body");
    expect(mb[0]).toMatchObject({ where: "body", name: "(encoding)", kind: "different", a: "json", b: "form" });
    expect(mb.slice(1)).toEqual([]); // from, n and deep carry the same text on both sides
    expect(m.pairs[0]?.same.body).toBe(3);
  });

  test("multipart: part names, file name / content type / sha256 (the content is only hashed)", async () => {
    const mp = (parts: [string, string, string?, string?][]) => {
      const bd = "XBOUNDX";
      const body = parts.map(([n, v, fn, ct]) => `--${bd}\r\nContent-Disposition: form-data; name="${n}"${fn === undefined ? "" : `; filename="${fn}"`}\r\n${ct === undefined ? "" : `Content-Type: ${ct}\r\n`}\r\n${v}\r\n`).join("") + `--${bd}--\r\n`;
      return { headers: { "content-type": `multipart/form-data; boundary=${bd}` }, body };
    };
    const ma = mp([["title", "t1"], ["file", "AAAA", "a.txt", "text/plain"], ["same", "s"]]);
    const mb = mp([["title", "t2"], ["file", "BBBB", "b.txt", "text/plain"], ["same", "s"], ["more", "m"]]);
    const a = await bundle("a", [{ url: `${ORIGIN}/up`, method: "POST", reqHeaders: ma.headers, postData: ma.body }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/up`, method: "POST", reqHeaders: mb.headers, postData: mb.body }]);
    const r = compare(a, b, { a: "r-2", b: "r-2" });
    expect(rows(r).map((d) => `${d.name} ${d.kind}`).sort()).toEqual(["file#filename different", "file#sha256 different", "more only-b", "title different"]);
    expect(find(r, "body", "file#sha256")).toMatchObject({ a: sha("AAAA"), b: sha("BBBB") });
    expect(r.pairs[0]?.same.body).toBe(2); // file#content-type and same
  });

  test("other bodies: only content type, length and sha256; one side without a body is (body) only-*", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/o`, method: "POST", reqHeaders: { "content-type": "text/plain" }, postData: "hello" }, { url: `${ORIGIN}/n`, method: "POST", reqHeaders: JSON_CT, postData: '{"a":1}' }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/o`, method: "POST", reqHeaders: { "content-type": "text/plain" }, postData: "world!" }, { url: `${ORIGIN}/n`, method: "POST" }]);
    const o = compare(a, b, { a: "r-2", b: "r-2" });
    expect(rows(o).map((d) => d.name).sort()).toEqual(["(length)", "(sha256)"]);
    expect(find(o, "body", "(sha256)")).toMatchObject({ a: sha("hello"), b: sha("world!") });
    expect(rows(compare(a, b, { a: "r-3", b: "r-3" })).filter((d) => d.where === "body")).toEqual([{ where: "body", name: "(body)", kind: "only-a", a: "application/json" }]);
  });

  test("pairing: the highest score wins, a tie goes to the later recording, the preflight and a self-pair are out, no candidate is match null", async () => {
    const body = '{"k":1}';
    const a = await bundle("a", [{ url: `${ORIGIN}/api/list`, method: "POST", reqHeaders: JSON_CT, postData: body }]);
    const b = await bundle("b", [
      { url: `${ORIGIN}/api/list`, method: "POST", reqHeaders: JSON_CT, postData: body }, // r-2
      { url: `${ORIGIN}/api/list`, method: "POST", reqHeaders: JSON_CT, postData: body }, // r-3: the same score, recorded later
      { url: `${ORIGIN}/api/list`, method: "OPTIONS", reqHeaders: { "access-control-request-method": "POST" } }, // r-4: a preflight
      { url: `${ORIGIN}/api/other`, method: "POST", reqHeaders: JSON_CT, postData: body }, // r-5: fewer segments
    ]);
    const r = compare(a, b);
    expect(r.pairs[0]?.match?.request).toBe("r-3");
    expect(r.pairs[0]?.candidates.map((c) => c.request)).toEqual(["r-2", "r-5"]);
    expect(r.pairs[0]?.match?.score).toBe(r.pairs[0]?.candidates[0]?.score);
    // method 1 + host 1 + segments 2 + body field 1
    expect(r.pairs[0]?.match?.score).toBe(5);
    // a request to another host with another method is not a candidate
    const far = await bundle("far", [{ url: "http://other.test/api/list", method: "PUT" }]);
    const none = compare(a, far);
    expect(none.pairs[0]).toMatchObject({ b: null, match: null, differences: [] });
    expect(none.pairs[0]?.note).toContain("no request in b");
    expect(none.summary).toEqual({ pairs: 1, matched: 0, differences: 0 });
    // the same bundle: a request never pairs with itself
    const self = compare(b, b);
    for (const p of self.pairs) expect(p.match?.request).not.toBe(p.a.request);
  });

  test("a body over the leaf limit is compared up to the limit, truncated; the cut side does not invent only-* rows", async () => {
    const big = (n: number, extra: string) => JSON.stringify({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])), [extra]: 1 });
    const a = await bundle("a", [{ url: `${ORIGIN}/big`, method: "POST", reqHeaders: JSON_CT, postData: big(1200, "tailA") }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/big`, method: "POST", reqHeaders: JSON_CT, postData: big(1200, "tailB") }]);
    const r = compare(a, b, { a: "r-2", b: "r-2" });
    expect(r.pairs[0]?.truncated).toBe(true);
    expect(rows(r)).toEqual([]);
    expect(r.pairs[0]?.same.body).toBe(1000);
  });

  test("malformed input is noted, not a crash: JSON labelled but broken, a broken multipart, an unparseable URL", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/m`, method: "POST", reqHeaders: JSON_CT, postData: '{"a":' }, { url: `${ORIGIN}/m2`, method: "POST", reqHeaders: { "content-type": "multipart/form-data; boundary=ZZ" }, postData: "garbage" }, { url: "not a url", method: "GET" }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/m`, method: "POST", reqHeaders: JSON_CT, postData: '{"a":1}' }]);
    const r = compare(a, b, { b: "r-2" });
    expect(r.pairs).toHaveLength(3);
    expect(r.pairs[0]?.notes?.some((n) => n.includes("does not parse"))).toBe(true);
    expect(r.pairs[1]?.notes?.some((n) => n.includes("multipart body is malformed"))).toBe(true);
    expect(() => renderCompareText(r)).not.toThrow();
  });

  test("decoded plugin views are compared in plaintext and the row says so", async () => {
    const dir = tmp("tabcap-cmp-dec-");
    await buildBundle(dir, { name: "a", created: T, seed: 3 }, async (bld) => {
      const put = await bld.w.putBlob('{"x":"plain"}');
      if (put.outcome !== "stored") throw new Error("not stored");
      await bld.request({ url: `${ORIGIN}/d`, method: "POST", ts: T + 1000, mime: "application/json", body: "{}", reqHeaders: JSON_CT, postData: "QUJD", extra: { request: { headers: JSON_CT, headersSource: "event", postData: { inline: "QUJD" }, decoded: { by: "b64", version: "1", direction: "request", mime: "application/json", blob: put.ref, bytes: put.size, ok: true } } } });
    });
    const b = await bundle("b", [{ url: `${ORIGIN}/d`, method: "POST", reqHeaders: JSON_CT, postData: '{"x":"other"}' }]);
    const r = compare(dir, b, { a: "r-2", b: "r-2" });
    expect(find(r, "body", "$.x")).toMatchObject({ kind: "different", a: "plain", b: "other", decoded: "a" });
    expect(renderCompareText(r)).toContain("[decoded a]");
  });

  test("missing request ids are not-found; the CLI answers the schema, masks by default and --text prints the rows", async () => {
    const a = await bundle("a", [{ url: `${ORIGIN}/c?token=SECRETVALUE1`, reqHeaders: { cookie: "sid=COOKIEVALUE9" } }]);
    const b = await bundle("b", [{ url: `${ORIGIN}/c?token=SECRETVALUE2`, reqHeaders: { cookie: "sid=COOKIEVALUE8" } }]);
    expect(() => compare(a, b, { a: "r-99" })).toThrow(/no request r-99/);
    expect(() => compare(a, b, { b: "r-99" })).toThrow(/no request r-99/);
    const j = await run(["analyze", "compare", a, b]);
    if (!j.envelope.ok) throw new Error(j.envelope.error.message);
    const raw = JSON.stringify(j.envelope.data);
    expect(raw).toContain('"schema":"tabcap-compare/0"');
    for (const v of ["SECRETVALUE1", "SECRETVALUE2", "COOKIEVALUE9", "COOKIEVALUE8"]) expect(raw.includes(v)).toBe(false);
    const rev = await run(["analyze", "compare", a, b, "--reveal"]);
    if (!rev.envelope.ok) throw new Error(rev.envelope.error.message);
    for (const v of ["SECRETVALUE1", "SECRETVALUE2", "COOKIEVALUE9", "COOKIEVALUE8"]) expect(JSON.stringify(rev.envelope.data).includes(v)).toBe(true);
    const t = (await run(["analyze", "compare", a, b, "--a", "r-2", "--b", "r-2", "--text"])).text ?? "";
    expect(t).toContain("query token  different");
    expect(t).toContain("cookie sid  different");
    expect(t.includes("SECRETVALUE1")).toBe(false);
    expect((await run(["analyze", "compare", a])).code).toBe(2);
  });
});
