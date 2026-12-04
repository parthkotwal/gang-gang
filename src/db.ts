import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";

export type Status = "working" | "on_call" | "idle" | "asleep" | "waiting_permission" | "offline";

export interface Team { id: string; name: string; folders: string; source: string | null; created: number; settings: string }
export interface Agent {
  team: string; name: string; role: string; runtime: string;
  session_id: string | null; transcript_path: string | null; cwd: string | null;
  status: Status; status_text: string | null; last_seen: number; created: number;
  title: string | null; model: string | null; effort: string | null; app: string | null;
  branch: string | null; folders: string | null; meta_at: number | null;
  approval: string | null; auto_turns: number; wakeable: number;
  limited_until: number | null; limit_note: string | null; limit_told: number;
}
export interface Message {
  id: number; team: string; from_agent: string; to_agent: string; kind: string;
  body: string; thread_id: number | null; created: number;
}
export interface Wake {
  id: number; team: string; from_agent: string; to_agent: string; reason: string;
  created: number; delivered_at: number | null; method: string | null; exempt: number;
}
export interface Job {
  id: number; team: string; owner: string; name: string; cmd: string; cwd: string;
  pid: number | null; status: string; exit_code: number | null; log_path: string;
  progress: string | null; notify: string; started: number; ended: number | null;
}
export interface Task {
  id: number; team: string; title: string; body: string | null; status: string; owner: string | null;
  created_by: string; depends_on: string; notes: string; created: number; updated: number; plan_step: number | null;
}
export interface Decision {
  id: number; team: string; title: string; body: string; decided_by: string; status: string;
  supersedes: number | null; created: number;
}
export interface Squad {
  id: number; team: string; name: string; responsibility: string; agreements: string; captain: string | null;
  status: "active" | "dissolved"; created: number; updated: number;
}
export interface Plan {
  id: number; team: string; title: string; goal: string; squad: string | null; status: "active" | "done" | "cancelled";
  created_by: string; created: number; updated: number;
}
export interface PlanStep {
  id: number; plan_id: number; idx: number; title: string; detail: string; owners: string; // JSON array
  started: number | null; handoff: string | null; skipped: number;
}
export interface Claim {
  id: number; team: string; agent: string; pattern: string; exclusive: number; note: string | null;
  created: number; expires: number; released: number | null;
}
export interface Lead {
  id: string; name: string; runtime: string; session_id: string | null; transcript_path: string | null; cwd: string | null;
  status: "pending" | "approved" | "revoked"; wake_on_needs: number; seen_activity: number; seen_message: number;
  noticed_message: number; noticed_activity: number; created: number; approved: number | null; last_seen: number;
  team: string | null; // the team it leads; null = every team without a lead of its own (the original, gang-wide lead)
}
export interface Session {
  session_id: string; runtime: string; cwd: string | null; transcript_path: string | null;
  last_event: string | null; last_seen: number;
}

export const now = () => Date.now();

/**
 * The state users and agents see. Internally an agent "on_call" is one whose Stop hook is connected to the hub right
 * now (reachable at no cost); everything not connected and not mid-turn is offline.
 */
