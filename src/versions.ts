// Which Claude Code / Codex versions your agents actually run (the desktop apps and the CLIs differ), read from their
// transcripts, and which ones `npm run smoke` last passed with. An app update is what usually breaks gang, so the
// Health tab says when an agent runs a version newer than the last passing smoke test. Nothing runs on its own.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { tailFile } from "./jobs.ts";
import { GANG_HOME } from "./paths.ts";

export type Runtime = "claude" | "codex";
export type SmokePass = { at: number; versions: Record<Runtime, string[]> };
export const smokePassPath = () => process.env.GANG_SMOKE_PASS ?? join(GANG_HOME, "smoke-pass.json");

function head(path: string, bytes: number) {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(bytes); return b.subarray(0, readSync(fd, b, 0, bytes, 0)).toString("utf8"); } finally { closeSync(fd); }
}
/** The app version a transcript was written by: Claude stamps every line, Codex its first (session_meta). */
export function transcriptVersion(runtime: string, path: string | null | undefined): string | null {
  if (!path || !existsSync(path)) return null;
  try {
    if (runtime === "codex") return head(path, 64_000).match(/"cli_version":"([^"]+)"/)?.[1] ?? null;
    // the line's own field, not a "version" inside some tool output on it
    const lines = tailFile(path, 200_000).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"version"')) continue;
      try { const d = JSON.parse(lines[i]); if (typeof d.version === "string" && d.sessionId) return d.version; } catch {}
    }
    return null;
  } catch { return null; }
}

type Row = { runtime: string; transcript_path: string | null; last_seen: number };
export function versionsOf(rows: Row[]): Record<Runtime, Set<string>> {
  const out = { claude: new Set<string>(), codex: new Set<string>() };
  for (const r of rows) {
    if (r.runtime !== "claude" && r.runtime !== "codex") continue;
    const v = transcriptVersion(r.runtime, r.transcript_path);
    if (v) out[r.runtime].add(v);
  }
  return out;
}
/** Versions recorded in a gang database (read-only), from agents seen in the last `days`. */
export function versionsInDb(dbPath: string, days = 14): Record<Runtime, Set<string>> {
  if (!existsSync(dbPath)) return { claude: new Set(), codex: new Set() };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return versionsOf(db.prepare("SELECT runtime, transcript_path, last_seen FROM agents WHERE last_seen > ?").all(Date.now() - days * 86_400_000) as unknown as Row[]);
  } finally { db.close(); }
}

export function readSmokePass(): SmokePass | null {
  try { const p = JSON.parse(readFileSync(smokePassPath(), "utf8")); return p?.versions ? p : null; } catch { return null; }
}
/** After a passing smoke test: the versions it ran, plus the ones your agents run right now (nothing changed under them). */
export function recordSmokePass(...sets: Record<Runtime, Set<string>>[]) {
  const versions = { claude: [] as string[], codex: [] as string[] };
  for (const rt of ["claude", "codex"] as const) versions[rt] = [...new Set(sets.flatMap((s) => [...s[rt]]))].sort();
  writeFileSync(smokePassPath(), JSON.stringify({ at: Date.now(), versions }, null, 2) + "\n");
  return versions;
}
