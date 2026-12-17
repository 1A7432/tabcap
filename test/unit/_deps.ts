// Synthetic bundles for the deps / chain / export-python chain tests. Each
// bundle plants value flows whose source is known by construction (the
// constants below); the tests assert that deps finds exactly these sources.
// Written through the real BundleWriter (via _analyze.ts).
//
// FLOWS (origin http://127.0.0.1:4310), in recording order:
//   r(doc)    GET  /login            HTML with <meta name=csrf-token content=HTML_TOKEN>; request cookie pref=compact (set before the recording)
//   cmd fill  e3 USER                (start event text deferred, end event carries USER)
//   cmd fill  e4 --secret range-demo.password
//   action    fill "red apples"      (a human-recorded action event)
//   r(login)  POST /api/login        form user=USER, password=PASSWORD, _token=HTML_TOKEN;
//                                    answers {csrf: CSRF, profile: {id: OWNER}} + set-cookie sid=SID
//   r(data)   POST /api/data         x-csrf: CSRF, cookie sid + pref, x-app-version; answers {data, token: base64(JSON {inner: INNER})}
//   r(items1) GET  /api/items?q=red apples&lang=zh-CN&owner=OWNER   x-inner-token: INNER, x-app-version
//   r(items2) GET  /api/items?q=green pears&lang=zh-CN&owner=OWNER  x-inner-token: INNER, x-app-version
//   r(sign1/2) GET /api/sign?q&page&t&nonce&sig   sig = sha256(q|page|t|nonce), t = the request time (ms)
//   r(search1/2) POST /api/search    JSON {client: "webapp-2", q}; the answer echoes client
//
// LOGIN: the s07 shape only (document, fills, login with set-cookie + csrf, data).
// SIGN: one GET /api/sign?q&t&sig with sig = sha256(q|t) (verify + todo_inputs hook).

import { createHash } from "node:crypto";
import { buildBundle, type Build } from "./_analyze.ts";

export const ORIGIN = "http://127.0.0.1:4310";
export const C = 1760700000000;
export const USER = "demo-user";
export const PASSWORD = "Pa55 w&rd/ü!x";
export const SID = "sid0a1b2c3d4e5f60718293a4b5c6d7e8f9";
export const CSRF = "csrf-9f8e7d6c5b4a39281706";
export const OWNER = "u-77f3e2a1";
export const HTML_TOKEN = "htmltok-5d41402abc4b2a76";
export const INNER = "inner-b9c8d7e6f5a4b3c2";
export const APP_VERSION = "3.1.4-build7";
export const TYPED = "red apples";
export const SECRET_REF = "range-demo.password";
export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
export const SIGNS = [
  { q: "a1", page: "1", t: C + 800, nonce: "0f1e2d3c4b5a6978" },
  { q: "b2", page: "2", t: C + 900, nonce: "8796a5b4c3d2e1f0" },
].map((s) => ({ ...s, sig: sha256(`${s.q}|${s.page}|${s.t}|${s.nonce}`) }));
export const SIGN_ONE = { q: "zeta", t: C + 300 };
export const SIGN_ONE_SIG = sha256(`${SIGN_ONE.q}|${SIGN_ONE.t}`);

const JSON_MIME = "application/json";
const FORM = "application/x-www-form-urlencoded";

function cmdFill(b: Build, ts: number, ref: string, value: { text: string } | { secret: string }): void {
  const start = b.w.append((seq) => ({
    actor: "ai",
    tab: "t1",
    cmd: `c-${seq}`,
    ts,
    mono: null,
    kind: "cmd",
    id: `c-${seq}`,
    phase: "start",
    argv: null,
    input: "text" in value ? { action: "fill", ref, text: "<deferred to the end event>" } : { action: "fill", ref, secret: value.secret },
  }));
  const id = String(start["id"]);
  b.w.append({
    actor: "ai",
    tab: "t1",
    cmd: id,
    ts: ts + 10,
    mono: null,
    kind: "cmd",
    phase: "end",
    ref: id,
    ok: true,
    error: null,
    durationMs: 10,
    outputSummary: null,
    ...("text" in value ? { argv: null, input: { action: "fill", ref, text: value.text } } : {}),
  });
}

export function loginForm(withToken: boolean): string {
  const p = new URLSearchParams({ user: USER, password: PASSWORD });
  if (withToken) p.set("_token", HTML_TOKEN);
  return p.toString();
}