export type State = "working" | "ready" | "offline" | "needs you";
export function stateOf(a: { status: string; limited_until?: number | null; approval?: string | null }): State {
  if (a.status === "waiting_permission" || a.approval || (a.limited_until && a.limited_until > Date.now())) return "needs you";
  if (a.status === "working") return "working";
  if (a.status === "on_call") return "ready";
  return "offline";
}
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "team";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, folders TEXT NOT NULL DEFAULT '[]', source TEXT, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS agents (
    team TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '',
    runtime TEXT NOT NULL DEFAULT '', session_id TEXT, transcript_path TEXT, cwd TEXT,
    status TEXT NOT NULL DEFAULT 'working', status_text TEXT,
    last_seen INTEGER NOT NULL, created INTEGER NOT NULL,
    title TEXT, model TEXT, effort TEXT, app TEXT, branch TEXT, folders TEXT, meta_at INTEGER,
    PRIMARY KEY (team, name));
  CREATE UNIQUE INDEX IF NOT EXISTS agents_session ON agents(session_id) WHERE session_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY, runtime TEXT NOT NULL, cwd TEXT, transcript_path TEXT,
    last_event TEXT, last_seen INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'msg', body TEXT NOT NULL,
    thread_id INTEGER, created INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS messages_to ON messages(team, to_agent);
  CREATE TABLE IF NOT EXISTS receipts (
    message_id INTEGER NOT NULL, agent TEXT NOT NULL, notified_at INTEGER, read_at INTEGER,
    PRIMARY KEY (message_id, agent));
  CREATE TABLE IF NOT EXISTS wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL,
    delivered_at INTEGER, method TEXT, exempt INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, owner TEXT NOT NULL,
    name TEXT NOT NULL, cmd TEXT NOT NULL, cwd TEXT NOT NULL, pid INTEGER,
    status TEXT NOT NULL, exit_code INTEGER, log_path TEXT NOT NULL, progress TEXT,
    notify TEXT NOT NULL DEFAULT 'wake', started INTEGER NOT NULL, ended INTEGER);
  CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, ts INTEGER NOT NULL,
    kind TEXT NOT NULL, actor TEXT, target TEXT, text TEXT NOT NULL, ref INTEGER);
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
    status TEXT NOT NULL DEFAULT 'open', owner TEXT, created_by TEXT NOT NULL,
    depends_on TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '[]',
    created INTEGER NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    decided_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', supersedes INTEGER, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, agent TEXT NOT NULL, pattern TEXT NOT NULL,
    exclusive INTEGER NOT NULL DEFAULT 1, note TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL, released INTEGER);
