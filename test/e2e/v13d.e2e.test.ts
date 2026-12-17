// L2 for 1.3-D host request budgets (docs/04 §61, docs/05 s87): Chrome for
// Testing, the real daemon, the range's startBudgetSite. Expected values come
// from the range's per-path request counter (`hits`: "nothing was sent" means
// the count did not move) and from the budget written into this test's own
// config.json (limit 3 in a 60 s window); never from tabcap's output.
// fetch.minIntervalMs is 0 here only to keep steps 1–4 well inside the 60 s
// window (the pacing floor itself is unit-tested in test/unit/budgets.test.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../../src/shared/json.ts";
import { startBudgetSite, type BudgetSite } from "./site.ts";
import { cliFor, rec, recs, s } from "./_cli.ts";
import { removeHome } from "./_daemon.ts";

const CHROME = process.env["TABCAP_CHROME"] ?? "";
const enabled = process.env["TABCAP_E2E"] === "1" && CHROME !== "";
const S = ["--session", "bud"];
const LIST = "/s87/api/list";

let home = "";
let site: BudgetSite;

const { tabcap, ok } = cliFor(() => home, { nonJson: "exit" });

function writeConfig(budgets: unknown): void {
  writeFileSync(join(home, "config", "config.json"), JSON.stringify({ fetch: { minIntervalMs: 0 }, budgets }, null, 2) + "\n");
}
const budget = (limit: number) => [{ name: "s87-list", host: "127.0.0.1", path: LIST, limit, windowS: 60, minIntervalMs: 0 }];
const hits = (p: string): number => site.hits.get(p) ?? 0;

function refOf(tree: string, role: string, name: string): string {
  const line = tree.split("\n").find((l) => l.includes(`${role} "${name}"`));
  const m = /\[(e\d+)\]/.exec(line ?? "");
  if (m === null || m[1] === undefined) throw new Error(`no ${role} "${name}" in:\n${tree}`);
  return m[1];
}

function guardBudgetEvents(bundle: string): Record<string, unknown>[] {
  return readFileSync(join(bundle, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l): unknown => JSON.parse(l))
    .filter(isRecord)
    .filter((e) => e["kind"] === "guard" && e["event"] === "budget" && rec(e["detail"])["rule"] === "host-budget")
    .map((e) => rec(e["detail"]));
}

async function statusBudget(): Promise<Record<string, unknown>> {
  const st = await ok("status");
  const b = recs(st["budgets"]).find((x) => x["name"] === "s87-list");
  if (b === undefined) throw new Error(`no s87-list in status: ${JSON.stringify(st["budgets"])}`);
  return b;
}

