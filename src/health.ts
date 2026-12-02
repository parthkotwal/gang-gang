// Is gang still hooked into the apps the way it expects? Gang leans on app behavior that isn't a public contract
// (hook timeouts, Codex's log and transcript formats), so an app update can quietly break it. Check, and say so.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Core } from "./core.ts";
import { tailFile } from "./jobs.ts";
import { now } from "./db.ts";
import { CLAUDE_STOP_TIMEOUT_S, CODEX_STOP_TIMEOUT_S } from "./install.ts";
import { untrustedCodexHooks } from "./doctor.ts";
import { readSmokePass, transcriptVersion } from "./versions.ts";

export type Issue = { key: string; text: string; fix?: string; since: number; agent?: string };

const MARK = "gang-gang";
const ours = (h: any) => typeof h?.command === "string" && h.command.includes(MARK);
function hooksFor(cfg: any, event: string): any[] {
  return ((cfg?.hooks?.[event] ?? []) as any[]).flatMap((g) => (g.hooks ?? []) as any[]).filter(ours);
}
function readJson(p: string): any | null { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }

export function checkHealth(core: Core): Issue[] {
  const t = now();
  const out: Issue[] = [];
  const add = (key: string, text: string, fix?: string) => out.push({ key, text, fix, since: t });
  const claudePath = process.env.GANG_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const agents = core.agents();
  const recent = (rt: string) => agents.filter((a) => a.runtime === rt && a.last_seen > t - 86_400_000);
  const reinstall = "Run `gang init` to reinstall gang's hooks.";

  // Claude Code hooks
  if (recent("claude").length || existsSync(claudePath)) {
    const cfg = readJson(claudePath);
    const stop = hooksFor(cfg, "Stop")[0];
    if (!cfg || !stop) add("cfg:claude-stop", "Gang's Claude Stop hook is missing, so Claude agents can't be woken or followed up.", reinstall);
    else if (!(Number(stop.timeout) >= CLAUDE_STOP_TIMEOUT_S)) add("cfg:claude-timeout", Number(stop.timeout) > 600
      ? `Gang's Claude Stop hook lets agents listen for only ${Math.round(Number(stop.timeout) / 3600)} h after a turn, less than gang expects.`
      : "Gang's Claude Stop hook has no long timeout, so Claude Code stops agents listening 10 minutes after each turn.", reinstall);
    if (cfg && !hooksFor(cfg, "StopFailure").length) add("cfg:claude-stopfailure", "Gang doesn't hear when a Claude agent's turn dies on a usage limit or API error.", reinstall);
    if (cfg && !hooksFor(cfg, "PostToolUse").length) add("cfg:claude-hooks", "Gang's Claude hooks are incomplete (no PostToolUse).", reinstall);
  }
  // Codex hooks
  const codexHooks = join(codexHome, "hooks.json");
  if (recent("codex").length || existsSync(codexHooks)) {
    const cfg = readJson(codexHooks);
    const stop = hooksFor(cfg, "Stop")[0];
    if (!cfg || !stop) add("cfg:codex-stop", "Gang's Codex Stop hook is missing, so Codex agents can't be reached after a turn.", reinstall);
    else if (!(Number(stop.timeout) >= CODEX_STOP_TIMEOUT_S)) add("cfg:codex-timeout",
      `Gang's Codex Stop hook lets agents listen for only ${Math.max(1, Math.round(Number(stop.timeout) / 3600))} h after a turn, so they go offline after that.`,
      reinstall + " Then re-trust gang's Stop hook in Codex Settings → Hooks.");
    if (cfg && !hooksFor(cfg, "UserPromptSubmit").length) add("cfg:codex-hooks", "Gang's Codex hooks are incomplete (no UserPromptSubmit).", reinstall);
    const untrusted = cfg ? untrustedCodexHooks(codexHome) : null;
    if (untrusted?.length) add("cfg:codex-untrusted", `Codex hasn't been told to trust gang's ${untrusted.join(", ")} hook${untrusted.length > 1 ? "s" : ""}, so it skips them and Codex agents can't be woken or followed.`,
      "In Codex, open Settings → Hooks and trust the gang hooks.");
  }
  // Codex's log: the only place a message typed into an on-call Codex chat shows up (see watchCodexSteers). Only a
  // message typed while the chat is on call is logged that way, so a quiet day proves nothing: check the log's shape,
  // and only expect such rows after heavy Codex use (many typed prompts in two weeks).
  const logs = process.env.GANG_CODEX_LOGS ?? join(codexHome, "logs_2.sqlite");
  const codexActive = recent("codex").filter((a) => a.last_seen > t - 6 * 3600_000);
  if (codexActive.length && existsSync(logs)) {
    let shape = true, steers = -1;
    try {
      const db = new DatabaseSync(logs, { readOnly: true });
      try {
        const cols = (db.prepare("PRAGMA table_info(logs)").all() as any[]).map((c) => c.name);
        shape = ["ts", "target", "feedback_log_body"].every((c) => cols.includes(c));
        if (shape) steers = Number((db.prepare(`SELECT COUNT(*) n FROM logs WHERE ts > ? AND target='codex_core::session::handlers'
          AND feedback_log_body LIKE '%operation="turn_input"%'`).get(Math.floor(t / 1000) - 14 * 86_400) as any).n);
      } finally { db.close(); }
    } catch { shape = false; }
    const typed = Number((core.db.prepare(`SELECT COUNT(*) n FROM prompts p JOIN agents a ON a.team=p.team AND a.name=p.agent
      WHERE a.runtime='codex' AND p.ts > ?`).get(t - 14 * 86_400_000) as any).n);
    if (!shape || (steers === 0 && typed >= 15)) add("fmt:codex-logs", "Gang can't find your messages in Codex's log anymore, so typing into a listening Codex chat may hang at “Thinking” again.",
      "Codex probably changed its log format; tell Claude to update gang's watchCodexSteers.");
  }
  // Codex transcripts: where gang reads usage limits and whether a turn is still running. One turn can span hours
  // (a wake continues it), so the turn markers may be far back: check structure in the tail, markers deeper.
  const files = codexActive.map((a) => a.transcript_path).filter((p): p is string => !!p && existsSync(p));
  if (files.length) {
    const shapeOk = files.every((p) => { const tail = tailFile(p, 200_000); return tail.length < 20_000 || tail.includes('"type":"event_msg"'); });
    const markersOk = files.some((p) => { const tail = tailFile(p, 8_000_000); return tail.includes('"task_started"') || tail.includes('"task_complete"'); });
    if (!shapeOk || !markersOk) add("fmt:codex-rollout", "Gang can't read Codex transcripts the way it expects, so it can't spot usage limits or finished turns.",
      "Codex probably changed its transcript format; tell Claude to update gang's limits.ts.");
  }
  // App updates: gang leans on app behavior that isn't promised, so say when an agent runs a version the smoke test
  // hasn't passed with. Only after a first pass (no record, no nagging). Informational: nothing is woken for it.
  const passed = readSmokePass();
  if (passed) {
    const day = new Date(passed.at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    for (const [rt, app] of [["claude", "Claude Code"], ["codex", "Codex"]] as const) {
      const known = new Set(passed.versions[rt] ?? []);
      const fresh = [...new Set(recent(rt).map((a) => transcriptVersion(rt, a.transcript_path)).filter((v): v is string => !!v && !known.has(v)))];
      if (fresh.length) add(`ver:${rt}`, `${app} updated to ${fresh.join(", ")} since gang's smoke test last passed (${day}, with ${[...known].join(", ") || "no " + app}). App updates are what usually break gang.`,
        "Run `npm run smoke` in the gang-gang folder (about a minute and a few short turns of real usage) to check it still works.");
    }
  }
  return out;
}

/** Refresh the config/format issues, keeping the ones gang notices on its own (e.g. a Claude chat dropping at 10 min). */
export function refreshHealth(core: Core, tell = true) {
  const found = checkHealth(core);
  const keys = new Set(found.map((i) => i.key));
  for (const k of [...core.issues.keys()]) if (/^(cfg|fmt|ver):/.test(k) && !keys.has(k)) core.issues.delete(k);
  // an agent's own problem goes once the agent does (removed, or its team deleted)
  for (const [k, i] of core.issues) if (i.agent && i.team && !core.agent(i.team, i.agent)) core.issues.delete(k);
  for (const i of found) {
    if (core.issues.has(i.key)) continue;
    core.issues.set(i.key, i);
    if (tell && !i.key.startsWith("ver:")) for (const team of core.teams()) if (core.agents(team.id).length)
      core.trip(team.id, `health:${i.key}`, `Gang problem: ${i.text}${i.fix ? ` ${i.fix}` : ""}`, "gang: something's wrong with gang");
  }
  return [...core.issues.values()];
}
