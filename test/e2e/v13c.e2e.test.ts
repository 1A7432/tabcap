// L2 for 1.3-C `tabcap scripts` (Chrome for Testing, the real daemon, docs/05
// s86, docs/04 §60): every script the session's tabs parse — eval, new
// Function, //# sourceURL code, inline, external, worker — is recorded with
// its source; a one-off `scripts save` without `scripts start` snapshots the
// scripts still alive; page `debugger;` statements never leave the page
// paused (scripts only, trace + scripts, after either stops); trace mode and
// scripts mode share the Debugger domain without turning each other off.
// Oracle: the range (test/e2e/site.ts startScriptsSite): the pieces it issued
// per /s86/outer.js response (`issued`, `workers`), the bytes of every static
// script it served (`served`), the inline script literal (S86_INLINE). The
// new Function source is ECMA-262 CreateDynamicFunction's text in V8's
// parentheses (`fnSource`, see site.ts). Nothing expected here is read off
// tabcap. The anti-debug loop's elapsed time is printed, not asserted.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BundleReader } from "../../src/bundle/reader.ts";
import { startScriptsSite, type ScriptsSite } from "./site.ts";
import { cliFor, rec, recs, s, until } from "./_cli.ts";
import { removeHome } from "./_daemon.ts";

const CHROME = process.env["TABCAP_CHROME"] ?? "";
const enabled = process.env["TABCAP_E2E"] === "1" && CHROME !== "";

let home = "";
let site: ScriptsSite;
const { tabcap, ok } = cliFor(() => home, { nonJson: "exit" });
const S = ["--session", "s86"];
const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const timings: Record<string, number[]> = {};

/** Click a button of the page by its text (find → ref → click). */
async function clickText(text: string, session: string[]): Promise<void> {
  const ref = s(recs((await ok("find", text, ...session))["hits"])[0]?.["ref"]);
  await ok("click", ref, ...session);
}

/** Click 「反调试」 and wait until the page wrote one more run; the loop's elapsed ms. */
async function antiDebug(label: string, session: string[] = S): Promise<number> {
  const runs = Number((await ok("evaluate", "document.getElementById('s86-ms').dataset.runs", ...session))["value"]);
  await clickText("反调试", session);
  await until(`${label}: the anti-debug loop finished`, async () => Number((await ok("evaluate", "document.getElementById('s86-ms').dataset.runs", ...session))["value"]), (n) => n === runs + 1, 15_000);
  const ms = Number((await ok("evaluate", "document.getElementById('s86-ms').textContent", ...session))["value"]);
  (timings[label] ??= []).push(ms);
  return ms;
}

const pageDynamic = (rows: Record<string, unknown>[]) => rows.filter((r) => r["context"] === "page" && r["dynamic"] === true);
const sessionInstr = async (name: string): Promise<unknown> => recs((await ok("status"))["sessions"]).find((x) => x["session"] === name)?.["instrumentation"] ?? [];

