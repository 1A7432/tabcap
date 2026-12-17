// tabcap scripts start | stop | list | save (docs/04 §60, 1.3-C): the scripts
// a session's tabs parsed — `eval` / `new Function` / inline / worker code
// included — kept with their source. Explicit, default off, announced: the
// answers carry `instrumentation: ["debugger"]` and a notice that the
// debugger is on (page `debugger;` statements are skipped, the timing is
// observable). Stores only what the browser already ran: no analysis, no
// change to the page. Source text is page content: written to files, never
// read for meaning or echoed into an answer.

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BundleReader } from "../../bundle/reader.ts";
import { filterRows, planFiles, scriptRowOf, SCRIPTS_MAX, type ScriptRow } from "../../bundle/scripts.ts";
import { TabcapError } from "../../shared/envelope.ts";
import type { Daemon } from "../state.ts";
import { ScriptsWatch, SCRIPTS_NOTICE, SNAPSHOT_NOTE, snapshotScripts } from "../trace/scripts.ts";
import { checkSessionName, optBool, optStr, type Args } from "./args.ts";
import { redactUrl, revealOf } from "./liveredact.ts";

const INSTRUMENTATION = ["debugger"];

/** How pauses are handled while scripts mode is on (trace resumes them itself). */
function pausesOf(d: Daemon, session: string): string {
  return d.tracers.has(session) ? "trace mode handles debugger pauses (each is resumed)" : "skipped (Debugger.setSkipAllPauses)";
}

export async function scriptsStart(d: Daemon, _a: Args, session: string): Promise<unknown> {
  checkSessionName(session);
  const { t, tabs, debuggers } = d.need();
  const have = d.scripts.get(session);
  if (have !== undefined) return { session, alreadyOn: true, notice: SCRIPTS_NOTICE, instrumentation: INSTRUMENTATION, pauses: pausesOf(d, session), ...have.counts, recording: d.recorders.get(session)?.dir ?? null };
  const rec = d.recorders.get(session);
  if (rec === undefined) throw new TabcapError("not-found", `session "${session}" is not recording; scripts start stores the sources in the recording`, "Run `tabcap net start` first, then `tabcap scripts start` (before `navigate`, to get the page's first scripts); `tabcap scripts save --out <dir>` alone takes a one-off snapshot without a recording.");
  tabs.ensureSession(session);
  const w = await ScriptsWatch.start({
    session,
    t,
    tabs,
    hub: debuggers,
    recorder: () => d.recorders.get(session),
    paused: d.guard.isWaiting(session),
    isOwn: (sid, id) => t.ownScripts.isOwn(sid, id),
  });
  d.scripts.set(session, w);
  return { session, alreadyOn: false, notice: SCRIPTS_NOTICE, instrumentation: INSTRUMENTATION, pauses: pausesOf(d, session), targets: w.targets().length, limit: SCRIPTS_MAX, recording: rec.dir };
}

export async function scriptsStop(d: Daemon, _a: Args, session: string): Promise<unknown> {
  const w = d.scripts.get(session);
  if (w === undefined) throw new TabcapError("not-found", `scripts mode is not on in session "${session}"`, "Run `tabcap scripts start` first.");
  d.scripts.delete(session);
  await w.stop("scripts stop");
  return { session, stopped: true, ...w.counts, bundle: d.recorders.get(session)?.dir ?? d.lastBundles.get(session)?.dir ?? null };
}

/** Stop scripts mode of a session (session stop, browser stop), writing the sources in flight first. */
export async function stopScripts(d: Daemon, session: string, reason: string): Promise<void> {
  const w = d.scripts.get(session);
  if (w === undefined) return;
  d.scripts.delete(session);
  await w.stop(reason).catch(() => undefined);
}

function filterOf(a: Args): { dynamic: boolean; url: string | null; tab: string | null } {
  return { dynamic: optBool(a, "dynamic"), url: optStr(a, "url"), tab: optStr(a, "tab") };
}

