// L2 for docs/04 §58 (docs/05 s84): `analyze compare` of a script's request against the page's own.
// Bundle B is the browser's recording of the s84 page; bundles A1 / A2 are `tabcap record -- curl …`
// (the script). Oracle: the range site's `seen` (every request as it arrived: path, headers, body) and its
// two rules (`/s84/b/*` is 403, `/s84/f/list` answers rows only for from = to = ""), never compare's output.
// Needs Chrome (TABCAP_CHROME) and curl.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BundleReader } from "../../src/bundle/reader.ts";
import { COMPARE_BODY, startCompareSite, type CompareSeen, type CompareSite } from "./site.ts";
import { cliFor, rec, recs, s, until } from "./_cli.ts";
import { removeHome } from "./_daemon.ts";

const CHROME = process.env["TABCAP_CHROME"] ?? "";
const CURL = Bun.which("curl");
const enabled = process.env["TABCAP_E2E"] === "1" && CHROME !== "" && CURL !== null;
const P = ["--session", "s"];

let home = "";
let work = "";
let site: CompareSite;
let bundleB = "";
const { tabcap, ok } = cliFor(() => home);
const textCli = cliFor(() => home, { nonJson: "exit" });

/** Headers curl must not set itself or that only describe the transport. */
const SKIP = new Set(["host", "content-length", "connection", "accept-encoding"]);

/** `tabcap record -o <dir> -- curl …` sending `body` to `path` with the headers of a seen request (minus `drop`, plus `extra`). */
async function curlBundle(name: string, path: string, body: string, from: CompareSeen, drop: string[], extra: Record<string, string> = {}): Promise<string> {
  const dir = join(work, name);
  const headers: Record<string, string> = { ...from.headers, ...extra };
  const args: string[] = [];
  for (const [k, v] of Object.entries(headers)) if (!SKIP.has(k) && !drop.includes(k)) args.push("-H", `${k}: ${v}`);
  const r = await tabcap(["record", "-o", dir, "--upstream", "none", "--", CURL ?? "curl", "-sS", "-o", join(work, `${name}.out`), "-X", "POST", ...args, "--data-binary", body, `${site.origin}${path}`]);
  if (!r.ok) throw new Error(`record ${name} failed: ${r.raw}`);
  return dir;
}

const rowKeys = (pair: Record<string, unknown>): string[] => recs(pair["differences"]).map((d) => `${s(d["where"])} ${s(d["name"])} ${s(d["kind"])}`).sort();
const pairsOf = (data: Record<string, unknown>): Record<string, unknown>[] => recs(data["pairs"]);

