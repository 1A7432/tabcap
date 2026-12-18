// L2 for docs/04 §62 (docs/05 s88): `bundle export samples` over recordings of a challenge a page script
// answers with a cookie. Oracle: the range site's own record of every round (`site.rounds`: the 412 page,
// the outer script, the inner source it evals, the server cookie and the answer it expects back).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S88_OK, startSamplesSite, type SamplesRound, type SamplesSite } from "./site.ts";
import { cliFor, rec, recs, s } from "./_cli.ts";
import { removeHome } from "./_daemon.ts";

const CHROME = process.env["TABCAP_CHROME"] ?? "";
const enabled = process.env["TABCAP_E2E"] === "1" && CHROME !== "";

let home = "";
let work = "";
let site: SamplesSite;
const bundles: string[] = [];
/** The range's record of the rounds in `bundles`, in the same order. */
const wanted: SamplesRound[] = [];
const { tabcap, ok } = cliFor(() => home);
const read = (...p: string[]): string => readFileSync(join(...p), "utf8");
const readJson = (...p: string[]): Record<string, unknown> => rec(JSON.parse(read(...p)));

/** One recording of one round: a new session, the challenge, the reload, the page behind it. */
async function recordRound(session: string, withScripts: boolean): Promise<{ bundle: string; gone: number }> {
  const S = ["--session", session];
  const bundle = s((await ok("net", "start", ...S))["bundle"]);
  if (withScripts) await ok("scripts", "start", ...S);
  await ok("navigate", `${site.origin}/s88/`, ...S);
  await ok("wait", "--text", S88_OK, ...S);
  const stopped = withScripts ? await ok("scripts", "stop", ...S) : {};
  await ok("net", "stop", ...S);
  await ok("session", "stop", session);
  site.expire();
  return { bundle, gone: typeof stopped["gone"] === "number" ? stopped["gone"] : 0 };
}

describe.skipIf(!enabled)("docs/04 §62 paired samples L2 (s88)", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tabcap-e2e13e-"));
    work = mkdtempSync(join(tmpdir(), "tabcap-e2e13e-work-"));
    site = startSamplesSite();
    await ok("daemon", "start");
    await ok("browser", "start", "--proxy", "none", "--executable-path", CHROME);
    // The page reloads the moment its script has run. A source `scripts` asks for can lose that race
    // (`gone`, docs/04 §60.2: seen on a loaded Linux runner, one round in a shard run); such a recording
    // says so itself and the round is recorded again, as the guide tells its reader to (§62.2).
    for (const name of ["s88a", "s88b", "s88c"]) {
      for (let attempt = 1; ; attempt++) {
        const r = await recordRound(`${name}${attempt}`, true);
        const round = site.rounds[site.rounds.length - 1];
        if (round === undefined) throw new Error("the range saw no round");
        if (r.gone === 0) {
          bundles.push(r.bundle);
          wanted.push(round);
          break;
        }
        console.warn(`[v13e] ${name} attempt ${attempt}: ${r.gone} script source(s) gone before they were read; recording the round again`);
        if (attempt === 3) throw new Error(`${name}: script sources gone in 3 recordings in a row`);
      }
    }
  }, 120_000);

  afterAll(async () => {
    await tabcap(["daemon", "stop"]).catch(() => null);
    site.stop();
    removeHome(home, import.meta.file);
    removeHome(work, import.meta.file);
  });

  test("1. three recordings give three rounds: the 412 page, the outer and the inner script, the computed cookie", async () => {
    expect(wanted.length).toBe(3);
    const out = join(work, "samples");
    const a = await ok("bundle", "export", "samples", ...bundles, "--cookie", "s88t,s88s", "--out", out);
    expect(a["rounds"]).toBe(3);
    for (let i = 0; i < 3; i++) {
      const want = wanted[i];
      if (want === undefined) throw new Error("no such round");
      const dir = join(out, String(i + 1));
      expect(read(dir, "challenge.html")).toBe(want.page);
      const scripts = readdirSync(join(dir, "scripts")).map((f) => read(dir, "scripts", f));
      expect(scripts).toContain(want.outer);
      expect(scripts).toContain(want.inner);
      const cookies = rec(readJson(dir, "cookies.json")["cookies"]);
      expect(rec(cookies["s88t"])["value"]).toBe(want.expectedT);
      expect(rec(rec(cookies["s88t"])["source"])["kind"]).toBe("script");
      expect(rec(cookies["s88s"])["value"]).toBe(want.s88s);
      expect(rec(rec(cookies["s88s"])["source"])["kind"]).toBe("set-cookie");
      const meta = readJson(dir, "meta.json");
      expect(rec(meta["document"])["status"]).toBe(412);
      expect(rec(meta["after"])["status"]).toBe(200);
      expect(typeof meta["userAgent"]).toBe("string");
      expect(meta["dynamicScripts"]).toBe(1);
    }
    expect(recs(readJson(out, "index.json")["rounds"]).length).toBe(3);
  });

  test("2. the answer carries no cookie value", async () => {
    const a = await tabcap(["bundle", "export", "samples", ...bundles, "--cookie", "s88t,s88s", "--out", join(work, "samples-2")]);
    expect(a.ok).toBe(true);
    for (const r of site.rounds) {
      expect(a.raw).not.toContain(r.expectedT);
      expect(a.raw).not.toContain(r.s88s);
    }
  });

  test("3. a round recorded without `scripts start`: everything but the dynamic script", async () => {
    const { bundle } = await recordRound("s88d", false);
    const want = site.rounds[site.rounds.length - 1];
    if (want === undefined) throw new Error("no fourth round");
    const out = join(work, "samples-3");
    const a = await ok("bundle", "export", "samples", bundle, "--cookie", "s88t", "--out", out);
    expect(a["rounds"]).toBe(1);
    expect(readJson(out, "1", "meta.json")["dynamicScripts"]).toBe("not-recorded");
    expect(read(out, "1", "challenge.html")).toBe(want.page);
    // The page reloads as soon as its script ran, and the recording sometimes has that script's response without
    // a body (bodyMissing "navigated", measured about one round in eight); without `scripts start` there is then
    // no other copy. Either the outer script is there byte for byte, or the row says why it is not.
    const listed = recs(readJson(out, "1", "meta.json")["scripts"]);
    expect(listed.length).toBe(1);
    if (listed[0]?.["file"] === null) expect(listed[0]?.["bodyMissing"]).toBe("navigated");
    else expect(readdirSync(join(out, "1", "scripts")).map((f) => read(out, "1", "scripts", f))).toEqual([want.outer]);
    expect(rec(rec(readJson(out, "1", "cookies.json")["cookies"])["s88t"])["value"]).toBe(want.expectedT);
  });

  test("4. no such cookie is zero rounds with a note; a non-empty --out is a conflict", async () => {
    const first = bundles[0] ?? "";
    const none = await ok("bundle", "export", "samples", first, "--cookie", "nosuch", "--out", join(work, "samples-4"));
    expect(none["rounds"]).toBe(0);
    expect(s(none["note"])).toContain("nosuch");
    writeFileSync(join(work, "samples-4", "extra.txt"), "x");
    const busy = await tabcap(["bundle", "export", "samples", first, "--cookie", "s88t", "--out", join(work, "samples-4")]);
    expect(busy.error?.["code"]).toBe("conflict");
    const usage = await tabcap(["bundle", "export", "samples", first, "--out", join(work, "samples-5")]);
    expect(usage.error?.["code"]).toBe("usage");
  });
});