export async function buildFlows(dir: string): Promise<string> {
  return buildBundle(dir, { name: "flows", created: C, seed: 11 }, async (b) => {
    await b.request({
      url: `${ORIGIN}/login`,
      type: "document",
      mime: "text/html",
      body: `<!doctype html><meta charset=utf-8><meta name="csrf-token" content="${HTML_TOKEN}"><title>login</title><form>…</form>`,
      reqHeaders: { cookie: "pref=compact" },
      ts: C + 100,
    });
    cmdFill(b, C + 200, "e3", { text: USER });
    cmdFill(b, C + 300, "e4", { secret: SECRET_REF });
    b.w.append({ actor: "human", tab: "t1", cmd: null, ts: C + 350, mono: null, kind: "action", op: "fill", target: { ref: "e9" }, value: TYPED, phase: "done", nav: null, trusted: true });
    await b.request({
      url: `${ORIGIN}/api/login`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ csrf: CSRF, profile: { id: OWNER } }),
      postData: loginForm(true),
      reqHeaders: { "content-type": FORM, cookie: "pref=compact" },
      respHeaders: { "set-cookie": `sid=${SID}; Path=/; HttpOnly` },
      ts: C + 400,
    });
    const token = Buffer.from(JSON.stringify({ inner: INNER, kind: "nested" })).toString("base64");
    await b.request({
      url: `${ORIGIN}/api/data`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ data: "data-ok", token }),
      reqHeaders: { "x-csrf": CSRF, cookie: `sid=${SID}; pref=compact`, "x-app-version": APP_VERSION },
      ts: C + 500,
    });
    for (const [i, q] of [TYPED, "green pears"].entries()) {
      await b.request({
        url: `${ORIGIN}/api/items?${new URLSearchParams({ q, lang: "zh-CN", owner: OWNER }).toString()}`,
        mime: JSON_MIME,
        body: JSON.stringify({ items: [i], n: 1 }),
        reqHeaders: { "x-inner-token": INNER, "x-app-version": APP_VERSION, cookie: `sid=${SID}; pref=compact` },
        ts: C + 600 + i * 100,
      });
    }
    for (const s of SIGNS) {
      await b.request({ url: `${ORIGIN}/api/sign?q=${s.q}&page=${s.page}&t=${s.t}&nonce=${s.nonce}&sig=${s.sig}`, mime: JSON_MIME, body: JSON.stringify({ ok: true, q: s.q }), ts: s.t + 5 });
    }
    for (const [i, q] of ["first", "second"].entries()) {
      await b.request({
        url: `${ORIGIN}/api/search`,
        method: "POST",
        type: "fetch",
        mime: JSON_MIME,
        body: JSON.stringify({ client: "webapp-2", hits: [q] }),
        postData: JSON.stringify({ client: "webapp-2", q }),
        reqHeaders: { "content-type": JSON_MIME },
        ts: C + 1000 + i * 100,
      });
    }
  });
}

export async function buildLogin(dir: string): Promise<string> {
  return buildBundle(dir, { name: "login", created: C, seed: 12 }, async (b) => {
    await b.request({ url: `${ORIGIN}/login`, type: "document", mime: "text/html", body: "<!doctype html><title>login</title><form>…</form>", ts: C + 100 });
    cmdFill(b, C + 200, "e3", { text: USER });
    cmdFill(b, C + 300, "e4", { secret: SECRET_REF });
    await b.request({
      url: `${ORIGIN}/api/login`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ csrf: CSRF }),
      postData: loginForm(false),
      reqHeaders: { "content-type": FORM },
      respHeaders: { "set-cookie": `sid=${SID}; Path=/; HttpOnly` },
      ts: C + 400,
    });
    await b.request({ url: `${ORIGIN}/api/data`, method: "POST", type: "fetch", mime: JSON_MIME, body: JSON.stringify({ data: "data-ok" }), reqHeaders: { "x-csrf": CSRF, cookie: `sid=${SID}` }, ts: C + 500 });
  });
}

/** s07's csrf as the range site makes it (a dash-less UUID). */
export const CSRF_HEX = "5f0c3e9a7b2d4c18a6e0f1b2c3d4e5f6";

/**
 * CLOCK SKEW (the 10-16 Windows CI failure of v04a s07): POST /api/login answers
 * {csrf: CSRF_HEX}, then POST /api/data sends x-csrf: CSRF_HEX. On the wall clock
 * the data request starts 1.6 ms BEFORE the login body's `ts` (each request's wall
 * time has its own CDP wallTime anchor). `reversed: false`: on the monotonic clock
 * the data request starts 2.4 ms after the login ended (what really happened);
 * `reversed: true`: it starts 1.6 ms before the login ended on that clock too.
 */