/** A row as answered / written to index.json: URLs with sensitive query parameters redacted unless --reveal (docs/04 §8.3). */
function shown(d: Daemon, a: Args, r: ScriptRow): Record<string, unknown> {
  const reveal = revealOf(a);
  const c = { scrub: (s: string) => d.secrets.scrub(s) };
  const url = (u: string): string => (reveal || u === "" ? u : redactUrl(u, c));
  return {
    id: r.id,
    tab: r.tab,
    frame: r.frame,
    nav: r.nav,
    context: r.context,
    url: url(r.url),
    dynamic: r.dynamic,
    parsedBy: r.parsedBy === null ? null : { ...r.parsedBy, url: url(r.parsedBy.url) },
    language: r.language,
    length: r.length,
    sha256: r.sha256,
    ...(r.truncated ? { truncated: true } : {}),
    ...(r.sourceMissing === undefined ? {} : { sourceMissing: r.sourceMissing }),
  };
}

/** The recorded rows of the session's recording (open or last), after the sources in flight are stored. */
async function recordedRows(d: Daemon, session: string): Promise<{ rows: ScriptRow[]; bundle: string; recording: boolean; read: (blob: string) => Uint8Array | null }> {
  const rec = d.recorders.get(session) ?? d.lastBundles.get(session);
  if (rec === undefined) throw new TabcapError("not-found", `session "${session}" has no recording`, "Run `tabcap net start` and `tabcap scripts start`, load the page, then `tabcap scripts list`.");
  await d.scripts.get(session)?.drain();
  await rec.flushEvents();
  const reader = BundleReader.open(rec.dir);
  const rows = reader.events.map(scriptRowOf).filter((r): r is ScriptRow => r !== null);
  return { rows, bundle: rec.dir, recording: rec.recording, read: (blob) => reader.readBlob(blob) };
}

export async function scriptsList(d: Daemon, a: Args, session: string): Promise<unknown> {
  const { rows, bundle, recording } = await recordedRows(d, session);
  const w = d.scripts.get(session);
  const out = filterRows(rows, filterOf(a)).map((r) => shown(d, a, r));
  return {
    session,
    bundle,
    recording,
    scripts: w === undefined ? "off" : w.paused ? "paused" : "on",
    rows: out,
    totals: { rows: out.length, recorded: rows.length, dynamic: rows.filter((r) => r.dynamic).length },
    ...(w === undefined ? {} : { dropped: w.counts.dropped, pending: w.pending, gone: w.counts.gone }),
  };
}

/** The output directory must not exist or be empty (§60.1). */
function checkOut(out: string): void {
  if (!existsSync(out)) return;
  let empty = false;
  try {
    empty = statSync(out).isDirectory() && readdirSync(out).length === 0;
  } catch (e) {
    throw new TabcapError("io", `cannot read ${out}: ${e instanceof Error ? e.message : String(e)}`, "Pass a new directory with --out.");
  }
  if (!empty) throw new TabcapError("conflict", `${out} exists and is not an empty directory`, "Pass a new or empty directory with --out.");
}

type SaveRow = { row: ScriptRow; bytes: Uint8Array | null };

