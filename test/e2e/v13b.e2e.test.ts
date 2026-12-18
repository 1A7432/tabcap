// L2 for 1.3-B (docs/04 §59, docs/05 s85): `analyze deps` finds a value the
// page took from an earlier response HEADER, `analyze chain` lists the step
// that provides it, and the client `replay export-python` generates takes it
// from that reply's headers. Recorded on startHeaderSourceSite with Chrome for
// Testing and the real daemon. Expected values come from the range site, never
// from tabcap: `issued` (every x-trace-no the site handed out), `tickets`
// (every ticket it put into a location header), `polls` / `uses` (what the
// page sent back with them).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BundleReader } from "../../src/bundle/reader.ts";
import { isRecord } from "../../src/shared/json.ts";
import { MUST_RUN, need, packageReason, pyCompile, runInPackageAsync, syncPackage } from "../unit/_python.ts";
import { startHeaderSourceSite, type HeaderSourceSite } from "./site.ts";
import { cliFor, rec, recs, s } from "./_cli.ts";
import { removeHome } from "./_daemon.ts";

const CHROME = process.env["TABCAP_CHROME"] ?? "";
const enabled = process.env["TABCAP_E2E"] === "1" && CHROME !== "";
const MAIN = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

let home = "";
let site: HeaderSourceSite;
/** The bundle of the batch → poll recording (step 1), reused by steps 2 and 4. */
let pollBundle = "";

const { tabcap, ok } = cliFor(() => home, { nonJson: "exit" });

function refOf(tree: string, role: string, name: string): string {
  const m = new RegExp(`${role} "${name}[^"]*"[^\\n]*\\[(e\\d+)\\]`).exec(tree);
  if (m?.[1] === undefined) throw new Error(`no ${role} "${name}" in:\n${tree}`);
  return m[1];
}

type Input = { location: string; name: string; class: string; primary: Record<string, unknown> | null; sources: Record<string, unknown>[] };

function inputOf(deps: Record<string, unknown>, id: string, location: string, name: string): Input {
  const q = recs(deps["requests"]).find((r) => r["id"] === id);
  const i = recs(q?.["inputs"]).find((x) => x["location"] === location && (x["path"] ?? x["name"]) === name);
  if (i === undefined) throw new Error(`no ${location} ${name} in ${id}: ${JSON.stringify(q?.["inputs"])}`);
  return { location: s(i["location"]), name: s(i["name"]), class: s(i["class"]), primary: isRecord(i["primary"]) ? i["primary"] : null, sources: recs(i["sources"]) };
}

const pathOf = (url: string): string => new URL(url).pathname;

/**
 * `replay serve --order strict` on a free port; stop() answers the order report of the stop envelope.
 * SIGTERM ends it, except on Windows, where a kill leaves no envelope: there it runs its `--once`
 * seconds out (the client is done long before) and stop() waits for that.
 */