describe.skipIf(!enabled)("docs/04 §58 analyze compare L2 (s84)", () => {
  let browserSeen: CompareSeen;
  let browserListId = "";

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tabcap-e2e13a-"));
    work = mkdtempSync(join(tmpdir(), "tabcap-e2e13a-work-"));
    site = startCompareSite();
    await ok("daemon", "start");
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
    bundleB = s((await ok("net", "start", ...P))["bundle"]);
    await ok("navigate", `${site.origin}/s84`, ...P);
    await ok("evaluate", "document.getElementById('go').click(); 1", ...P);
    await until("the page's list request", () => site.seen.filter((x) => x.path === "/s84/f/list").length, (n) => n >= 1);
    await until("the page title", async () => (await ok("evaluate", "document.title", ...P))["value"], (v) => v === "rows 1");
    await ok("net", "stop", ...P);
    const got = site.seen.find((x) => x.path === "/s84/f/list");
    if (got === undefined) throw new Error("the page never sent /s84/f/list");
    browserSeen = got;
    const events = BundleReader.open(bundleB).requests();
    browserListId = events.find((e) => new URL(e.url).pathname === "/s84/f/list")?.id ?? "";
    if (browserListId === "") throw new Error("bundle B has no /s84/f/list");
  }, 90_000);

  afterAll(async () => {
    await tabcap(["daemon", "stop"]).catch(() => null);
    site.stop();
    removeHome(home, import.meta.file);
    removeHome(work, import.meta.file);
  });

  test("1. the page sent what the range's oracle says (precondition)", () => {
    expect(browserSeen.method).toBe("POST");
    expect(JSON.parse(browserSeen.body)).toEqual(COMPARE_BODY);
    expect(browserSeen.headers["x-flow"]).toBe("page");
    expect(browserSeen.headers["cookie"]).toBe(`sid=${site.sid}`);
  });

  let a1 = "";
  test("2. the wrong path: paired with the page's request; only the path, x-flow and sid differ; the body is the same", async () => {
    a1 = await curlBundle("a1", "/s84/b/list", JSON.stringify(COMPARE_BODY), browserSeen, ["x-flow", "cookie"]);
    const wrong = site.seen.find((x) => x.path === "/s84/b/list");
    expect(wrong?.body).toBe(browserSeen.body);
    expect(wrong?.headers["x-flow"]).toBeUndefined();
    expect(wrong?.headers["cookie"]).toBeUndefined();

    const data = await ok("analyze", "compare", a1, bundleB);
    expect(data["schema"]).toBe("tabcap-compare/0");
    const pairs = pairsOf(data);
    expect(pairs).toHaveLength(1);
    const p = pairs[0] ?? {};
    expect(rec(p["match"])["request"]).toBe(browserListId);
    expect(recs([rec(p["match"])]).length).toBe(1);
    const why = rec(p["match"])["why"];
    expect(why).toContain("method");
    expect(why).toContain("host");
    expect(rowKeys(p)).toEqual(["cookie sid only-b", "header x-flow only-b", "path 1 different"]);
    const path1 = recs(p["differences"]).find((d) => d["where"] === "path");
    expect(path1).toMatchObject({ a: "b", b: "f" });
    expect(rec(p["same"])["body"]).toBe(4);
    expect(rec(rec(p["responses"])["a"])["status"]).toBe(403);
    expect(rec(rec(p["responses"])["b"])["status"]).toBe(200);
  }, 60_000);

  test("3. the right path, the wrong values: from / to '00' differ, page is a string against a number; nothing else", async () => {
    const wrongBody = JSON.stringify({ acct: "6001", from: "00", to: "00", page: "1" });
    const a2 = await curlBundle("a2", "/s84/f/list", wrongBody, browserSeen, []);
    const sent = site.seen.filter((x) => x.path === "/s84/f/list").pop();
    expect(sent?.body).toBe(wrongBody);
    const data = await ok("analyze", "compare", a2, bundleB, "--b", browserListId);
    const p = pairsOf(data)[0] ?? {};
    expect(rowKeys(p)).toEqual(["body $.from different", "body $.page type", "body $.to different"]);
    const by = (n: string) => recs(p["differences"]).find((d) => d["name"] === n);
    expect(by("$.from")).toMatchObject({ a: "00", b: "" });
    expect(by("$.to")).toMatchObject({ a: "00", b: "" });
    expect(by("$.page")).toMatchObject({ a: "1", b: "1", aType: "string", bType: "number" });
    expect(recs(p["differences"]).some((d) => d["where"] === "path")).toBe(false);
    // the range's own rule says what the difference costs: the script got no rows
    expect(rec(rec(p["responses"])["a"])["status"]).toBe(200);
    expect(rec(p["same"])["body"]).toBe(1); // four leaves, three of them differ
  }, 60_000);

  test("4. --text lists the same rows; the cookie value is masked, --reveal shows it", async () => {
    const text = (await textCli.tabcap(["analyze", "compare", a1, bundleB, "--text"])).raw;
    expect(text).toContain("path 1  different");
    expect(text).toContain("header x-flow  only-b");
    expect(text).toContain("cookie sid  only-b");
    expect(text).toContain("<redacted:");
    expect(text.includes(site.sid)).toBe(false);
    const shown = (await textCli.tabcap(["analyze", "compare", a1, bundleB, "--text", "--reveal"])).raw;
    expect(shown).toContain(site.sid);
    const json = await tabcap(["analyze", "compare", a1, bundleB]);
    expect(json.raw.includes(site.sid)).toBe(false);
  });

  test("5. a request never pairs with itself; a request with no candidate is match null", async () => {
    const data = await ok("analyze", "compare", bundleB, bundleB);
    const pairs = pairsOf(data);
    expect(pairs.length).toBeGreaterThanOrEqual(2);
    for (const p of pairs) expect(rec(p["match"])["request"]).not.toBe(rec(p["a"])["request"]);
    const alone = pairsOf(await ok("analyze", "compare", a1, a1));
    expect(alone).toHaveLength(1);
    expect(alone[0]).toMatchObject({ b: null, match: null, differences: [] });
  });

  test("6. a request id that is not in the bundle is not-found; the bundles are not written", async () => {
    const before = BundleReader.open(bundleB).events.length;
    const bad = await tabcap(["analyze", "compare", a1, bundleB, "--b", "r-9999"]);
    expect(bad.error?.["code"]).toBe("not-found");
    expect(BundleReader.open(bundleB).events.length).toBe(before);
  });
});