/** Write the files and index.json; known secret values replaced in the text (as `net body --file`). */
function writeOut(d: Daemon, a: Args, out: string, items: SaveRow[]): { files: number; rows: Record<string, unknown>[]; scrubbed: number } {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  // Scrub first: the file's own sha256 is what index.json names.
  const texts = items.map((x) => {
    if (x.bytes === null) return { x, bytes: null as Uint8Array | null, scrubbed: false, sha: null as string | null };
    const text = new TextDecoder().decode(x.bytes);
    const clean = d.secrets.scrub(text);
    const bytes = clean === text ? x.bytes : new TextEncoder().encode(clean);
    return { x, bytes, scrubbed: clean !== text, sha: createHash("sha256").update(bytes).digest("hex") };
  });
  const plan = planFiles(texts.map((tx) => ({ url: tx.x.row.url, sha256: tx.sha, tx })));
  let files = 0;
  let scrubbed = 0;
  const rows: Record<string, unknown>[] = [];
  for (const p of plan) {
    const tx = p.row.tx;
    if (p.file !== null && p.first && tx.bytes !== null) {
      writeFileSync(join(out, p.file), tx.bytes, { mode: 0o600 });
      files++;
    }
    if (tx.scrubbed) scrubbed++;
    rows.push({ ...shown(d, a, tx.x.row), sha256: tx.sha, file: p.file, ...(tx.scrubbed ? { scrubbed: true } : {}) });
  }
  writeFileSync(join(out, "index.json"), JSON.stringify(rows, null, 2) + "\n", { mode: 0o600 });
  return { files, rows, scrubbed };
}

export async function scriptsSave(d: Daemon, a: Args, session: string): Promise<unknown> {
  const out = optStr(a, "out");
  if (out === null || out === "") throw new TabcapError("usage", "missing --out <dir>", "e.g. tabcap scripts save --out ./scripts");
  checkOut(out);
  const f = filterOf(a);
  const w = d.scripts.get(session);
  if (w !== undefined) {
    const { rows, bundle, read } = await recordedRows(d, session);
    const items = filterRows(rows, f).map((row) => ({ row, bytes: row.blob === null ? null : read(row.blob) }));
    const res = writeOut(d, a, out, items);
    return { session, mode: "recorded", out, bundle, rows: res.rows.length, files: res.files, ...(res.scrubbed > 0 ? { scrubbed: res.scrubbed } : {}), dropped: w.counts.dropped, gone: w.counts.gone, instrumentation: INSTRUMENTATION };
  }
  // One-off snapshot: the debugger is on only for the time it takes.
  if (d.guard.isWaiting(session)) throw new TabcapError("waiting", `session "${session}" waits for the human; a snapshot would turn the debugger on in their tab`, "Run `tabcap handoff continue` once they are done, then `tabcap scripts save` again.");
  const { t, tabs, debuggers } = d.need();
  const only = f.tab === null ? tabs.sessionTabs(session) : [tabs.pick(session, f.tab)];
  if (only.length === 0) throw new TabcapError("no-tab", `session "${session}" has no tab`, "Open one with `tabcap navigate <url>` first.");
  const snap = await snapshotScripts({ t, tabs, hub: debuggers, only, isOwn: (sid, id) => t.ownScripts.isOwn(sid, id), navOf: (tab) => d.navOf(tab) });
  const rows: SaveRow[] = snap.scripts.map((s, i) => ({
    row: {
      id: `snap-${i + 1}`,
      seq: i + 1,
      tab: s.tab,
      frame: s.frame,
      nav: s.nav,
      context: s.p.context,
      scriptId: s.p.scriptId,
      url: s.p.url,
      dynamic: s.p.dynamic,
      parsedBy: s.p.parsedBy,
      language: s.p.language,
      length: s.length,
      sha256: s.source === null ? null : createHash("sha256").update(s.source).digest("hex"),
      truncated: s.truncated,
      blob: null,
      ...(s.source === null && s.p.language === "javascript" ? { sourceMissing: "gone" as const } : {}),
    },
    bytes: s.source,
  }));
  const res = writeOut(d, a, out, filterRows(rows.map((r) => ({ ...r, dynamic: r.row.dynamic, url: r.row.url, tab: r.row.tab })), f));
  return { session, mode: "snapshot", note: SNAPSHOT_NOTE, out, rows: res.rows.length, files: res.files, ...(res.scrubbed > 0 ? { scrubbed: res.scrubbed } : {}), gone: snap.counts.gone, instrumentation: INSTRUMENTATION, notice: SCRIPTS_NOTICE };
}
