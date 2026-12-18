// The preload (test/setup.ts) gives every `bun test` run a $TABCAP_HOME, so the
// paths a test resolves from the process environment are never the user's own.

import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { paths } from "../../src/shared/paths.ts";

test("bun test never resolves the user's own tabcap directories", () => {
  const home = process.env["TABCAP_HOME"];
  expect(typeof home).toBe("string");
  expect(home).not.toBe("");
  const p = paths();
  for (const dir of [p.config, p.cache, p.data]) {
    expect(dir.startsWith(join(homedir(), ".config", "tabcap"))).toBe(false);
    expect(dir.startsWith(join(homedir(), ".local", "share", "tabcap"))).toBe(false);
    expect(dir.startsWith(String(home))).toBe(true);
  }
});