export async function buildClockSkew(dir: string, reversed: boolean): Promise<string> {
  const M = 5000;
  return buildBundle(dir, { name: "skew", created: C, seed: reversed ? 15 : 14 }, async (b) => {
    await b.request({
      url: `${ORIGIN}/api/login`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ csrf: CSRF_HEX }),
      postData: `user=${USER}`,
      reqHeaders: { "content-type": FORM },
      ts: C + 400,
      extra: { mono: M + 400, timing: { start: M + 390, responseStart: M + 395, end: M + 400, cdp: null } },
    });
    // wall start = ts - (mono - timing.start) = C + 398.4, 1.6 ms before the login's ts
    const start = reversed ? M + 398.4 : M + 402.4;
    await b.request({
      url: `${ORIGIN}/api/data`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ data: "data-ok" }),
      reqHeaders: { "x-csrf": CSRF_HEX },
      ts: C + 401.4,
      extra: { mono: start + 3, timing: { start, responseStart: start + 2, end: start + 3, cdp: null } },
    });
  });
}

export async function buildSign(dir: string): Promise<string> {
  return buildBundle(dir, { name: "sign", created: C, seed: 13 }, async (b) => {
    await b.request({ url: `${ORIGIN}/api/sign?q=${SIGN_ONE.q}&t=${SIGN_ONE.t}&sig=${SIGN_ONE_SIG}`, mime: JSON_MIME, body: JSON.stringify({ ok: true }), ts: SIGN_ONE.t + 5 });
  });
}

// 0.6-E TOKEN (docs/05 s53 shape): POST /api/token answers {access_token: ACCESS_TOKEN, token_type, ref: QUOTED};
// GET /api/me sends `authorization: Bearer ACCESS_TOKEN` and `x-ref: "QUOTED"` (the leaf in double quotes).
export const ACCESS_TOKEN = "at-3c1f9e7a5b2d4f60a8c1";
export const QUOTED = "ref-77aa55cc33ee11";

export async function buildToken(dir: string): Promise<string> {
  return buildBundle(dir, { name: "token", created: C, seed: 16 }, async (b) => {
    await b.request({
      url: `${ORIGIN}/api/token`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer", ref: QUOTED }),
      postData: "client=web",
      reqHeaders: { "content-type": FORM },
      ts: C + 100,
    });
    await b.request({ url: `${ORIGIN}/api/me`, type: "fetch", mime: JSON_MIME, body: JSON.stringify({ name: "demo" }), reqHeaders: { authorization: `Bearer ${ACCESS_TOKEN}`, "x-ref": `"${QUOTED}"` }, ts: C + 200 });
  });
}

// 0.6-E REPORT: two GET /api/report calls whose parameters the caller chooses (page, period, groupBy, cat),
// a constant pageSize, a random nonce, a sensitive-named plain value (sessionKind); then two POST /api/stats
// with JSON {year, groupBy}. None of the varying values has a source in the recording.
export const REPORTS = [
  { page: "1", period: "2026-09", groupBy: "day", cat: "books", nonce: "9a8b7c6d5e4f3a2b", sessionKind: "alpha" },
  { page: "2", period: "2026-10", groupBy: "week", cat: "toys", nonce: "1f2e3d4c5b6a7980", sessionKind: "beta" },
];
export const STATS = [
  { year: 2025, groupBy: "month" },
  { year: 2026, groupBy: "quarter" },
];

export async function buildReport(dir: string): Promise<string> {
  return buildBundle(dir, { name: "report", created: C, seed: 17 }, async (b) => {
    for (const [i, q] of REPORTS.entries()) {
      const qs = new URLSearchParams({ page: q.page, pageSize: "20", period: q.period, groupBy: q.groupBy, cat: q.cat, nonce: q.nonce, sessionKind: q.sessionKind }).toString();
      await b.request({ url: `${ORIGIN}/api/report?${qs}`, type: "fetch", mime: JSON_MIME, body: JSON.stringify({ rows: [i] }), ts: C + 100 + i * 100 });
    }
    for (const [i, s] of STATS.entries()) {
      await b.request({ url: `${ORIGIN}/api/stats`, method: "POST", type: "fetch", mime: JSON_MIME, body: JSON.stringify({ total: i }), postData: JSON.stringify(s), reqHeaders: { "content-type": JSON_MIME }, ts: C + 400 + i * 100 });
    }
  });
}

