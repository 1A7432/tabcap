// Preloaded by `bun test` (bunfig.toml). Every test run gets its own
// $TABCAP_HOME unless the caller set one, so no test, and nothing a test
// spawns with the inherited environment, can open the user's real store,
// config or bundles. Without it a store migration on a branch was applied to
// a developer's ~/.config/tabcap/state.db by a plain `bun test` (2026-12-17).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.env["TABCAP_HOME"] === undefined || process.env["TABCAP_HOME"] === "") {
  const dir = mkdtempSync(join(tmpdir(), "tabcap-test-"));
  process.env["TABCAP_HOME"] = dir;
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A file still open on Windows: the OS temp cleanup takes it.
    }
  });
}
