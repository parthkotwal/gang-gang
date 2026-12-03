// When the user steps in ("check your inbox", "continue", "are you done?", "X finished"), gang probably dropped
// something. Save what the hub knew at that moment, plus a first guess at why, so the bug can be found later
// without the user having to remember or reproduce it.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "./core.ts";
import { now } from "./db.ts";
import { fmtTime } from "./limits.ts";

const KEEP = 300;           // incident files kept
const WINDOW = 3 * 3600_000; // history included in each snapshot

const clip = (s: unknown, n = 300) => { const t = String(s ?? ""); return t.length > n ? t.slice(0, n) + "…" : t; };

export type Incident = {
  at: number; when: string; team: string; agent: string; kind: string; text: string;
  suspects: string[]; agents: any[]; wakes: any[]; messages: any[]; followups: any[]; activity: any[];
  lead: any; issues: any[]; hub_started: number; settings: any;
};

/** The lead an incident is about: the one named (a step-in at a lead), else the one that hears about this team. */
function leadOf(core: Core, team: string, agent: string) {
  if (agent.startsWith("lead:")) {
    const ls = core.activeLeads().filter((l) => `lead:${l.name}` === agent);
    return ls.find((l) => (l.team ?? "") === team) ?? ls[0] ?? core.activeLead();
  }
  return core.leadFor(team);
}

/** Best guesses at why the user had to step in, from the hub's own records. */
export function suspects(core: Core, team: string, agent: string, kind: string, t = now()): string[] {
  const out: string[] = [];
  const since = t - WINDOW;
  const ago = (x: number) => `${Math.round((t - x) / 60_000)} min ago`;
  const isLead = agent.startsWith("lead:");
  const lead = leadOf(core, team, agent);
  const targets = isLead ? core.agents().filter((a) => a.last_seen > since) : core.agents(team).filter((a) => a.name === agent);
  if (t - core.startedAt < 30 * 60_000) out.push(`The hub restarted ${ago(core.startedAt)}; waits that were open then had to reconnect.`);
  for (const a of targets) {
    const sid = a.session_id;
    const listening = !!sid && core.waiters.has(sid);
    if (a.limited_until) out.push(`${a.name} is marked out of usage until ${fmtTime(a.limited_until, t)}.`);
    if (!sid) out.push(`${a.name} has no session bound, so gang can't tell which chat it is (its hooks may not be firing).`);
    if (!isLead && !listening && a.status !== "working") {
      const why = core.db.prepare(`SELECT ts, text FROM activity WHERE team=? AND actor=? AND kind='status' ORDER BY id DESC LIMIT 1`).get(a.team, a.name) as any;
      out.push(`${a.name} wasn't listening (status ${a.status}${why ? `; last status note ${ago(why.ts)}: “${clip(why.text, 120)}”` : ""}).`);
    }
    const waiting = core.db.prepare(`SELECT COUNT(*) n, MIN(created) first FROM wakes WHERE team=? AND to_agent=? AND delivered_at IS NULL AND created > ?`)
      .get(a.team, a.name, t - 86_400_000) as any;
    if (waiting.n) out.push(`${waiting.n} wake${waiting.n > 1 ? "s" : ""} for ${a.name} never delivered (first ${ago(waiting.first)}).`);
    const read = core.db.prepare(`SELECT COUNT(*) n FROM wakes WHERE team=? AND to_agent=? AND method='read' AND created > ?`).get(a.team, a.name, since) as any;
    if (read.n) out.push(`${read.n} wake${read.n > 1 ? "s" : ""} for ${a.name} were closed as already read, not delivered as a wake.`);
  }
  // relays and status checks to the lead: did what agents told the user reach it?
  if (isLead && lead) {
    if (!lead.session_id || !core.leadWaiters.has(lead.session_id)) out.push("The lead wasn't listening when you typed to it.");
    const told = core.db.prepare(`SELECT id, team, from_agent, created FROM messages WHERE to_agent='human' AND created > ? AND from_agent NOT IN ('gang','human') ORDER BY id`).all(since) as any[];
    for (const m of told) {
      const f = core.db.prepare(`SELECT delivered_at FROM followups WHERE lead_id=? AND msg_id=? ORDER BY id DESC LIMIT 1`).get(lead.id, m.id) as any;
      const viaReport = core.db.prepare(`SELECT delivered_at FROM followups WHERE lead_id=? AND ask='(report)' AND team=? AND agent=? AND created >= ? ORDER BY id LIMIT 1`)
        .get(lead.id, m.team, m.from_agent, m.created - 1000) as any;
      const got = f?.delivered_at ?? viaReport?.delivered_at;
      if (!got) out.push(`${m.from_agent} messaged you ${ago(m.created)} (message ${m.id}); gang has no record of passing it to the lead.`);
    }
    const open = core.openFollowups(lead.id) as any[];
    for (const f of open) out.push(`The lead is still waiting on ${f.agent} for “${clip(f.ask, 80)}” (since ${ago(f.created)}).`);
  }
  if (kind === "continue" && !out.length) out.push("A “continue” with nothing else wrong: the turn may have stopped on an app error gang didn't see.");
  for (const i of core.issues.values()) out.push(`Open gang problem: ${i.text}`);
  return out;
}

