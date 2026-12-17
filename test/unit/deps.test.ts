// analyze deps / analyze chain (src/analyze/deps.ts, chain.ts). Oracle: the
// value flows planted in the synthetic bundles of _deps.ts (each source is
// known by construction) and fixtures/bundles/sample-v0. Matching is exact;
// what has no source must come out computed-in-page / unrecorded, not guessed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CALLER_NAMES, DepsGraph, deps, depsFindings, depsOf, distinctive, isCallerInput, jsonLeafName, noiseHeader, plainValue, renderDepsText, unwrapHeaderValue, type DepsInput, type DepsResult } from "../../src/analyze/deps.ts";
import { chain, chainOf, defaultTarget, renderChainText } from "../../src/analyze/chain.ts";
import { run } from "../../src/cli/main.ts";
import { isRecord } from "../../src/shared/json.ts";
import { buildBundle, tmp } from "./_analyze.ts";
import { ACCESS_TOKEN, APP_VERSION, C, CSP_NONCE, CSRF_HEX, HDR_SID, HDR_TOKEN, HTML_TOKEN, JOB_ID, PASSWORD, QUOTED, REPORTS, REQ_ID, SECRET_REF, SERVER_ID, SIGNS, TICKET, TRACE_NO, TYPED, buildClockSkew, buildFlows, buildHeaderSource, buildReport, buildToken } from "./_deps.ts";
import { SLOW_IO_MS } from "./_platform.ts";

const FIXTURE = join(import.meta.dir, "..", "..", "fixtures", "bundles", "sample-v0");

let root = "";
let flows = "";
let r: DepsResult;
/** Request ids by what the builder recorded, in recording order. */
const id = { doc: "", login: "", data: "", items1: "", items2: "", sign1: "", sign2: "", search1: "", search2: "" };

beforeAll(async () => {
  root = tmp("tabcap-deps-");
  flows = await buildFlows(join(root, "flows"));
  r = deps(flows);
  const ids = r.requests.map((q) => q.id);
  (Object.keys(id) as (keyof typeof id)[]).forEach((k, i) => {
    id[k] = ids[i] ?? "";
  });
}, SLOW_IO_MS);
afterAll(() => rmSync(root, { recursive: true, force: true }), SLOW_IO_MS);

function input(req: string, location: string, name: string): DepsInput {
  const q = r.requests.find((x) => x.id === req);
  const i = q?.inputs.find((x) => x.location === location && (x.path ?? x.name) === name);
  if (i === undefined) throw new Error(`no ${location} ${name} in ${req}: ${JSON.stringify(q?.inputs.map((x) => `${x.location} ${x.path ?? x.name}`))}`);
  return i;
}