describe.skipIf(!enabled)("tabcap 1.3-D L2 (host request budgets, s87)", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tabcap-e2e13d-"));
    site = startBudgetSite();
    mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
    writeConfig(budget(3));
    await ok("daemon", "start");
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
  }, 90_000);

  afterAll(async () => {
    await tabcap(["daemon", "stop"]).catch(() => null);
    site.stop();
    removeHome(home, import.meta.file);
  });

  let bundle = "";

  test("steps 1–3: fetch counts down 2, 1, 0; the fourth fetch, a click and a navigation to the list are refused with nothing sent; another path is not", async () => {
    const started = Date.now();
    bundle = s((await ok("net", "start", ...S))["bundle"]);
    const nav = await ok("navigate", `${site.origin}/s87`, ...S);
    expect("budget" in nav || "budgetNote" in nav).toBe(false);
    // 1. three fetches to the list: remaining 2, 1, 0 (the range saw each one)
    const remaining: unknown[] = [];
    for (let i = 1; i <= 3; i++) {
      const f = await ok("fetch", LIST, "--method", "POST", ...S);
      remaining.push(rec(f["budget"])["remaining"]);
      expect(hits(LIST)).toBe(i);
    }
    expect(remaining).toEqual([2, 1, 0]);
    const other = await ok("fetch", "/s87/api/other", ...S);
    expect("budget" in other || "budgets" in other).toBe(false);
    expect(hits("/s87/api/other")).toBe(1);
    // 2. the fourth: guard.budget, until inside the 60 s window, the range still at 3
    const fourth = await tabcap(["fetch", LIST, "--method", "POST", ...S]);
    expect(fourth.ok).toBe(false);
    const err = rec(fourth.error);
    expect(err["code"]).toBe("guard.budget");
    expect([err["budget"], err["limit"], err["used"], err["windowS"]]).toEqual(["s87-list", 3, 3, 60]);
    const until = Number(err["until"]);
    expect(until).toBeGreaterThan(Date.now());
    expect(until).toBeLessThanOrEqual(started + 60_000 + 5_000);
    expect(s(err["next"])).not.toContain("config.json");
    expect(hits(LIST)).toBe(3);
    // 3. a click on 取页 (the tab is on the budget's host): refused, nothing sent; snapshot still answers
    const tree = s((await ok("snapshot", "--interactive", ...S))["tree"]);
    const click = await tabcap(["click", refOf(tree, "button", "取页"), ...S]);
    expect(rec(click.error)["code"]).toBe("guard.budget");
    await Bun.sleep(500);
    expect(hits(LIST)).toBe(3);
    // navigate to the list: refused; to another path of the host: allowed (it goes by its target)
    const toList = await tabcap(["navigate", `${site.origin}${LIST}`, ...S]);
    expect(rec(toList.error)["code"]).toBe("guard.budget");
    expect(hits(LIST)).toBe(3);
    const toOther = await ok("navigate", `${site.origin}/s87/api/other`, ...S);
    expect("budget" in toOther).toBe(false);
    expect(hits("/s87/api/other")).toBe(2);
    await ok("net", "stop", ...S);
    const events = guardBudgetEvents(bundle);
    expect(events.map((e) => [e["decision"], e["action"] ?? null])).toEqual([
      ["limit-reached", null],
      ["refused", "fetch"],
      ["refused", "click"],
      ["refused", "navigate"],
    ]);
  }, 120_000);

  test("step 4: status shows the budget used 3; a restarted daemon still counts 3", async () => {
    expect(await statusBudget()).toMatchObject({ name: "s87-list", limit: 3, used: 3, remaining: 0, windowS: 60 });
    await ok("daemon", "stop");
    await ok("daemon", "start");
    expect(await statusBudget()).toMatchObject({ used: 3, remaining: 0 });
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
    const again = await tabcap(["navigate", `${site.origin}${LIST}`, ...S]);
    expect(rec(again.error)["code"]).toBe("guard.budget");
    expect(hits(LIST)).toBe(3);
  }, 120_000);

  test("step 5: the page goes past the budget by itself: counted, `over` events, used > 3", async () => {
    writeConfig(budget(100));
    const b = s((await ok("net", "start", ...S))["bundle"]);
    await ok("navigate", `${site.origin}/s87/auto`, ...S);
    writeConfig(budget(3));
    await Bun.sleep(1500);
    await ok("navigate", "about:blank", ...S);
    await ok("net", "stop", ...S);
    const over = guardBudgetEvents(b).filter((e) => e["decision"] === "over");
    expect(over.length).toBeGreaterThan(0);
    expect(over.every((e) => Number(e["used"]) > 3 && e["budget"] === "s87-list" && typeof e["request"] === "string")).toBe(true);
    const st = await statusBudget();
    expect(Number(st["used"])).toBeGreaterThan(3);
    // the range received what was counted (or more: requests still in flight when the recording stopped)
    expect(hits(LIST)).toBeGreaterThanOrEqual(Number(st["used"]));
  }, 60_000);

  test("step 6: not recording, navigate to the budget's host: budgetNote", async () => {
    const nav = await ok("navigate", `${site.origin}/s87`, ...S);
    expect(s(nav["budgetNote"])).toContain("not recording");
  }, 60_000);

  test("step 7: a broken budgets entry: page commands answer bad-input naming the key", async () => {
    writeConfig([{ host: "127.0.0.1", limit: 3 }]);
    const noName = await tabcap(["navigate", `${site.origin}/s87`, ...S]);
    expect([rec(noName.error)["code"], rec(noName.error)["message"]]).toEqual(["bad-input", "config.json budgets[0].name is invalid"]);
    writeConfig([{ name: "s87-list", host: "127.0.0.1", limit: 0 }]);
    const zero = await tabcap(["navigate", `${site.origin}/s87`, ...S]);
    expect([rec(zero.error)["code"], rec(zero.error)["message"]]).toEqual(["bad-input", "config.json budgets[0].limit is invalid"]);
    const st = await ok("status");
    expect(recs(st["budgets"])).toEqual([]);
    expect(rec(st["config"])["warnings"]).toEqual(["config.json budgets[0].limit is invalid; page commands and fetches are refused until it is fixed"]);
  }, 60_000);
});