`;

export function openDb(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
  migrateV1(db);
  db.exec(SCHEMA);
  // additive columns (v3): guardrail settings, approval tracking, autonomy budget
  ensureColumn(db, "teams", "settings", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "agents", "approval", "TEXT");
  ensureColumn(db, "agents", "auto_turns", "INTEGER NOT NULL DEFAULT 0");
  // v5: per-agent "stay on call after each turn" switch (off = goes idle so you can type to it freely)
  ensureColumn(db, "agents", "wakeable", "INTEGER NOT NULL DEFAULT 1");
  // v4: the user's lead agent, and "via" labels for things it does on the user's behalf
  ensureColumn(db, "messages", "via", "TEXT");
  ensureColumn(db, "wakes", "via", "TEXT");
  // how the wake was routed when sent (on_call / pending / waiting / notified); method can later become 'read'
  ensureColumn(db, "wakes", "sent_as", "TEXT");
  ensureColumn(db, "activity", "via", "TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, runtime TEXT NOT NULL DEFAULT '', session_id TEXT, transcript_path TEXT,
    cwd TEXT, status TEXT NOT NULL DEFAULT 'pending', wake_on_needs INTEGER NOT NULL DEFAULT 0,
    seen_activity INTEGER NOT NULL DEFAULT 0, seen_message INTEGER NOT NULL DEFAULT 0, noticed_message INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, approved INTEGER, last_seen INTEGER NOT NULL);`);
  ensureColumn(db, "leads", "noticed_activity", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "leads", "team", "TEXT"); // v9: a lead per team
  // what the lead handed to an agent and is waiting to hear back on
  db.exec(`CREATE TABLE IF NOT EXISTS followups (
    id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT NOT NULL, team TEXT NOT NULL, agent TEXT NOT NULL, ask TEXT NOT NULL,
    msg_id INTEGER NOT NULL, created INTEGER NOT NULL, engaged INTEGER NOT NULL DEFAULT 0, ready_at INTEGER, result TEXT,
    delivered_at INTEGER);`);
  ensureColumn(db, "followups", "task_id", "INTEGER");          // the task it's about, if any: done when the task is
  ensureColumn(db, "followups", "touched", "INTEGER NOT NULL DEFAULT 0"); // last ask or sign of work
  ensureColumn(db, "followups", "nudged", "INTEGER NOT NULL DEFAULT 0");  // asked once to report back
  ensureColumn(db, "followups", "reported_upto", "INTEGER NOT NULL DEFAULT 0"); // interim updates already passed on
  db.exec("UPDATE followups SET touched=created WHERE touched=0");
  // v7: out of usage (the app's plan limit): until when, and whether the user was told it can be resumed
  ensureColumn(db, "agents", "limited_until", "INTEGER");
  ensureColumn(db, "agents", "limit_note", "TEXT");
  ensureColumn(db, "agents", "limit_told", "INTEGER NOT NULL DEFAULT 0");
  // v7: what the user typed to agents, to measure how often they had to step in
  db.exec(`CREATE TABLE IF NOT EXISTS prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, agent TEXT NOT NULL, ts INTEGER NOT NULL,
    nudge TEXT, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS prompts_ts ON prompts(ts);`);
  // v8: squads, named groups inside a team (membership never restricts who talks to whom)
  db.exec(`CREATE TABLE IF NOT EXISTS squads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, name TEXT NOT NULL, responsibility TEXT NOT NULL DEFAULT '',
    agreements TEXT NOT NULL DEFAULT '', captain TEXT, status TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS squad_members (squad_id INTEGER NOT NULL, agent TEXT NOT NULL, added INTEGER NOT NULL, PRIMARY KEY (squad_id, agent));`);
  // v10: plans: an approved sequence of steps the lead hands off one at a time; steps link to tasks
  db.exec(`CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', squad TEXT,
    status TEXT NOT NULL DEFAULT 'active', created_by TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS plan_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id INTEGER NOT NULL, idx INTEGER NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', owners TEXT NOT NULL DEFAULT '[]', started INTEGER, handoff TEXT, skipped INTEGER NOT NULL DEFAULT 0);`);
  ensureColumn(db, "tasks", "plan_step", "INTEGER");
  return db;
}

/** v1 keyed everything by repo path in a `project` column; v2 uses explicit teams. */
function migrateV1(db: DatabaseSync) {
  const cols = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "project")) return;
  const projects = new Set<string>();
  for (const t of ["agents", "messages", "wakes", "jobs", "activity"]) {
    for (const r of db.prepare(`SELECT DISTINCT project FROM ${t}`).all() as { project: string }[]) projects.add(r.project);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, folders TEXT NOT NULL DEFAULT '[]', source TEXT, created INTEGER NOT NULL);`);
  const ids = new Map<string, string>();
  for (const p of projects) {
    let id = slug(basename(p)); let n = 2;
    while ([...ids.values()].includes(id)) id = `${slug(basename(p))}-${n++}`;
    ids.set(p, id);
    db.prepare("INSERT OR IGNORE INTO teams (id, name, folders, source, created) VALUES (?,?,?,?,?)").run(id, basename(p), JSON.stringify([p]), "migrated", now());
  }
  for (const t of ["agents", "messages", "wakes", "jobs", "activity"]) {
    db.exec(`ALTER TABLE ${t} RENAME COLUMN project TO team`);
    for (const [p, id] of ids) db.prepare(`UPDATE ${t} SET team=? WHERE team=?`).run(id, p);
  }
  for (const c of ["title", "model", "effort", "app", "branch", "folders"]) db.exec(`ALTER TABLE agents ADD COLUMN ${c} TEXT`);
  db.exec("ALTER TABLE agents ADD COLUMN meta_at INTEGER; ALTER TABLE activity ADD COLUMN ref INTEGER;");
}

function ensureColumn(db: DatabaseSync, table: string, col: string, decl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
}