describe("deps: sources", () => {
  test("shape: schema, every request with its inputs, edges and unresolved", () => {
    expect(r.schema).toBe("tabcap-deps/0");
    expect(r.bundle).toBe(flows);
    expect(r.requests.length).toBe(9);
    expect(Object.values(id).every((x) => /^r-\d+$/.test(x))).toBe(true);
    for (const q of r.requests) for (const i of q.inputs) {
      const none = i.class === "computed-in-page" || i.class === "unrecorded" || i.class === "caller-input";
      if (none) expect(i.primary).toBeNull();
      else expect(String(i.primary?.kind)).toBe(i.class);
      expect(i.sources[0] ?? null).toEqual(i.primary);
    }
  });

  test("set-cookie chain: the data call's cookie sid comes from the login response's set-cookie", () => {
    const sid = input(id["data"] ?? "", "cookie", "sid");
    expect(sid.class).toBe("set-cookie");
    expect(sid.primary).toEqual({ kind: "set-cookie", request: id["login"], cookie: "sid" });
    expect(r.edges).toContainEqual({ kind: "set-cookie", from: { request: id["login"], cookie: "sid" }, to: { request: id["data"], location: "cookie", name: "sid" } });
  });

  test("response-path chain: x-csrf comes from the login body $.csrf, exact, no decode step", () => {
    const x = input(id["data"] ?? "", "header", "x-csrf");
    expect(x.class).toBe("response");
    expect(x.primary).toEqual({ kind: "response", request: id["login"], path: "$.csrf", decode: [], match: "exact" });
    expect(r.edges).toContainEqual({ kind: "response", from: { request: id["login"], path: "$.csrf" }, to: { request: id["data"], location: "header", name: "x-csrf" } });
    // a nested JSON leaf works the same way
    expect(input(id["items1"] ?? "", "query", "owner").primary).toEqual({ kind: "response", request: id["login"], path: "$.profile.id", decode: [], match: "exact" });
  });

  test("values inside HTML and inside a base64 JSON string: embedded / decoded, with the analyze find chain", () => {
    const t = input(id["login"] ?? "", "body", "_token");
    expect(t.primary).toEqual({ kind: "response", request: id["doc"], decode: [], match: "embedded" });
    const inner = input(id["items1"] ?? "", "header", "x-inner-token");
    expect(inner.primary?.kind).toBe("response");
    expect(inner.primary?.request).toBe(id["data"]);
    expect(inner.primary?.path).toBe("$.token -> $.inner");
    expect(inner.primary?.decode).toEqual(["base64", "json"]);
  });

  test("action chain: a fill command's text and a recorded fill action; the --secret fill never matches the plaintext", () => {
    const user = input(id["login"] ?? "", "body", "user");
    expect(user.class).toBe("action");
    expect(user.primary?.kind).toBe("action");
    const reader = DepsGraph.open(flows).reader;
    const ev = reader.events.find((e) => e.seq === user.primary?.action);
    expect(ev?.kind).toBe("cmd");
    expect(ev?.["phase"]).toBe("start");
    expect(input(id["items1"] ?? "", "query", "q").primary?.kind).toBe("action");
    const typed = reader.events.find((e) => e.seq === input(id["items1"] ?? "", "query", "q").primary?.action);
    expect(typed?.kind).toBe("action");
    expect(typed?.["value"]).toBe(TYPED);
    // one recorded login: the password is a single-sample constant, flagged sensitive; no action source
    const pw = input(id["login"] ?? "", "body", "password");
    expect(pw.class).toBe("constant");
    expect(pw.sources).toEqual([{ kind: "constant", samples: 1 }]);
    expect(pw.hints).toEqual(["single-sample", "sensitive-name"]);
    // the plaintext is in the bundle (the page sent it) but never in the deps output
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(JSON.stringify(r)).not.toContain(encodeURIComponent(PASSWORD));
    expect(SECRET_REF).toBe("range-demo.password");
  });

  test("carried forward: a value an earlier request already sent; the root keeps its own source", () => {
    const lang2 = input(id["items2"] ?? "", "query", "lang");
    expect(lang2.class).toBe("request");
    expect(lang2.primary).toEqual({ kind: "request", request: id["items1"], path: "query:lang" });
    expect(lang2.sources.map((s) => s.kind)).toEqual(["request", "constant"]);
    const lang1 = input(id["items1"] ?? "", "query", "lang");
    expect(lang1.primary).toEqual({ kind: "constant", samples: 2 });
  });

  test("constant: same value in every occurrence; a single occurrence is constant with the single-sample hint", () => {
    const v = input(id["data"] ?? "", "header", "x-app-version");
    expect(v.class).toBe("constant");
    expect(v.primary).toEqual({ kind: "constant", samples: 1 });
    expect(v.hints).toContain("single-sample");
    expect(APP_VERSION.length).toBeGreaterThan(4);
  });

  test("timestamp, and a signature that varies together with q, page, t and nonce (docs/05 s06 P2)", () => {
    const t = input(id["sign1"] ?? "", "query", "t");
    expect(t.class).toBe("timestamp");
    expect(t.primary).toEqual({ kind: "timestamp", samples: 2 });
    for (const which of ["sign1", "sign2"] as const) {
      const sig = input(id[which] ?? "", "query", "sig");
      expect(sig.class).toBe("computed-in-page");
      expect(sig.primary).toBeNull();
      expect(sig.hints).toContain("looks-signature");
      expect(sig.covaries).toEqual(["q", "page", "t", "nonce"]);
      expect(r.unresolved).toContainEqual({ request: id[which], location: "query", name: "sig", class: "computed-in-page" });
    }
    expect(SIGNS[0]?.sig).toMatch(/^[0-9a-f]{64}$/);
  });

  test("unrecorded: a cookie the browser held before the recording; later requests carry it forward", () => {
    const pref = input(id["doc"] ?? "", "cookie", "pref");
    expect(pref.class).toBe("unrecorded");
    expect(pref.primary).toBeNull();
    expect(input(id["login"] ?? "", "cookie", "pref").primary).toEqual({ kind: "request", request: id["doc"], path: "cookie:pref" });
    expect(r.unresolved).toContainEqual({ request: id["doc"], location: "cookie", name: "pref", class: "unrecorded" });
  });

  test("echo rule: a value the page sent before any response carried it is not taken from that response", () => {
    const c2 = input(id["search2"] ?? "", "body", "$.client");
    expect(c2.name).toBe("client");
    expect(c2.sources.map((s) => s.kind)).toEqual(["request", "constant"]);
    expect(c2.primary).toEqual({ kind: "request", request: id["search1"], path: "body:$.client" });
  });

  test("order between requests is the monotonic one: a wall-clock skew of 1.6 ms does not cut the csrf chain (10-16 Windows flake)", async () => {
    const csrfOf = (res: DepsResult) => {
      const [login, data] = res.requests;
      const x = data?.inputs.find((i) => i.location === "header" && i.name === "x-csrf");
      return { login: login?.id ?? "", x };
    };
    // wall: data starts before the login body's ts; mono: 2.4 ms after the login ended
    const skew = csrfOf(deps(await buildClockSkew(join(root, "skew"), false)));
    expect(skew.x?.class).toBe("response");
    expect(skew.x?.primary).toEqual({ kind: "response", request: skew.login, path: "$.csrf", decode: [], match: "exact" });
    // mono order really reversed: the value was sent before that body existed
    const rev = csrfOf(deps(await buildClockSkew(join(root, "skew-reversed"), true)));
    expect(rev.x?.class).toBe("computed-in-page");
    expect(rev.x?.primary).toBeNull();
    expect(CSRF_HEX.length).toBe(32);
  });

  test("--request / --session subsets keep sources from the whole bundle", () => {
    const one = deps(flows, { request: id["data"] });
    expect(one.requests.map((q) => q.id)).toEqual([id["data"]]);
    expect(one.requests[0]?.inputs.find((i) => i.name === "x-csrf")?.primary?.request).toBe(id["login"]);
    expect(deps(flows, { session: "flows" }).requests.length).toBe(9);
    expect(() => deps(flows, { session: "other" })).toThrow(/no request recorded under session "other"/);
    expect(() => deps(flows, { request: "r-99999" })).toThrow(/no request r-99999/);
  });

  test("helpers: distinctive values, JSON leaf names", () => {
    expect(distinctive("web")).toBe(false);
    expect(distinctive("true")).toBe(false);
    expect(distinctive("12345")).toBe(false);
    expect(distinctive("123456")).toBe(true);
    expect(distinctive("demo")).toBe(true);
    expect(jsonLeafName("$.a.b")).toBe("b");
    expect(jsonLeafName('$["x y"]')).toBe("x y");
    expect(jsonLeafName("$.a[2]")).toBe("a[2]");
    expect(jsonLeafName("$[0]")).toBe("[0]");
  });

  test("fixtures/bundles/sample-v0 (abbreviated request lines): no crash, session from the session event", () => {
    const s = deps(FIXTURE);
    expect(s.schema).toBe("tabcap-deps/0");
    expect(() => deps(FIXTURE, { session: "range-s02" })).not.toThrow();
    for (const q of s.requests) for (const i of q.inputs) expect(typeof i.class).toBe("string");
    const before = readFileSync(join(FIXTURE, "events.jsonl"), "utf8");
    deps(FIXTURE);
    expect(readFileSync(join(FIXTURE, "events.jsonl"), "utf8")).toBe(before);
  });
});