export function capture(core: Core, team: string, agent: string, kind: string, text: string): Incident {
  const t = now();
  const since = t - WINDOW;
  const db = core.db;
  const lead = leadOf(core, team, agent);
  const teams = agent.startsWith("lead:") ? (lead?.team ? [lead.team] : null) : [team];
  const inTeams = (sql: string) => teams ? `${sql} AND team=?` : sql;
  const args = (...a: any[]) => (teams ? [...a, team] : a);
  const inc: Incident = {
    at: t, when: new Date(t).toString(), team, agent, kind, text,
    suspects: suspects(core, team, agent, kind, t),
    agents: (teams ? core.agents(team) : core.agents()).map((a) => ({
      team: a.team, name: a.name, runtime: a.runtime, status: a.status, last_seen: a.last_seen,
      session: a.session_id ? a.session_id.slice(0, 8) : null, listening: !!a.session_id && core.waiters.has(a.session_id),
      ready_since: a.session_id ? core.readySince.get(a.session_id) ?? null : null,
      limited_until: a.limited_until, auto_turns: a.auto_turns, approval: !!a.approval,
    })),
    wakes: db.prepare(inTeams(`SELECT id, team, from_agent, to_agent, reason, created, delivered_at, method FROM wakes WHERE (created > ? OR delivered_at IS NULL)`))
      .all(...args(since)).map((w: any) => ({ ...w, reason: clip(w.reason, 160) })),
    messages: db.prepare(inTeams(`SELECT id, team, from_agent, to_agent, kind, body, created FROM messages WHERE created > ?`) + " ORDER BY id DESC LIMIT 60")
      .all(...args(since)).map((m: any) => ({ ...m, body: clip(m.body) })).reverse(),
    followups: lead ? db.prepare(`SELECT id, team, agent, ask, created, engaged, ready_at, delivered_at, result FROM followups WHERE lead_id=? AND (created > ? OR delivered_at IS NULL)`)
      .all(lead.id, since).map((f: any) => ({ ...f, ask: clip(f.ask, 160), result: clip(f.result, 200) })) : [],
    activity: db.prepare(inTeams(`SELECT ts, team, kind, actor, target, text FROM activity WHERE ts > ?`) + " ORDER BY id DESC LIMIT 120")
      .all(...args(since)).map((r: any) => ({ ...r, text: clip(r.text, 200) })).reverse(),
    lead: lead ? { name: lead.name, runtime: lead.runtime, on_call: !!lead.session_id && core.leadWaiters.has(lead.session_id), wake_on_needs: !!lead.wake_on_needs } : null,
    issues: [...core.issues.values()],
    hub_started: core.startedAt,
    settings: team ? core.settings(team) : null,
  };
  return inc;
}

/** Save a snapshot for a step-in. Never throws: a failed snapshot mustn't break the hook that triggered it. */
export function saveIncident(core: Core, dir: string, team: string, agent: string, kind: string, text: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const inc = capture(core, team, agent, kind, text);
    const name = `${new Date(inc.at).toISOString().replace(/[:.]/g, "-")}-${agent.replace(/[^\w.-]/g, "_")}-${kind}.json`;
    writeFileSync(join(dir, name), JSON.stringify(inc, null, 2));
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - KEEP))) unlinkSync(join(dir, f));
    return name;
  } catch (e) {
    console.error(`[${new Date().toISOString()}] incident snapshot failed:`, e);
    return null;
  }
}

export function listIncidents(dir: string, days = 7) {
  if (!existsSync(dir)) return [];
  const since = now() - days * 86_400_000;
  const out: { file: string; at: number; agent: string; kind: string; text: string; suspects: string[] }[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort().reverse()) {
    try {
      const i = JSON.parse(readFileSync(join(dir, f), "utf8")) as Incident;
      if (i.at < since) break;
      out.push({ file: join(dir, f), at: i.at, agent: i.agent, kind: i.kind, text: clip(i.text, 120), suspects: i.suspects });
    } catch {}
  }
  return out;
}
