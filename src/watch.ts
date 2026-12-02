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
      core.activity(a.team, "status", a.name, null, ended ? "its turn had already ended; now shown as offline" : "no activity for 45 min; now shown as offline");
    }
  }
}

/** Codex tool calls (with their times) in a rollout's tail. */
export function codexToolCalls(path: string, bytes = 4_000_000): number[] {
  const out: number[] = [];
  for (const l of tailFile(path, bytes).split("\n")) {
    const m = l.match(/^\{"timestamp":"([^"]+)".*?"payload":\{"type":"(?:custom_tool_call|function_call)"/);
    if (m) { const t = Date.parse(m[1]); if (t) out.push(t); }
  }
  return out;
}

/** When Codex turns finished (task_complete), from a rollout's tail. */
export function codexTurnEnds(path: string, bytes = 4_000_000): number[] {
  const out: number[] = [];
  for (const l of tailFile(path, bytes).split("\n")) {
    const m = l.match(/^\{"timestamp":"([^"]+)".*?"payload":\{"type":"task_complete"/);
    if (m) { const t = Date.parse(m[1]); if (t) out.push(t); }
  }
  return out;
}

/** A Codex agent that keeps calling tools while gang hears no hooks from it: Codex is skipping gang's hooks (never
 * trusted, or the trust went stale when gang changed them), so it can't be woken or followed. Nothing else says so. */
export function checkCodexHooks(core: Core, t = now()) {
  for (const a of core.agents()) {
    if (a.runtime !== "codex" || !a.session_id || !a.transcript_path || !existsSync(a.transcript_path)) continue;
    const key = `hooks:${a.team}/${a.name}`;
    if (core.waiters.has(a.session_id)) { core.issues.delete(key); continue; }
    const lastHook = core.session(a.session_id)?.last_seen ?? 0;
    const after = Math.max(lastHook, a.created) + 60_000;
    const calls = codexToolCalls(a.transcript_path).filter((x) => x > after);
    // Codex runs gang's Stop hook at the end of every turn, so a finished turn gang never heard about is proof. Tool
    // calls alone are weaker (not every tool call need fire a hook: the desktop app's code-mode `exec` wraps others),
    // so without a finished turn it takes a long busy stretch with no hook at all.
    const turns = codexTurnEnds(a.transcript_path).filter((x) => x > after);
    const recentEnough = (xs: number[]) => xs.length > 0 && t - Math.max(...xs) < 6 * 3600_000;
    const silent = (turns.length >= 1 && calls.length >= 1 && recentEnough(turns)) ||
      (calls.length >= 30 && Math.max(...calls) - Math.min(...calls) > 15 * 60_000 && recentEnough(calls));
    if (!silent) { core.issues.delete(key); continue; }
    if (core.issues.has(key)) continue;
    const text = `${a.name} has made ${calls.length} tool calls in Codex since gang last heard a hook from it` +
      `${lastHook ? ` (${Math.round((t - lastHook) / 60_000)} min ago)` : " (it never has)"}, so Codex is skipping gang's hooks and ${a.name} can't be woken or followed up.`;
    const fix = `In Codex, open Settings → Hooks and trust the gang hooks again (\`gang doctor\` lists any never trusted), then send anything in ${a.name}'s chat.`;
    core.issues.set(key, { key, text, fix, since: t, agent: a.name, team: a.team });
    core.trip(a.team, key, `Gang problem: ${text} ${fix}`, "gang: something's wrong with gang");
  }
}

export function startWatch(core: Core, opts: { fastMs?: number; slowMs?: number; healthMs?: number } = {}) {
  const tailer = new Tailer();
  const safe = (f: () => void) => () => { try { f(); } catch (e) { console.error(`[${new Date().toISOString()}] watch:`, e); } };
  const fast = safe(() => { scanCodexLimits(core, tailer); core.limitTick(); });
  const slow = safe(() => { reconcileStatus(core); checkCodexHooks(core); });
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