describe("chain", () => {
  test("to the data call: the document (HTML token), the login (csrf, sid), the data call; needs and TODO", () => {
    const c = chain(flows, { request: id["data"] });
    expect(c.schema).toBe("tabcap-chain/0");
    expect(c.target).toBe(id["data"]);
    expect(c.steps.map((s) => s.id)).toEqual([id["doc"], id["login"], id["data"]]);
    const [doc, login, data] = c.steps;
    expect(doc?.provides).toEqual([{ kind: "response", to: { request: id["login"], location: "body", name: "_token" }, decode: [], match: "embedded" }]);
    expect(login?.provides).toContainEqual({ kind: "response", to: { request: id["data"], location: "header", name: "x-csrf" }, path: "$.csrf", decode: [], match: "exact" });
    expect(login?.provides).toContainEqual({ kind: "set-cookie", to: { request: id["data"], location: "cookie", name: "sid" }, cookie: "sid" });
    expect(login?.needs.map((n) => [n.location, n.name, n.class])).toEqual([
      ["body", "user", "action"],
      ["cookie", "pref", "unrecorded"],
    ]);
    expect(login?.needs.find((n) => n.name === "pref")?.via).toBe(id["doc"]);
    expect(data?.needs.map((n) => n.name)).toEqual(["pref"]);
    expect(c.todo.map((t) => [t.request, t.name, t.class])).toEqual([
      [id["doc"], "pref", "unrecorded"],
      [id["login"], "pref", "unrecorded"],
      [id["data"], "pref", "unrecorded"],
    ]);
    expect(JSON.stringify(c)).not.toContain(PASSWORD);
    expect(HTML_TOKEN).not.toBe("");
  });

  test("a value carried through an earlier request still pulls in its producer", () => {
    const c = chain(flows, { request: id["items2"] });
    // owner comes from the login body; x-inner-token from the data body (base64 + json)
    expect(c.steps.map((s) => s.id)).toEqual([id["doc"], id["login"], id["data"], id["items2"]]);
    // q = "green pears" has no source: a search term the caller chooses (`q` is a CALLER_NAMES name, 0.6-E)
    expect(c.steps.find((s) => s.id === id["items2"])?.needs.find((n) => n.name === "q")?.class).toBe("caller-input");
    expect(c.inputs.map((t) => [t.request, t.name])).toEqual([[id["items2"], "q"]]);
    expect(c.todo.some((t) => t.name === "q")).toBe(false);
  });

  test("default target: the one that started last, when the event order is the other way round (0.6-E)", async () => {
    // planted: the login POST starts first (mono 5100) but its event is written last (its 302 body took
    // longer); the data request starts later (mono 5300) and its event comes first
    const M = 5000;
    const dir = await buildBundle(join(root, "start-order"), { name: "start-order", created: C, seed: 18 }, async (b) => {
      await b.request({ url: "http://127.0.0.1:4310/api/data", type: "fetch", mime: "application/json", body: '{"data":"ok"}', ts: C + 400, extra: { mono: M + 350, timing: { start: M + 300, responseStart: M + 340, end: M + 350, cdp: null } } });
      await b.request({ url: "http://127.0.0.1:4310/api/login", method: "POST", type: "fetch", mime: "application/json", body: '{"ok":1}', postData: "user=u", ts: C + 500, extra: { mono: M + 450, timing: { start: M + 100, responseStart: M + 440, end: M + 450, cdp: null } } });
    });
    const g = DepsGraph.open(dir);
    const [data, login] = g.requests;
    expect([data?.url, login?.url]).toEqual(["http://127.0.0.1:4310/api/data", "http://127.0.0.1:4310/api/login"]);
    expect((data?.seq ?? 0) < (login?.seq ?? 0)).toBe(true);
    expect(defaultTarget(g).id).toBe(data?.id ?? "");
    expect(chainOf(g, dir).target).toBe(data?.id ?? "");
  });

  test("0.7.3: steps follow the start clock, not the recording order: a login whose event was written late still comes first", async () => {
    // planted (CI 2026-10-18, ubuntu): the login ended at mono X and the data call that needs its csrf
    // started 1 ms later, but the recorder wrote the login event AFTER the data event (its body was
    // stored later), so a seq-ordered chain called data before login.
    const M = 7000;
    const dir = await buildBundle(join(root, "step-order"), { name: "step-order", created: C, seed: 19 }, async (b) => {
      await b.request({ url: "http://127.0.0.1:4310/api/data", type: "fetch", mime: "application/json", body: '{"data":"ok"}', ts: C + 400, reqHeaders: { "x-csrf": "c5f3a9d2e1b7c4a6" }, extra: { mono: M + 350, timing: { start: M + 300, responseStart: M + 340, end: M + 350, cdp: null } } });
      await b.request({ url: "http://127.0.0.1:4310/api/login", method: "POST", type: "fetch", mime: "application/json", body: '{"ok":1,"csrf":"c5f3a9d2e1b7c4a6"}', postData: "user=u", ts: C + 500, extra: { mono: M + 200, timing: { start: M + 100, responseStart: M + 140, end: M + 200, cdp: null } } });
    });
    const g = DepsGraph.open(dir);
    const [data, login] = g.requests;
    expect((data?.seq ?? 0) < (login?.seq ?? 0)).toBe(true);
    const c = chainOf(g, dir);
    expect(c.target).toBe(data?.id ?? "");
    expect(c.steps.map((x) => x.id)).toEqual([login?.id ?? "", data?.id ?? ""]);
  });

  test("default target: the last data-bearing xhr / fetch / document request", () => {
    const g = DepsGraph.open(flows);
    expect(defaultTarget(g).id).toBe(id["search2"]);
    expect(chainOf(g, flows).target).toBe(id["search2"]);
    expect(chainOf(g, flows).steps.map((s) => s.id)).toEqual([id["search2"]]);
  });
});