describe.skipIf(!enabled)("v13c scripts (s86)", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tabcap-e2e13c-"));
    site = startScriptsSite();
    await ok("daemon", "start");
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
  }, 60_000);

  afterAll(async () => {
    await tabcap(["daemon", "stop"]).catch(() => null);
    site.stop();
    console.log("s86 anti-debug loop ms (200 debugger; statements):", JSON.stringify(timings));
    removeHome(home, import.meta.file);
  });

  let bundle = "";
  let out = "";
  /** The range's issue / worker piece of step 1's page load (the oracle of steps 2 and 7). */
  let issueAt = -1;
  let workerAt = -1;

  test("baseline: no debugger, the loop time", async () => {
    await ok("navigate", `${site.origin}/s86`, "--session", "s86base");
    for (let i = 0; i < 3; i++) await antiDebug("off", ["--session", "s86base"]);
    expect(await sessionInstr("s86base")).toEqual([]);
  }, 60_000);

  test("1. net start → scripts start → navigate: three dynamic page scripts by outer.js, the worker's eval", async () => {
    bundle = s((await ok("net", "start", ...S))["bundle"]);
    const st = await ok("scripts", "start", ...S);
    expect(st["instrumentation"]).toEqual(["debugger"]);
    expect(s(st["notice"])).toContain("debugger");
    issueAt = site.issued.length;
    workerAt = site.workers.length;
    await ok("navigate", `${site.origin}/s86`, ...S);
    const rows = await until(
      "the worker's eval is recorded",
      async () => recs((await ok("scripts", "list", "--dynamic", ...S))["rows"]),
      (r) => r.some((x) => x["context"] === "worker"),
    );
    const dyn = pageDynamic(rows);
    expect(dyn.length).toBe(3);
    expect(dyn.filter((r) => r["url"] === "s86-named.js").length).toBe(1);
    for (const r of dyn) expect(s(rec(r["parsedBy"])["url"])).toBe(`${site.origin}/s86/outer.js`);
    const w = rows.filter((x) => x["context"] === "worker");
    expect(w.length).toBe(1);
    expect(s(rec(w[0]?.["parsedBy"])["url"])).toBe(`${site.origin}/s86/worker.js`);
  }, 60_000);

  test("2. scripts save: recorded; the dynamic sources byte for byte, the static scripts, index.json sha256, no isolated rows", async () => {
    // tabcap's own evaluate in the page's main world: not a page script
    expect((await ok("evaluate", "'S86_TABCAP_EVAL'.length", ...S))["value"]).toBe(15);
    out = join(mkdtempSync(join(tmpdir(), "tabcap-s86out-")), "scripts");
    const r = await ok("scripts", "save", "--out", out, ...S);
    expect(r["mode"]).toBe("recorded");
    const index = recs(JSON.parse(readFileSync(join(out, "index.json"), "utf8")));
    const fileOf = (pred: (x: Record<string, unknown>) => boolean): string[] => index.filter(pred).map((x) => readFileSync(join(out, s(x["file"])), "utf8"));
    const issue = site.issued[issueAt];
    if (issue === undefined) throw new Error("the range issued no outer.js");
    const texts = index.filter((x) => x["file"] !== null).map((x) => readFileSync(join(out, s(x["file"])), "utf8"));
    expect(texts).toContain(issue.inner);
    expect(texts).toContain(issue.fnSource);
    expect(texts).toContain(issue.named);
    expect(texts).toContain(site.inline);
    expect(fileOf((x) => x["url"] === `${site.origin}/s86/outer.js`)).toEqual([site.served.get("/s86/outer.js") ?? "missing"]);
    expect(fileOf((x) => x["url"] === `${site.origin}/s86/worker.js`)).toEqual([site.served.get("/s86/worker.js") ?? "missing"]);
    expect(texts).toContain(site.workers[workerAt] ?? "missing");
    for (const x of index) {
      if (x["file"] === null) continue;
      expect(sha(readFileSync(join(out, s(x["file"]))))).toBe(s(x["sha256"]));
      expect(s(x["file"])).toMatch(/^\d{4}-[A-Za-z0-9._-]{1,60}-[0-9a-f]{8}\.js$/);
    }
    expect(index.some((x) => x["context"] === "isolated")).toBe(false);
    expect(texts.some((t) => t.includes("S86_TABCAP_EVAL"))).toBe(false);
  }, 60_000);

  test("3. 反调试 with scripts on: the loop runs through (no pause left), evaluate still works", async () => {
    for (let i = 0; i < 3; i++) await antiDebug("scripts");
    expect((await ok("evaluate", "1 + 1", ...S))["value"]).toBe(2);
  }, 60_000);

  test("4. status / browser status carry debugger; after scripts stop they do not; the loop still runs", async () => {
    expect(await sessionInstr("s86")).toEqual(["debugger"]);
    const bs = await ok("browser", "status");
    expect(bs["instrumentation"]).toEqual(["debugger"]);
    expect(bs["debugger"]).toEqual(["s86"]);
    const stop = await ok("scripts", "stop", ...S);
    expect(stop["stopped"]).toBe(true);
    expect(await sessionInstr("s86")).toEqual([]);
    expect((await ok("browser", "status"))["instrumentation"]).toEqual([]);
    await antiDebug("after-scripts-stop");
  }, 60_000);

  test("5. one-off snapshot in another session: mode snapshot, the kept eval is there, the note; debugger off after", async () => {
    const S2 = ["--session", "s86b"];
    await ok("navigate", `${site.origin}/s86`, ...S2);
    const issue = site.issued[site.issued.length - 1];
    if (issue === undefined) throw new Error("no issue");
    const out2 = join(mkdtempSync(join(tmpdir(), "tabcap-s86snap-")), "snap");
    const r = await ok("scripts", "save", "--out", out2, ...S2);
    expect(r["mode"]).toBe("snapshot");
    expect(s(r["note"])).toContain("snapshot");
    expect(r["instrumentation"]).toEqual(["debugger"]);
    const index = recs(JSON.parse(readFileSync(join(out2, "index.json"), "utf8")));
    const texts = index.filter((x) => x["file"] !== null).map((x) => readFileSync(join(out2, s(x["file"])), "utf8"));
    expect(texts).toContain(issue.inner);
    expect(await sessionInstr("s86b")).toEqual([]);
    // A non-empty --out is refused.
    const again = await tabcap(["scripts", "save", "--out", out2, ...S2]);
    expect(again.ok).toBe(false);
    expect(rec(again.error)["code"]).toBe("conflict");
  }, 60_000);

  test("6. trace and scripts together: neither turns the other off; the loop never stays paused", async () => {
    await ok("trace", "start", "--no-decode", ...S);
    await ok("scripts", "start", ...S);
    await ok("reload", ...S);
    await antiDebug("trace+scripts");
    await ok("scripts", "stop", ...S);
    expect((await ok("trace", "status", ...S))["trace"]).toBe("on");
    const before = Number(rec((await ok("trace", "list", ...S))["totals"])["reads"]);
    await clickText("读信号", S);
    await until("trace still records signal reads", async () => Number(rec((await ok("trace", "list", ...S))["totals"])["reads"]), (n) => n > before, 15_000);
    await antiDebug("trace-only");
    // The other way round: scripts on, trace off; scripts keeps recording, the loop still runs.
    await ok("scripts", "start", ...S);
    await ok("trace", "stop", ...S);
    expect(await sessionInstr("s86")).toEqual(["debugger"]);
    const n0 = recs((await ok("scripts", "list", ...S))["rows"]).length;
    await ok("reload", ...S);
    await until("scripts keeps recording after trace stop", async () => recs((await ok("scripts", "list", ...S))["rows"]).length, (n) => n >= n0 + 3, 15_000);
    await antiDebug("scripts-after-trace-stop");
    await ok("scripts", "stop", ...S);
  }, 90_000);

  test("7. net stop: every script blob reads back with its sha256; the dynamic scripts share outer.js's nav", async () => {
    await ok("net", "stop", ...S);
    const r = BundleReader.open(bundle);
    const scripts = r.events.filter((e) => e.kind === "script");
    expect(scripts.length).toBeGreaterThan(0);
    for (const e of scripts) {
      if (e["blob"] === null) continue;
      const bytes = r.readBlob(s(e["blob"]));
      if (bytes === null) throw new Error(`blob ${s(e["blob"])} missing`);
      expect(sha(bytes)).toBe(s(e["sha256"]));
    }
    const issue = site.issued[issueAt];
    if (issue === undefined) throw new Error("no issue");
    const outer = r.events.find((e) => e.kind === "request" && e["url"] === `${site.origin}/s86/outer.js`);
    const nav = outer?.["nav"];
    expect(typeof nav).toBe("string");
    const mine = scripts.filter((e) => e["context"] === "page" && e["dynamic"] === true && typeof e["blob"] === "string" && new TextDecoder().decode(r.readBlob(s(e["blob"])) ?? new Uint8Array()).includes(issue.nonce));
    // A later `scripts start` on the same document records its live scripts again (a new window): same script ids.
    expect(new Set(mine.map((e) => s(e["scriptId"]))).size).toBe(3);
    for (const e of mine) expect(e["nav"]).toBe(nav);
    expect(existsSync(join(out, "index.json"))).toBe(true);
  }, 60_000);
});