// 1.3-B HEADER (docs/04 §59, docs/05 s85 shape), in recording order:
//   r(batch)    POST /api/batch      sends x-req-id: REQ_ID; answers {ok, job: JOB_ID} with headers
//                                    x-trace-no: TRACE_NO, x-job-id: JOB_ID, x-auth-token: HDR_TOKEN,
//                                    x-req-id: REQ_ID (an echo), set-cookie sid=HDR_SID, server: SERVER_ID,
//                                    content-security-policy: "default-src 'self'; report-uri /csp?id=CSP_NONCE", and two
//                                    malformed headers (a number, a list with a non-string)
//   r(poll)     GET  /api/poll?traceNo=TRACE_NO&job=JOB_ID   x-trace: TRACE_NO, authorization: Bearer HDR_TOKEN,
//                                    x-req-id: REQ_ID, x-server: SERVER_ID, x-nonce: CSP_NONCE, cookie sid=HDR_SID
//   r(redirect) GET  /api/redirect   302, location: /landed?ticket=TICKET (document)
//   r(landed)   GET  /landed?ticket=TICKET (document; the HTML does not contain the ticket)
//   r(use)      POST /api/use        JSON {ticket: TICKET}
export const TRACE_NO = "3f9a0c7e5b1d2a4c6e8f0b1d";
export const JOB_ID = "job-5e7a9c1b3d";
export const HDR_TOKEN = "ht-8b6d4f2a0c9e7a5b";
export const REQ_ID = "req-1a2b3c4d5e6f";
export const HDR_SID = "hsid9c8b7a6f5e4d3c2b1a";
export const SERVER_ID = "srv-7c9e2a41b3";
export const CSP_NONCE = "n0nce5a7b9c1d3e";
export const TICKET = "a1b2c3d4e5f60718";

export async function buildHeaderSource(dir: string): Promise<string> {
  return buildBundle(dir, { name: "header", created: C, seed: 18 }, async (b) => {
    await b.request({
      url: `${ORIGIN}/api/batch`,
      method: "POST",
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ ok: true, job: JOB_ID }),
      reqHeaders: { "x-req-id": REQ_ID },
      respHeaders: {
        "x-trace-no": TRACE_NO,
        "x-job-id": JOB_ID,
        "x-auth-token": HDR_TOKEN,
        "x-req-id": REQ_ID,
        "set-cookie": `sid=${HDR_SID}; Path=/`,
        server: SERVER_ID,
        "content-security-policy": `default-src 'self'; report-uri /csp?id=${CSP_NONCE}`,
      },
      ts: C + 100,
    });
    // malformed headers in the stored event: a number and a list with a non-string member (untrusted input)
    const last = b.w.append((seq) => ({
      actor: "human",
      tab: "t1",
      cmd: null,
      ts: C + 150,
      mono: 1150,
      kind: "request",
      nav: null,
      id: `r-${seq}`,
      cdp: null,
      type: "xhr",
      method: "GET",
      url: `${ORIGIN}/api/odd`,
      urlFragment: null,
      initiator: null,
      request: { headers: {}, headersSource: "event", postData: null },
      response: { status: 200, statusText: "OK", headers: { "x-odd": 42, "x-list": [7, null, "  "], "": "x" }, headersSource: "event", mimeType: null, charset: null, protocol: null, remote: null, fromCache: false, fromServiceWorker: false, fromPrefetch: false, body: null, bodyMissing: { reason: "no-content", detail: null } },
      redirect: null,
      timing: null,
      outcome: "finished",
      error: null,
    }));
    if (typeof last["id"] !== "string") throw new Error("odd request not written");
    const qs = new URLSearchParams({ traceNo: TRACE_NO, job: JOB_ID }).toString();
    await b.request({
      url: `${ORIGIN}/api/poll?${qs}`,
      type: "fetch",
      mime: JSON_MIME,
      body: JSON.stringify({ state: "done" }),
      reqHeaders: { "x-trace": TRACE_NO, authorization: `Bearer ${HDR_TOKEN}`, "x-req-id": REQ_ID, "x-server": SERVER_ID, "x-nonce": CSP_NONCE, cookie: `sid=${HDR_SID}` },
      ts: C + 200,
    });
    await b.request({ url: `${ORIGIN}/api/redirect`, type: "document", status: 302, respHeaders: { location: `/landed?ticket=${TICKET}` }, bodyMissing: "redirect", ts: C + 300 });
    await b.request({ url: `${ORIGIN}/landed?ticket=${TICKET}`, type: "document", mime: "text/html", body: "<!doctype html><p>landing</p><script src=/landed.js></script>", ts: C + 400 });
    await b.request({ url: `${ORIGIN}/api/use`, method: "POST", type: "fetch", mime: JSON_MIME, body: JSON.stringify({ ok: true }), postData: JSON.stringify({ ticket: TICKET }), reqHeaders: { "content-type": JSON_MIME }, ts: C + 500 });
  });
}