describe("CLI", () => {
  test("analyze deps / chain: one JSON envelope by default, a text report with --text; usage and not-found errors", async () => {
    const text = await run(["analyze", "deps", flows, "--text"]);
    expect(text.code).toBe(0);
    expect(text.text).toContain(`${id["data"]} POST ${"http://127.0.0.1:4310/api/data"}`);
    expect(text.text).toMatch(/x-csrf\s+response\s+r-\d+ response \$\.csrf/);
    const j = await run(["analyze", "deps", flows, "--request", id["data"] ?? ""]);
    expect(j.text).toBeUndefined();
    expect(j.code).toBe(0);
    const data = j.envelope.ok ? j.envelope.data : null;
    expect(isRecord(data) && data["schema"]).toBe("tabcap-deps/0");
    expect(isRecord(data) && data["saved"]).toBeNull();
    expect((await run(["analyze", "deps", flows, "--bogus"])).code).toBe(2);
    expect((await run(["analyze", "deps", flows, "--request", "r-424242"])).code).toBe(1);
    const c = await run(["analyze", "chain", flows, "--request", id["data"] ?? "", "--text"]);
    expect(c.text).toContain(`chain to ${id["data"]}`);
    expect(c.text).toContain("needs    body user: action");
    const cj = await run(["analyze", "chain", flows]);
    expect(cj.text).toBeUndefined();
    expect((await run(["analyze", "chain", flows, "--json"])).code).toBe(2);
    const cd = cj.envelope.ok ? cj.envelope.data : null;
    expect(isRecord(cd) && cd["schema"]).toBe("tabcap-chain/0");
  });

  test("0.7-E / 0.7.3: chain text redacts access_token (the analyze placeholder since 2026-10-21); JSON redacts the value too unless --reveal", async () => {
    const url = "https://sso.example.test/app/return?access_token=ST-77-secret&lang=zh";
    const res = { schema: "tabcap-chain/0" as const, bundle: "./b", target: "r-2", steps: [{ id: "r-2", method: "GET", url, provides: [], needs: [] }], todo: [], inputs: [], warnings: [] };
    const text = renderChainText(res);
    // offline analysis placeholder (analyze/redact.ts): <redacted:first 8 hex of sha256(value)>, no longer the live <redacted:name>
    const sha8 = new Bun.CryptoHasher("sha256").update("ST-77-secret").digest("hex").slice(0, 8);
    expect(text).toContain(`r-2 GET https://sso.example.test/app/return?access_token=<redacted:${sha8}>&lang=zh`);
    expect(renderChainText(res, { reveal: true })).toContain(`r-2 GET ${url}`);
    expect(text).not.toContain("ST-77-secret");
    expect(res.steps[0]?.url).toBe(url);

    const b = await buildBundle(join(root, "chain-redact"), { name: "chain-redact", created: 1760600000000, seed: 31 }, async (bb) => {
      await bb.request({ url, ts: 1760600000100, mime: "application/json", body: "{}" });
    });
    const plain = await run(["analyze", "chain", b]);
    if (!plain.envelope.ok) throw new Error(plain.envelope.error.message);
    const plainUrl = isRecord(plain.envelope.data) && Array.isArray(plain.envelope.data["steps"]) && isRecord(plain.envelope.data["steps"][0]) ? plain.envelope.data["steps"][0]["url"] : null;
    expect(String(plainUrl)).toContain("access_token=<redacted:");
    expect(JSON.stringify(plain.envelope.data).includes("ST-77-secret")).toBe(false);
    const revealed = await run(["analyze", "chain", b, "--reveal"]);
    expect(JSON.stringify(revealed.envelope)).toContain("ST-77-secret");
    const depsPlain = await run(["analyze", "deps", b]);
    expect(JSON.stringify(depsPlain.envelope).includes("ST-77-secret")).toBe(false);
    expect(JSON.stringify(depsPlain.envelope)).toContain("access_token=<redacted:");
    const depsRevealed = await run(["analyze", "deps", b, "--reveal"]);
    expect(JSON.stringify(depsRevealed.envelope)).toContain("ST-77-secret");
  });

  test("the bundle is read-only unless --write-findings; findings: 实测 for re-read exact sources, 推断 otherwise, no values", async () => {
    const copy = join(root, "findings");
    cpSync(flows, copy, { recursive: true });
    const before = readFileSync(join(copy, "events.jsonl"), "utf8");
    await run(["analyze", "deps", copy]);
    await run(["analyze", "chain", copy, "--text"]);
    expect(readFileSync(join(copy, "events.jsonl"), "utf8")).toBe(before);

    const w = await run(["analyze", "deps", copy, "--write-findings"]);
    expect(w.code).toBe(0);
    const saved = w.envelope.ok && isRecord(w.envelope.data) ? w.envelope.data["saved"] : null;
    expect(isRecord(saved) && Array.isArray(saved["seqs"]) ? saved["seqs"].length : 0).toBeGreaterThan(5);
    const after = readFileSync(join(copy, "events.jsonl"), "utf8");
    expect(after.startsWith(before)).toBe(true);
    const findings = after
      .slice(before.length)
      .trim()
      .split("\n")
      .map((l): unknown => JSON.parse(l))
      .filter(isRecord);
    expect(findings.every((f) => f["kind"] === "finding" && f["tool"] === "deps")).toBe(true);
    const claim = (re: RegExp) => findings.find((f) => typeof f["claim"] === "string" && re.test(f["claim"]));
    expect(claim(/^header x-csrf of .* comes from r-\d+ response \$\.csrf$/)?.["grade"]).toBe("实测");
    expect(claim(/^cookie sid of .* comes from r-\d+ set-cookie sid$/)?.["grade"]).toBe("实测");
    expect(claim(/^body user of .* comes from action @\d+$/)?.["grade"]).toBe("实测");
    expect(claim(/^body _token of .* comes from r-\d+ response \(text\)$/)?.["grade"]).toBe("推断");
    expect(claim(/^header x-inner-token of .* \[base64,json\]$/)?.["grade"]).toBe("推断");
    expect(claim(/password/)).toBeUndefined();
    expect(claim(/^query sig of r-\d+ is computed in the page .*looks-signature; varies with q, page, t, nonce/)).toBeDefined();
    const x = claim(/x-csrf/);
    expect(x?.["evidence"]).toEqual([
      { request: id["login"], path: "$.csrf" },
      { request: id["data"], path: "header:x-csrf" },
    ]);
    expect(after.slice(before.length)).not.toContain(PASSWORD);
    const m: unknown = JSON.parse(readFileSync(join(copy, "manifest.json"), "utf8"));
    const counts = isRecord(m) && isRecord(m["counts"]) ? m["counts"]["events"] : null;
    expect(counts).toBe(after.trim().split("\n").length);
    expect(C).toBeGreaterThan(0);
  });
});