const WIN = process.platform === "win32";
async function serveStrict(bundle: string, include: string): Promise<{ url: string; stop: () => Promise<Record<string, unknown>> }> {
  const proc = Bun.spawn(["bun", MAIN, "replay", "serve", bundle, "--port", "0", "--once", WIN ? "30" : "120", "--json", "--order", "strict", "--order-include", include], { env: { ...process.env, TABCAP_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (!buf.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`replay serve exited early: ${buf}`);
    buf += dec.decode(value);
  }
  const first: unknown = JSON.parse(buf.slice(0, buf.indexOf("\n")));
  return {
    url: s(rec(rec(first)["data"])["url"]),
    stop: async () => {
      if (!WIN) proc.kill("SIGTERM");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
      }
      await proc.exited;
      const last: unknown = JSON.parse(buf.trim().split("\n").pop() ?? "{}");
      return rec(rec(rec(last)["data"])["order"]);
    },
  };
}

describe.skipIf(!enabled)("tabcap 1.3-B L2 (deps response-header source, docs/05 s85)", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tabcap-e2e13b-"));
    site = startHeaderSourceSite();
    await ok("daemon", "start");
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
  }, 60_000);

  afterAll(async () => {
    await tabcap(["daemon", "stop"]).catch(() => null);
    site.stop();
    removeHome(home, import.meta.file, { bundles: true });
  });

  test("1. batch → poll: traceNo and x-trace come from the batch reply's x-trace-no header, not computed-in-page", async () => {
    const S = ["--session", "s85"];
    pollBundle = s((await ok("net", "start", ...S))["bundle"]);
    await ok("navigate", `${site.origin}/s85`, ...S);
    const tree = s((await ok("snapshot", "--interactive", ...S))["tree"]);
    await ok("click", refOf(tree, "button", "批量"), ...S);
    await ok("wait", "--text", "polled done", ...S);
    await ok("net", "stop", ...S);

    // the site's journal: one x-trace-no handed out, sent back once in the query and once in x-trace
    expect(site.issued.length).toBe(1);
    const issued = site.issued[0] ?? "";
    expect(issued).toMatch(/^[0-9a-f]{24}$/);
    expect(site.polls).toEqual([{ traceNo: issued, header: issued }]);

    const reqs = BundleReader.open(pollBundle).requests();
    const batch = reqs.find((r) => pathOf(r.url) === "/s85/batch");
    const poll = reqs.find((r) => pathOf(r.url) === "/s85/poll");
    if (batch === undefined || poll === undefined) throw new Error("batch / poll not recorded");
    const deps = await ok("analyze", "deps", pollBundle, "--request", poll.id, "--reveal");
    for (const [loc, n] of [["query", "traceNo"], ["header", "x-trace"]] as const) {
      const i = inputOf(deps, poll.id, loc, n);
      expect([n, i.class, i.primary]).toEqual([n, "response-header", { kind: "response-header", request: batch.id, header: "x-trace-no", match: "exact" }]);
    }
    expect(recs(deps["unresolved"]).some((u) => u["name"] === "traceNo" || u["name"] === "x-trace")).toBe(false);
    // --reveal: the request URL deps reports carries the very value the site issued
    const q = recs(deps["requests"]).find((r) => r["id"] === poll.id);
    expect(new URL(s(q?.["url"])).searchParams.get("traceNo")).toBe(issued);
  }, 90_000);

  test("2. analyze chain --request <poll>: the batch step provides response-header x-trace-no", async () => {
    const reqs = BundleReader.open(pollBundle).requests();
    const batch = reqs.find((r) => pathOf(r.url) === "/s85/batch");
    const poll = reqs.find((r) => pathOf(r.url) === "/s85/poll");
    if (batch === undefined || poll === undefined) throw new Error("batch / poll not recorded");
    const chain = await ok("analyze", "chain", pollBundle, "--request", poll.id);
    const steps = recs(chain["steps"]);
    expect(steps.map((x) => x["id"])).toEqual([batch.id, poll.id]);
    const provides = recs(steps[0]?.["provides"]);
    expect(provides).toContainEqual({ kind: "response-header", to: { request: poll.id, location: "query", name: "traceNo" }, header: "x-trace-no", match: "exact" });
    expect(provides).toContainEqual({ kind: "response-header", to: { request: poll.id, location: "header", name: "x-trace" }, header: "x-trace-no", match: "exact" });
    expect(recs(chain["todo"])).toEqual([]);
    const text = await tabcap(["analyze", "chain", pollBundle, "--request", poll.id, "--text"]);
    expect(text.exit).toBe(0);
    expect(text.raw).toContain(`provides response-header x-trace-no → ${poll.id} query traceNo`);
  }, 60_000);

  test("3. redirect → landed → use: the ticket comes from the location header (a value inside a longer header value)", async () => {
    const S = ["--session", "s85r"];
    const bundle = s((await ok("net", "start", ...S))["bundle"]);
    await ok("navigate", `${site.origin}/s85/redirect`, ...S);
    await ok("wait", "--text", "used true", ...S);
    await ok("net", "stop", ...S);

    expect(site.tickets.length).toBe(1);
    const ticket = site.tickets[0] ?? "";
    expect(site.uses).toEqual([{ ticket }]);
    const reqs = BundleReader.open(bundle).requests();
    const redirect = reqs.find((r) => pathOf(r.url) === "/s85/redirect");
    const use = reqs.find((r) => pathOf(r.url) === "/s85/use");
    if (redirect === undefined || use === undefined) throw new Error(`redirect / use not recorded: ${reqs.map((r) => `${r.id} ${r.response?.status} ${r.url}`).join(", ")}`);
    expect(redirect.response?.status).toBe(302);
    expect(redirect.response?.headers["location"]).toBe(`/s85/landed?ticket=${ticket}`);
    const deps = await ok("analyze", "deps", bundle, "--request", use.id);
    const t = inputOf(deps, use.id, "body", "$.ticket");
    expect(t.class).toBe("response-header");
    expect(t.primary).toEqual({ kind: "response-header", request: redirect.id, header: "location", match: "embedded" });
  }, 90_000);

  test("4. export-python: the generated client takes the poll values from the batch reply's header; verify() passes against replay serve --order strict with no difference", async () => {
    const reqs = BundleReader.open(pollBundle).requests();
    const batch = reqs.find((r) => pathOf(r.url) === "/s85/batch");
    const poll = reqs.find((r) => pathOf(r.url) === "/s85/poll");
    if (batch === undefined || poll === undefined) throw new Error("batch / poll not recorded");
    const out = join(home, "s85-client");
    const e = await ok("replay", "export-python", pollBundle, "-o", out, "--request", poll.id);
    expect(rec(e["chain"])).toMatchObject({ target: poll.id, steps: [batch.id, poll.id] });
    const v: unknown = JSON.parse(readFileSync(join(out, "verify_expected.json"), "utf8"));
    const steps = isRecord(v) && Array.isArray(v["steps"]) ? v["steps"].filter(isRecord) : [];
    const derived = rec(steps[1]?.["derived"]);
    expect(Object.values(derived)).toEqual([
      { from: batch.id, as: "text", header: "x-trace-no" },
      { from: batch.id, as: "text", header: "x-trace-no" },
    ]);
    const client = readFileSync(join(out, "client.py"), "utf8");
    expect(client.includes(site.issued[0] ?? "-")).toBe(false);
    expect(pyCompile(["client.py", "conftest.py", "test_replay.py"].map((f) => join(out, f)))).toBeNull();

    const PY = packageReason();
    if (PY !== null && !MUST_RUN) {
      console.warn(`[v13b] verify() run 待验: ${PY}`);
      return;
    }
    need(PY);
    need(syncPackage(out));
    const srv = await serveStrict(pollBundle, "/s85/batch,/s85/poll");
    let order: Record<string, unknown> = {};
    try {
      const p = await runInPackageAsync(out, ["python", "client.py", "verify", "--base-url", srv.url]);
      console.log(`[v13b] verify():\n${p.out}`);
      expect(p.err).toBe("");
      expect(p.code).toBe(0);
      expect(p.out).toContain("verify: 2 step(s), 2 pass, 0 fail");
    } finally {
      order = await srv.stop();
    }
    // the poll the client sent carries the recorded value (replay serve hands out the recorded x-trace-no)
    expect(order).toMatchObject({ ok: true, expected: 2, received: 2, matched: 2, missing: [], extra: [], changed: [], moved: [] });
  }, 120_000);

  test("daemon stop leaves no browser process of this TABCAP_HOME", async () => {
    await ok("daemon", "stop");
    let left = "";
    for (let i = 0; i < 50; i++) {
      left = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString().split("\n").filter((l) => l.includes("Chrome for Testing") && l.includes(home)).join("\n").trim();
      if (left === "") break;
      await Bun.sleep(100);
    }
    expect(left).toBe("");
  }, 30_000);
});
