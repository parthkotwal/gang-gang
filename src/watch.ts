// Background checks the hub runs while it's up: Codex usage limits (no hook fires for them), reset reminders,
// agents shown as working whose turn actually ended, and gang's own health.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { Core } from "./core.ts";
import type { Agent } from "./db.ts";
import { now } from "./db.ts";
import { tailFile } from "./jobs.ts";
import { codexResetAt, rolloutEvents } from "./limits.ts";
import { refreshHealth } from "./health.ts";

const FIRST_LOOK = 256_000; // bytes of history to read the first time a transcript is seen

/** Read what was appended to `path` since the last call (the tail of it, the first time). */
export class Tailer {
  offsets = new Map<string, number>();
  read(path: string): string[] {
    if (!existsSync(path)) return [];
    const size = statSync(path).size;
    let from = this.offsets.get(path);
    const first = from === undefined || from > size;
    if (first) from = Math.max(0, size - FIRST_LOOK);
    from = from!;
    if (from === size) return [];
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      const text = buf.toString("utf8");
      // keep a partial last line for next time
      const cut = text.lastIndexOf("\n");
      this.offsets.set(path, cut < 0 ? from : from + Buffer.byteLength(text.slice(0, cut + 1)));
      const lines = (cut < 0 ? "" : text.slice(0, cut)).split("\n");
      return first && from > 0 ? lines.slice(1) : lines; // the first line of a mid-file read is partial
    } finally { closeSync(fd); }
  }
}

/** Codex: a usage limit only shows up in the transcript. Mark the agent; clear it when a later turn starts. */
export function scanCodexLimits(core: Core, tailer: Tailer) {
  for (const a of core.agents()) {
    if (a.runtime !== "codex" || !a.transcript_path) continue;
    const evs = rolloutEvents(tailer.read(a.transcript_path));
    const last = evs.at(-1);
    if (!last) continue;
    const cur = core.agent(a.team, a.name)!;
    if (last.kind === "limit") {
      // hooks fired after the error (a new turn whose lines we haven't read yet): it's already going again
      const movedOn = cur.last_seen > last.ts + 60_000 && cur.status !== "asleep";
      if (last.ts > now() - 86_400_000 && !movedOn) core.markLimited(cur, codexResetAt(last.message, last.ts), last.message);
    } else if (cur.limited_until) core.clearLimit(cur);
  }
}

/** Did this transcript's last turn finish? (null = can't tell) */
export function turnEnded(a: Agent): boolean | null {
  if (!a.transcript_path || !existsSync(a.transcript_path)) return null;
  const lines = tailFile(a.transcript_path, 200_000).split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let d: any; try { d = JSON.parse(lines[i]); } catch { continue; }
    if (a.runtime === "codex") {
      const t = d.payload?.type;
      if (t === "task_complete" || t === "turn_aborted") return true;
      if (t === "task_started") return false;
    } else {
      if (d.type === "system" && (d.subtype === "stop_hook_summary" || d.subtype === "turn_duration")) return true;
      if (d.type === "assistant" || (d.type === "user" && !d.isMeta)) return false;
    }
  }
  return null;
}

/** An agent shown as working whose turn ended (the app closed mid-turn, an error, a missed hook): show it as asleep. */
export function reconcileStatus(core: Core) {
  const t = now();
  for (const a of core.agents()) {
    if (a.status !== "working" || (a.session_id && core.waiters.has(a.session_id))) continue;
    if (t - a.last_seen < 2 * 60_000) continue;
    let mtime = 0;
    try { mtime = a.transcript_path ? statSync(a.transcript_path).mtimeMs : 0; } catch {}
    if (t - mtime < 2 * 60_000) continue;
    const ended = turnEnded(a);
    const quiet = t - Math.max(mtime, a.last_seen) > 45 * 60_000;
    if (ended === true || (ended === null && quiet)) {
      core.setStatus(a, "asleep");
      core.activity(a.team, "status", a.name, null, ended ? "its turn had already ended; now shown as asleep" : "no activity for 45 min; now shown as asleep");
    }
  }
}

export function startWatch(core: Core, opts: { fastMs?: number; slowMs?: number; healthMs?: number } = {}) {
  const tailer = new Tailer();
  const safe = (f: () => void) => () => { try { f(); } catch (e) { console.error(`[${new Date().toISOString()}] watch:`, e); } };
  const fast = safe(() => { scanCodexLimits(core, tailer); core.limitTick(); });
  const slow = safe(() => reconcileStatus(core));
  const health = safe(() => { refreshHealth(core); });
  const timers = [
    setInterval(fast, opts.fastMs ?? Number(process.env.GANG_WATCH_MS ?? 30_000)),
    setInterval(slow, opts.slowMs ?? Number(process.env.GANG_RECONCILE_MS ?? 60_000)),
    setInterval(health, opts.healthMs ?? 30 * 60_000),
  ];
  const first = setTimeout(() => { fast(); health(); }, Number(process.env.GANG_WATCH_FIRST_MS ?? 5_000));
  for (const x of [...timers, first]) x.unref();
  return () => { for (const x of timers) clearInterval(x); clearTimeout(first); };
}