// 0.6-E: header values with a scheme prefix / quotes, and caller-input. Oracle: the TOKEN and REPORT
// bundles of _deps.ts (the token leaf and the caller's parameters are planted by construction).
describe("deps: prefixed header values and caller-input (0.6-E)", () => {
  const find = (res: DepsResult, req: string, location: string, name: string): DepsInput => {
    const i = res.requests.find((q) => q.id === req)?.inputs.find((x) => x.location === location && (x.path ?? x.name) === name);
    if (i === undefined) throw new Error(`no ${location} ${name} in ${req}`);
    return i;
  };

  test("Authorization: Bearer <token> comes from the token response's $.access_token, the source carries prefix", async () => {
    const dir = await buildToken(join(root, "token"));
    const res = deps(dir);
    const [tok = "", me = ""] = res.requests.map((q) => q.id);
    const auth = find(res, me ?? "", "header", "authorization");
    expect(auth.class).toBe("response");
    expect(auth.primary).toEqual({ kind: "response", request: tok, path: "$.access_token", decode: [], match: "exact", prefix: "Bearer " });
    expect(auth.hints).toContain("sensitive-name");
    // a quoted header value: prefix and suffix are the quotes
    expect(find(res, me ?? "", "header", "x-ref").primary).toEqual({ kind: "response", request: tok, path: "$.ref", decode: [], match: "exact", prefix: '"', suffix: '"' });
    expect(res.edges).toContainEqual({ kind: "response", from: { request: tok, path: "$.access_token" }, to: { request: me, location: "header", name: "authorization" } });
    const c = chain(dir);
    expect(c.steps.map((x) => x.id)).toEqual([tok, me]);
    expect(c.steps[0]?.provides).toContainEqual({ kind: "response", to: { request: me, location: "header", name: "authorization" }, path: "$.access_token", decode: [], match: "exact", prefix: "Bearer " });
    expect(c.todo).toEqual([]);
    // findings: the leaf re-reads exactly once the prefix is taken off (实测), no value in the claim
    const g = DepsGraph.open(dir);
    const f = depsFindings(g, depsOf(g, dir)).find((x) => x.claim.startsWith("header authorization"));
    expect(f?.grade).toBe("实测");
    expect(JSON.stringify(f)).not.toContain(ACCESS_TOKEN);
    expect(QUOTED.length).toBeGreaterThan(8);
  });

  test("unwrapHeaderValue: Bearer / Basic / Token / JWT (any case) and quotes; nothing to strip is null", () => {
    expect(unwrapHeaderValue("Bearer abc.def")).toEqual({ inner: "abc.def", prefix: "Bearer ", suffix: "" });
    expect(unwrapHeaderValue("basic dXNlcjpwdw==")).toEqual({ inner: "dXNlcjpwdw==", prefix: "basic ", suffix: "" });
    expect(unwrapHeaderValue("Token t1")?.prefix).toBe("Token ");
    expect(unwrapHeaderValue("JWT eyJ")?.prefix).toBe("JWT ");
    expect(unwrapHeaderValue('Bearer "q1"')).toEqual({ inner: "q1", prefix: 'Bearer "', suffix: '"' });
    expect(unwrapHeaderValue("'x'")).toEqual({ inner: "x", prefix: "'", suffix: "'" });
    for (const v of ["plain", "Bearer", "Bearer ", '""', "Bearerabc", '"open']) expect([v, unwrapHeaderValue(v)]).toEqual([v, null]);
  });

  test("caller-input: page, period, groupBy and a plain enumeration; constants, random, sensitive and signature-like values are not", async () => {
    const dir = await buildReport(join(root, "report"));
    const res = deps(dir);
    const [r1 = "", r2 = "", s1 = "", s2 = ""] = res.requests.map((q) => q.id);
    for (const req of [r1, r2]) {
      for (const n of ["page", "period", "groupBy", "cat"]) {
        const i = find(res, req ?? "", "query", n);
        expect([req, n, i.class, i.primary]).toEqual([req, n, "caller-input", null]);
      }
      expect(find(res, req ?? "", "query", "nonce").class).toBe("computed-in-page");
      expect(find(res, req ?? "", "query", "sessionKind").class).toBe("computed-in-page");
    }
    expect(find(res, r1 ?? "", "query", "pageSize").class).toBe("constant");
    for (const req of [s1, s2]) for (const n of ["$.year", "$.groupBy"]) expect(find(res, req ?? "", "body", n).class).toBe("caller-input");
    // caller-input is not unresolved, and the chain lists it under inputs, never todo
    expect(res.unresolved.map((u) => u.name).sort()).toEqual(["nonce", "nonce", "sessionKind", "sessionKind"]);
    const c = chain(dir, { request: r2 });
    expect(c.inputs.map((x) => [x.request, x.name, x.class])).toEqual(["page", "period", "groupBy", "cat"].map((n) => [r2, n, "caller-input"]));
    expect(c.todo.map((x) => x.name)).toEqual(["nonce", "sessionKind"]);
    expect(REPORTS.length).toBe(2);
  });

  test("the rule: CALLER_NAMES (case and _ - . ignored) or plain values only; never cookies, sensitive or signature-like", () => {
    for (const n of ["page", "pageSize", "page_size", "per-page", "limit", "offset", "from", "to", "period", "year", "month", "groupBy", "group_by", "q"]) expect([n, isCallerInput("query", n, [], ["x9f3k2-77"])]).toEqual([n, true]);
    expect(CALLER_NAMES).toContain("groupby");
    for (const v of ["1", "20", "-3", "12345", "true", "2026-10", "2026-10-16", "2026/10/16", "2026-10-16T08:30", "day", "week_end", "top-rated"]) expect([v, plainValue(v)]).toEqual([v, true]);
    for (const v of ["123456", "2026-13", "a1b2", "0f1e2d3c4b5a6978", "two words", "x".repeat(25), ""]) expect([v, plainValue(v)]).toEqual([v, false]);
    expect(isCallerInput("query", "kind", [], ["day", "week"])).toBe(true);
    expect(isCallerInput("query", "kind", [], ["day", "a1b2"])).toBe(false);
    expect(isCallerInput("cookie", "page", [], ["1"])).toBe(false);
    expect(isCallerInput("query", "page", ["looks-signature"], ["1"])).toBe(false);
    expect(isCallerInput("query", "page", ["looks-random"], ["1"])).toBe(false);
    expect(isCallerInput("query", "token", [], ["1"])).toBe(false);
    expect(isCallerInput("header", "x-auth-page", [], ["1"])).toBe(false);
  });
});

// 1.3-B (docs/04 §59, docs/05 s85): response headers as a source. Oracle: the HEADER bundle of _deps.ts
// (every header value and where the page sends it again is planted by construction).
describe("deps: response-header sources (1.3-B)", () => {
  let dir = "";
  let res: DepsResult;
  const ids = { batch: "", odd: "", poll: "", redirect: "", landed: "", use: "" };
  beforeAll(async () => {
    dir = await buildHeaderSource(join(root, "header"));
    res = deps(dir);
    const list = res.requests.map((q) => q.id);
    (Object.keys(ids) as (keyof typeof ids)[]).forEach((k, i) => {
      ids[k] = list[i] ?? "";
    });
  }, SLOW_IO_MS);
  const find = (req: string, location: string, name: string): DepsInput => {
    const i = res.requests.find((q) => q.id === req)?.inputs.find((x) => x.location === location && (x.path ?? x.name) === name);
    if (i === undefined) throw new Error(`no ${location} ${name} in ${req}`);
    return i;
  };

  test("a value from an earlier response header: query and header inputs, exact; an edge; not computed-in-page", () => {
    expect(res.requests.length).toBe(6);
    for (const [loc, n] of [["query", "traceNo"], ["header", "x-trace"]] as const) {
      const i = find(ids.poll, loc, n);
      expect([n, i.class, i.primary]).toEqual([n, "response-header", { kind: "response-header", request: ids.batch, header: "x-trace-no", match: "exact" }]);
      expect(res.edges).toContainEqual({ kind: "response-header", from: { request: ids.batch, header: "x-trace-no" }, to: { request: ids.poll, location: loc, name: n } });
    }
    expect(res.unresolved.some((u) => u.name === "traceNo" || u.name === "x-trace")).toBe(false);
    expect(TRACE_NO).toMatch(/^[0-9a-f]{24}$/);
  });

  test("a value inside a longer header value (location): embedded; it outranks the earlier request that carried it", () => {
    const landed = find(ids.landed, "query", "ticket");
    expect(landed.primary).toEqual({ kind: "response-header", request: ids.redirect, header: "location", match: "embedded" });
    const use = find(ids.use, "body", "$.ticket");
    expect(use.class).toBe("response-header");
    expect(use.primary).toEqual({ kind: "response-header", request: ids.redirect, header: "location", match: "embedded" });
    // one recorded occurrence: the single-sample constant comes last, as always
    expect(use.sources.map((x) => x.kind)).toEqual(["response-header", "request", "constant"]);
    expect(TICKET.length).toBe(16);
  });

  test("header and body carry the same value: the header is primary, both are sources", () => {
    const job = find(ids.poll, "query", "job");
    expect(job.primary).toEqual({ kind: "response-header", request: ids.batch, header: "x-job-id", match: "exact" });
    expect(job.sources).toEqual([
      { kind: "response-header", request: ids.batch, header: "x-job-id", match: "exact" },
      { kind: "response", request: ids.batch, path: "$.job", decode: [], match: "exact" },
      { kind: "constant", samples: 1 },
    ]);
    expect(JOB_ID.length).toBeGreaterThan(8);
  });

  test("a Bearer header from a response header: the source carries the prefix", () => {
    const auth = find(ids.poll, "header", "authorization");
    expect(auth.primary).toEqual({ kind: "response-header", request: ids.batch, header: "x-auth-token", match: "exact", prefix: "Bearer " });
    expect(HDR_TOKEN.length).toBeGreaterThan(8);
  });

  test("noise headers are no source (server, content-security-policy); set-cookie keeps its own kind", () => {
    for (const n of ["x-server", "x-nonce"]) {
      const i = find(ids.poll, "header", n);
      // only the single-sample constant every input of a lone request has; no response-header source
      expect([n, i.class, i.sources]).toEqual([n, "constant", [{ kind: "constant", samples: 1 }]]);
    }
    expect([SERVER_ID.length, CSP_NONCE.length].every((l) => l >= 8)).toBe(true);
    const sid = find(ids.poll, "cookie", "sid");
    expect(sid.primary).toEqual({ kind: "set-cookie", request: ids.batch, cookie: "sid" });
    expect(sid.sources.some((x) => x.kind === "response-header")).toBe(false);
    expect(HDR_SID.length).toBeGreaterThan(8);
    for (const h of ["set-cookie", "date", "content-type", "server", "vary", "access-control-allow-origin", "access-control-expose-headers", "content-security-policy", "content-security-policy-report-only", "alt-svc", "via"]) expect([h, noiseHeader(h)]).toEqual([h, true]);
    for (const h of ["location", "x-trace-no", "etag", "link", "x-request-id"]) expect([h, noiseHeader(h)]).toEqual([h, false]);
  });

  test("echo rule: a value the page sent before the response echoed it in a header is carried forward, not taken from the header", () => {
    expect(find(ids.batch, "header", "x-req-id").sources.some((x) => x.kind === "response-header")).toBe(false);
    const again = find(ids.poll, "header", "x-req-id");
    expect(again.primary).toEqual({ kind: "request", request: ids.batch, path: "header:x-req-id" });
    expect(again.sources.some((x) => x.kind === "response-header")).toBe(false);
    expect(REQ_ID.length).toBeGreaterThan(8);
  });

  test("malformed stored headers (a number, a list with non-strings, an empty name) are skipped, no crash", () => {
    expect(res.requests.find((q) => q.id === ids.odd)?.url).toBe("http://127.0.0.1:4310/api/odd");
    expect(res.warnings.filter((w) => !w.includes("not finished"))).toEqual([]);
  });

  test("text report, chain provides and findings: header:<name> evidence, 实测 for a whole header value, 推断 inside one", async () => {
    const text = renderDepsText(res);
    expect(text).toContain(`${ids.batch} response-header x-trace-no`);
    expect(text).toContain(`${ids.redirect} response-header location (embedded)`);
    const c = chain(dir, { request: ids.poll });
    expect(c.steps.map((x) => x.id)).toEqual([ids.batch, ids.poll]);
    expect(c.steps[0]?.provides).toContainEqual({ kind: "response-header", to: { request: ids.poll, location: "query", name: "traceNo" }, header: "x-trace-no", match: "exact" });
    expect(c.steps[0]?.provides).toContainEqual({ kind: "response-header", to: { request: ids.poll, location: "header", name: "authorization" }, header: "x-auth-token", match: "exact", prefix: "Bearer " });
    expect(renderChainText(c)).toContain(`provides response-header x-trace-no → ${ids.poll} query traceNo`);
    const cu = chain(dir, { request: ids.use });
    expect(cu.steps.map((x) => x.id)).toEqual([ids.redirect, ids.use]);
    expect(cu.todo).toEqual([]);
    const g = DepsGraph.open(dir);
    const fs = depsFindings(g, depsOf(g, dir));
    const trace = fs.find((f) => f.claim.startsWith("query traceNo of"));
    expect(trace?.claim).toBe(`query traceNo of ${ids.poll} comes from ${ids.batch} response-header x-trace-no`);
    expect(trace?.grade).toBe("实测");
    expect(trace?.evidence).toEqual([
      { request: ids.batch, path: "header:x-trace-no" },
      { request: ids.poll, path: "query:traceNo" },
    ]);
    expect(fs.find((f) => f.claim.startsWith("header authorization of"))?.grade).toBe("实测");
    const ticket = fs.filter((f) => f.claim.includes("ticket"));
    expect(ticket.length).toBeGreaterThan(0);
    expect(ticket.every((f) => f.grade === "推断")).toBe(true);
    for (const v of [TRACE_NO, TICKET, HDR_TOKEN]) expect(JSON.stringify(fs).includes(v)).toBe(false);
  });
});
