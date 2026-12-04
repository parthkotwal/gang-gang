import type { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Agent, Claim, Decision, Lead, Message, Plan, PlanStep, Session, Squad, Status, Task, Team, Wake } from "./db.ts";
import { randomUUID } from "node:crypto";
import { stateOf, now, slug } from "./db.ts";
import { projectFor } from "./paths.ts";
import { sessionMeta } from "./meta.ts";
import { claudeResetAt, fmtTime, nudgeKind } from "./limits.ts";
import { saveIncident } from "./incidents.ts";

export const WAKE_LIMIT_PER_HOUR = Number(process.env.GANG_WAKE_LIMIT ?? 12);

/** Per-team guardrails. Everything an agent can do on its own is bounded by these. */
export const DEFAULT_SETTINGS = {
  paused: false,                       // no agent-initiated wakes, nobody goes on call
  quiet_hours: null as null | { start: string; end: string }, // local "HH:MM"; same effect as paused while inside
  wake_limit_per_agent: WAKE_LIMIT_PER_HOUR, // wakes an agent can receive from teammates per hour
  wake_limit_per_sender: 20,           // wakes one agent can send per hour (questions/handoffs count)
  ping_pong_limit: 3,                  // A→B and B→A wakes each, within 30 min, before that pair is held
  autonomy_budget: 10,                 // turns an agent can be woken into before it needs you again
  message_limit: 40,                   // messages one agent can send per 10 min
  max_running_jobs: 4,                 // per team
  max_job_hours: 0,                    // kill jobs running longer than this (0 = no limit)
  approval_nudge_s: 45,                // notify you when an approval has waited this long
};
export type Settings = typeof DEFAULT_SETTINGS;
export const HUMAN = "human";
/** Message kinds that ask the recipient to do something, so they wake it even when broadcast. */
export const WAKING_KINDS = new Set(["question", "answer", "handoff", "task"]);
/** Message kinds that never wake: plain FYIs, findings and decisions. Any other direct message wakes its recipient. */
export const QUIET_KINDS = new Set(["fyi", "finding", "decision", "wake"]);

export const HUB = "gang";
const TASK_STATUSES = ["open", "in_progress", "review", "done", "cancelled"];

type Waiter = { team: string; name: string; resolve: (text: string | null) => void };
export type HookResult = { context?: string | null; deny?: string | null };

/** All hub state transitions. HTTP-free so it can be tested directly. */
/** The folder's real path (symlinks resolved), or the path as given if it doesn't exist. */
export function realPath(p: string): string { try { return realpathSync(p); } catch { return p; } }

export class Core {
  db: DatabaseSync;
  waiters = new Map<string, Waiter>(); // session_id -> pending Stop-hook long-poll
  readySince = new Map<string, number>(); // session_id -> when its Stop hook started listening (cleared when woken)
  leadWaiters = new Map<string, (text: string | null) => void>(); // lead session_id -> Stop-hook long-poll
  /** Things wrong with gang's hookup to the apps (see health.ts), keyed so each shows once. */
  issues = new Map<string, { key: string; text: string; fix?: string; since: number; agent?: string; team?: string }>();
  private tripped = new Map<string, number>();
  leadNoticedAt = new Map<string, number>();
  /** When this hub process started (a recent restart can explain a dropped wake). */
  startedAt = now();
  /** Where step-in snapshots go (see incidents.ts); null = don't save them (tests opt in). */
  incidentsDir: string | null = null;
  /** Reports to the user are batched for this long before waking the lead (several often arrive together). */
  leadBatchMs = 20_000;
  private leadBatch: ReturnType<typeof setTimeout> | null = null; // lead id -> when it last got a notice (approvals are live state)
  /** Set while the lead acts on the user's behalf: everything recorded meanwhile is labeled "via <lead>". */
  via: string | null = null;
  notify: (title: string, body: string) => void;
  metaReader: typeof sessionMeta;

  constructor(db: DatabaseSync, opts: { notify?: (t: string, b: string) => void; metaReader?: typeof sessionMeta } = {}) {
    this.db = db;
    this.notify = opts.notify ?? macNotify;
    this.metaReader = opts.metaReader ?? sessionMeta;
  }

  // ---------- activity feed ----------
  activity(team: string, kind: string, actor: string | null, target: string | null, text: string, ref: number | null = null) {
    this.db.prepare("INSERT INTO activity (team, ts, kind, actor, target, text, ref, via) VALUES (?,?,?,?,?,?,?,?)")
      .run(team, now(), kind, actor, target, text, ref, actor === HUMAN ? this.via : null);
  }
  /** How an agent should see a sender: the user, the user via their lead, or a teammate. */
  senderLabel(m: { from_agent: string; via?: string | null }) {
    return m.from_agent === HUMAN ? (m.via ? `the user (via their lead${m.via !== "lead" ? ` ${m.via}` : ""}; reply to "human")` : "the user") : m.from_agent;
  }

  // ---------- teams ----------
  teams(): (Team & { folderList: string[] })[] {
    return (this.db.prepare("SELECT * FROM teams ORDER BY created").all() as unknown as Team[]).map((t) => ({ ...t, folderList: JSON.parse(t.folders) }));
  }
  team(idOrName: string): Team | undefined {
    return (this.db.prepare("SELECT * FROM teams WHERE id=?").get(idOrName) ??
      this.db.prepare("SELECT * FROM teams WHERE lower(name)=lower(?)").get(idOrName)) as Team | undefined;
  }
  createTeam(name: string, folders: string[], source: string | null = null): Team {
    name = name.trim();
    if (!name) throw new Error("team name is required");
    const existing = this.team(name);
    if (existing) throw new Error(`a team named "${existing.name}" already exists`);
    let id = slug(name); let n = 2;
    while (this.team(id)) id = `${slug(name)}-${n++}`;
    const clean = [...new Set(folders.map(expandHome).filter(Boolean))];
    this.db.prepare("INSERT INTO teams (id, name, folders, source, created) VALUES (?,?,?,?,?)").run(id, name, JSON.stringify(clean), source, now());
    this.activity(id, "team", HUMAN, null, `Team "${name}" created${clean.length ? ` for ${clean.map((f) => basename(f)).join(", ")}` : ""}`);
    return this.team(id)!;
  }
  updateTeam(id: string, p: { name?: string; folders?: string[] }) {
    const t = this.team(id);
    if (!t) throw new Error(`no team "${id}"`);
    if (p.name) this.db.prepare("UPDATE teams SET name=? WHERE id=?").run(p.name.trim(), t.id);
    if (p.folders) this.db.prepare("UPDATE teams SET folders=? WHERE id=?").run(JSON.stringify([...new Set(p.folders.map(expandHome).filter(Boolean))]), t.id);
    return this.team(t.id)!;
  }
  deleteTeam(id: string) {
    this.db.prepare("DELETE FROM squad_members WHERE squad_id IN (SELECT id FROM squads WHERE team=?)").run(id);
    for (const l of this.db.prepare("SELECT id FROM leads WHERE team=? AND status != 'revoked'").all(id) as any[]) this.revokeLead(l.id);
    this.db.prepare("DELETE FROM plan_steps WHERE plan_id IN (SELECT id FROM plans WHERE team=?)").run(id);
    for (const t of ["agents", "claims", "tasks", "decisions", "messages", "wakes", "activity", "jobs", "squads", "plans"]) this.db.prepare(`DELETE FROM ${t} WHERE team=?`).run(id);
    this.db.prepare("DELETE FROM teams WHERE id=?").run(id);
  }
  settings(team: string): Settings {
    const t = this.team(team);
    let saved: any = {};
    try { saved = JSON.parse(t?.settings || "{}"); } catch {}
    // saved copies of the old defaults (4/8, from before messages could wake) follow the new defaults
    if (saved.wake_limit_per_agent === 4 && saved.wake_limit_per_sender === 8) { delete saved.wake_limit_per_agent; delete saved.wake_limit_per_sender; }
    return { ...DEFAULT_SETTINGS, ...saved };
  }
  updateSettings(team: string, patch: Partial<Settings>, by = HUMAN): Settings {
    const t = this.team(team);
    if (!t) throw new Error(`no team "${team}"`);
    const cur = this.settings(t.id);
    const next: any = { ...cur };
    for (const [k, v] of Object.entries(patch)) if (k in DEFAULT_SETTINGS) next[k] = v;
    if (next.quiet_hours && !(/^\d{1,2}:\d{2}$/.test(next.quiet_hours.start) && /^\d{1,2}:\d{2}$/.test(next.quiet_hours.end))) throw new Error("quiet hours must look like 23:00–08:00");
    this.db.prepare("UPDATE teams SET settings=? WHERE id=?").run(JSON.stringify(next), t.id);
    if (patch.paused !== undefined && patch.paused !== cur.paused) {
      this.activity(t.id, "guardrail", by, null, next.paused ? "paused the team: agents finish their current turn, then wait for you" : "resumed the team");
      if (next.paused) this.releaseWaiters(t.id);
    } else this.activity(t.id, "guardrail", by, null, "changed guardrail settings");
    return next;
  }
  /** Why agent-initiated activity is on hold right now (paused / quiet hours), or null. */
  holdReason(team: string): string | null {
    const st = this.settings(team);
    if (st.paused) return "the team is paused";
    if (st.quiet_hours && inWindow(st.quiet_hours.start, st.quiet_hours.end, new Date())) return `it's quiet hours (${st.quiet_hours.start}–${st.quiet_hours.end})`;
    return null;
  }
  releaseWaiters(team: string) {
    for (const [sid, w] of this.waiters) if (w.team === team) {
      this.waiters.delete(sid); w.resolve(null);
      const a = this.agentBySession(sid); if (a) this.setStatus(a, "asleep");
    }
  }
  /** Tell the user a guardrail stopped something (deduped for 10 min per key). */
  trip(team: string, key: string, text: string, title = `gang: guardrail (${key})`) {
    const recent = this.db.prepare(`SELECT 1 FROM messages WHERE team=? AND from_agent='gang' AND to_agent='human' AND kind='guardrail' AND body=? AND created > ?`)
      .get(team, text, now() - 600_000);
    this.activity(team, "guardrail", HUB, null, text);
    // the same guardrail with different wording (other names, counts) is still one alert per 10 minutes
    const k = `${team}\0${key}`, last = this.tripped.get(k) ?? 0;
    if (recent || now() - last < 600_000) return;
    this.tripped.set(k, now());
    this.db.prepare(`INSERT INTO messages (team, from_agent, to_agent, kind, body, created) VALUES (?,?,?,?,?,?)`).run(team, HUB, HUMAN, "guardrail", text, now());
    this.notify(title, text.slice(0, 180));
    this.pokeLead(team, `guardrail in team ${team}: ${oneLine(text, 160)}`);
  }

  teamsForPath(path: string): Team[] {
    // compare real paths too: on macOS /var, /tmp and /etc are links into /private, and a project may sit behind a
    // symlink, so the app can report a folder differently from how the team was set up (that once made a second team)
    const paths = new Set([path, realPath(path)]);
    const under = (p: string, f: string) => p === f || p.startsWith(f.endsWith("/") ? f : f + "/");
    return this.teams().filter((t) => t.folderList.some((f) => { const fs = [f, realPath(f)]; return [...paths].some((p) => fs.some((x) => under(p, x))); }));
  }
  /** Pick the team for a registering agent: explicit name, else the one team covering its folder. */
  resolveTeam(requested: string | null | undefined, cwd: string): Team {
    if (requested) {
      const t = this.team(requested);
      if (t) return t;
      return this.createTeam(requested, [projectFor(cwd)], "agent");
    }
    const matches = this.teamsForPath(cwd);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error(`several teams cover ${cwd} (${matches.map((m) => m.name).join(", ")}); pass \`team\` to choose one`);
    const root = projectFor(cwd);
    return this.createTeam(this.team(basename(root)) ? `${basename(root)}-${Date.now() % 1000}` : basename(root), [root], "auto");
  }

  // ---------- agents & sessions ----------
  agent(team: string, name: string): Agent | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE team=? AND name=?").get(team, name) as Agent | undefined;
  }
  agentBySession(sid: string | null | undefined): Agent | undefined {
    if (!sid) return undefined;
    return this.db.prepare("SELECT * FROM agents WHERE session_id=?").get(sid) as Agent | undefined;
  }
  agents(team?: string): Agent[] {
    return (team
      ? this.db.prepare("SELECT * FROM agents WHERE team=? ORDER BY created").all(team)
      : this.db.prepare("SELECT * FROM agents ORDER BY team, created").all()) as unknown as Agent[];
  }
  session(sid: string): Session | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE session_id=?").get(sid) as Session | undefined;
  }

  setStatus(a: Agent, status: Status) {
    if (a.status === status) {
      this.db.prepare("UPDATE agents SET last_seen=? WHERE team=? AND name=?").run(now(), a.team, a.name);
      return;
    }
    this.db.prepare("UPDATE agents SET status=?, last_seen=? WHERE team=? AND name=?").run(status, now(), a.team, a.name);
    a.status = status;
  }

  register(p: { team: string; name: string; role: string; runtime: string; cwd: string; session_id?: string | null }) {
    const name = p.name.trim();
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error("name must be 1-40 chars of letters, digits, _ . -");
    if (name === HUMAN || name === HUB || name === "*") throw new Error(`"${name}" is reserved`);
    const existing = this.agent(p.team, name);
    const t = now();
    if (existing) {
      this.db.prepare("UPDATE agents SET role=?, runtime=?, cwd=?, last_seen=?, status='working' WHERE team=? AND name=?")
        .run(p.role || existing.role, p.runtime, p.cwd, t, p.team, name);
    } else {
      this.db.prepare(`INSERT INTO agents (team, name, role, runtime, cwd, status, last_seen, created)
        VALUES (?,?,?,?,?,'working',?,?)`).run(p.team, name, p.role, p.runtime, p.cwd, t, t);
    }
    if (p.session_id) this.bindSession(p.team, name, p.session_id);
    this.activity(p.team, "register", name, null, `joined the gang as ${p.role || "agent"} (${p.runtime})`);
    return this.agent(p.team, name)!;
  }

  private notReopened = new Set<string>();
  /**
   * A Claude session gang doesn't know may be an agent's or the lead's chat, reopened: the desktop app resumes or forks
   * a chat into a new session id, and the new transcript names where it came from ("derived-from"). Walk that chain back
   * to a session gang has bound, and move the binding to the new id.
   */
  adoptReopened(sid: string, transcriptPath: string): boolean {
    if (this.notReopened.has(sid)) return false;
    const seen = new Set([sid]);
    let frontier = [transcriptPath];
    for (let depth = 0; depth < 25 && frontier.length; depth++) {
      const next: string[] = [];
      for (const path of frontier) for (const pid of derivedFrom(path)) {
        if (seen.has(pid)) continue;
        seen.add(pid);
        const a = this.agentBySession(pid);
        if (a) {
          this.bindSession(a.team, a.name, sid);
          this.activity(a.team, "status", a.name, null, "its chat was reopened under a new session id; gang followed it");
          return true;
        }
        const l = this.leadBySession(pid);
        if (l) { this.bindLeadSession(l.id, sid, transcriptPath); return true; }
        next.push(join(dirname(path), `${pid}.jsonl`));
      }
      frontier = next;
    }
    // Older reopens don't record where they came from, but the conversation still holds the agent's register call.
    const reg = registeredAs(transcriptPath);
    const a = reg && this.agent(reg.team, reg.name);
    if (a && a.session_id !== sid) {
      const live = a.session_id && (this.waiters.has(a.session_id) ||
        ((this.db.prepare("SELECT last_seen FROM sessions WHERE session_id=?").get(a.session_id) as any)?.last_seen ?? 0) > now() - 60_000);
      if (!live) {
        this.bindSession(a.team, a.name, sid);
        this.activity(a.team, "status", a.name, null, "its chat was reopened under a new session id; gang followed it");
        return true;
      }
      // the old session spoke moments ago (the app switches ids right as a turn ends): look again at the next hook
      return false;
    }
    this.notReopened.add(sid);
    return false;
  }

  bindSession(team: string, name: string, sid: string) {
    this.db.prepare("UPDATE agents SET session_id=NULL WHERE session_id=? AND NOT (team=? AND name=?)").run(sid, team, name);
    const s = this.session(sid);
    this.db.prepare("UPDATE agents SET session_id=?, transcript_path=COALESCE(?, transcript_path), meta_at=NULL WHERE team=? AND name=?")
      .run(sid, s?.transcript_path ?? null, team, name);
    const a = this.agent(team, name);
    if (a) this.refreshMeta(a, true);
  }

  /** Pull title/model/app/branch/folders from the agent's own app records (throttled). */
  refreshMeta(a: Agent, force = false) {
    if (!force && a.meta_at && now() - a.meta_at < 20_000) return;
    this.db.prepare("UPDATE agents SET meta_at=? WHERE team=? AND name=?").run(now(), a.team, a.name);
    try {
      const m = this.metaReader(a.runtime, a.session_id, a.transcript_path);
      if (!m) return;
      this.db.prepare(`UPDATE agents SET title=COALESCE(?, title), model=COALESCE(?, model), effort=COALESCE(?, effort),
        app=COALESCE(?, app), branch=COALESCE(?, branch), folders=COALESCE(?, folders) WHERE team=? AND name=?`)
        .run(m.title ?? null, m.model ?? null, m.effort ?? null, m.app ?? null, m.branch ?? null,
          m.folders ? JSON.stringify(m.folders) : null, a.team, a.name);
    } catch { /* metadata is best-effort */ }
  }



  removeAgent(team: string, name: string) {
    const captained = this.squads(team).filter((q) => q.captain === name);
    this.db.prepare("DELETE FROM agents WHERE team=? AND name=?").run(team, name);
    this.db.prepare("UPDATE squads SET captain=NULL WHERE team=? AND captain=?").run(team, name);
    this.db.prepare("DELETE FROM squad_members WHERE agent=? AND squad_id IN (SELECT id FROM squads WHERE team=?)").run(name, team);
    // a squad that lost its captain hears about it (quietly), so nobody keeps routing coordination to it
    for (const q of captained) this.squadNote(team, q.members.filter((m) => m !== name), `${name} left the team, so squad "${q.name}" has no captain now.`);
    for (const [k, i] of this.issues) if (i.agent === name && (i.team ?? team) === team) this.issues.delete(k);
    this.db.prepare("UPDATE claims SET released=? WHERE team=? AND agent=? AND released IS NULL").run(now(), team, name);
    this.activity(team, "remove", HUMAN, name, `removed ${name} from the team`);
  }

  // ---------- squads ----------
  // Named groups inside a team, set up by the user (or their lead). Membership is context, never a restriction:
  // anyone still messages anyone. The captain only coordinates the squad's work.
  squads(team: string, all = false): (Squad & { members: string[] })[] {
    const rows = this.db.prepare(`SELECT * FROM squads WHERE team=? ${all ? "" : "AND status='active'"} ORDER BY id`).all(team) as unknown as Squad[];
    if (!rows.length) return [];
    // all members in one query (the dashboard polls this every couple of seconds)
    const members = new Map<number, string[]>();
    for (const r of this.db.prepare(`SELECT squad_id, agent FROM squad_members WHERE squad_id IN (SELECT id FROM squads WHERE team=?) ORDER BY added, agent`).all(team) as any[])
      members.set(r.squad_id, [...(members.get(r.squad_id) ?? []), r.agent]);
    return rows.map((q) => ({ ...q, members: members.get(q.id) ?? [] }));
  }
  squad(team: string, ref: string | number): Squad & { members: string[] } {
    // a number is an id (the dashboard); text is a name first, so a squad named "2" is found by its name
    const all = this.squads(team);
    const key = String(ref).trim().toLowerCase();
    const q = typeof ref === "number" ? all.find((x) => x.id === ref)
      : all.find((x) => x.name.toLowerCase() === key) ?? (/^\d+$/.test(key) ? all.find((x) => x.id === Number(key)) : undefined);
    if (!q) throw new Error(`no squad "${ref}". Squads: ${this.squads(team).map((x) => x.name).join(", ") || "(none)"}`);
    return q;
  }
  squadsOf(team: string, agent: string) { return this.squads(team).filter((q) => q.members.includes(agent)); }
  private squadAgents(team: string, names: string[] = []) {
    const clean = [...new Set(names.map((n) => String(n).trim()).filter(Boolean))];
    const bad = clean.filter((n) => !this.agent(team, n));
    if (bad.length) throw new Error(`no agent ${bad.map((n) => `"${n}"`).join(", ")} in this team. Known: ${this.agents(team).map((a) => a.name).join(", ") || "(none)"}`);
    return clean;
  }
  /** Tell agents about a squad change: a quiet note from the user (never wakes), so they see it at their next turn. */
  private squadNote(team: string, names: string[], text: string) {
    for (const n of new Set(names)) if (this.agent(team, n)) this.send(team, HUMAN, n, text, "fyi", null, { wake: false });
  }
  private squadSummary(q: Squad & { members: string[] }) {
    return `squad "${q.name}"${q.responsibility ? ` (${q.responsibility})` : ""}: ${q.members.join(", ") || "no members"}` +
      `${q.captain ? `; captain ${q.captain}, appointed by the user to coordinate the squad's work` : ""}` +
      `${q.agreements ? `. Working agreements: ${q.agreements}` : ""}. Being in a squad doesn't limit who you work with.`;
  }
  createSquad(team: string, p: { name: string; responsibility?: string; agreements?: string; members?: string[]; captain?: string | null }) {
    const name = String(p.name ?? "").trim();
    if (!name) throw new Error("squad name is required");
    if (this.squads(team).some((q) => q.name.toLowerCase() === name.toLowerCase())) throw new Error(`a squad named "${name}" already exists`);
    const members = this.squadAgents(team, p.members);
    const captain = p.captain ? this.squadAgents(team, [p.captain])[0] : null;
    if (captain && !members.includes(captain)) members.unshift(captain);
    const t = now();
    const id = Number(this.db.prepare("INSERT INTO squads (team, name, responsibility, agreements, captain, status, created, updated) VALUES (?,?,?,?,?,'active',?,?)")
      .run(team, name, p.responsibility?.trim() ?? "", p.agreements?.trim() ?? "", captain, t, t).lastInsertRowid);
    for (const m of members) this.db.prepare("INSERT OR IGNORE INTO squad_members (squad_id, agent, added) VALUES (?,?,?)").run(id, m, t);
    const q = this.squad(team, id);
    this.activity(team, "squad", HUMAN, null, `set up ${this.squadSummary(q).replace(/ Being in a squad.*$/, "")}`, id);
    this.squadNote(team, members, `The user put you in ${this.squadSummary(q)}`);
    return q;
  }
  updateSquad(team: string, ref: string | number, p: { name?: string; responsibility?: string; agreements?: string;
    captain?: string | null; add?: string[]; remove?: string[] }) {
    const q = this.squad(team, ref);
    if (p.captain && (p.remove ?? []).map((n) => String(n).trim()).includes(p.captain.trim()))
      throw new Error(`${p.captain.trim()} can't be made captain and removed from the squad at once`);
    const changes: string[] = [];
    const set = (col: string, v: any) => this.db.prepare(`UPDATE squads SET ${col}=?, updated=? WHERE id=?`).run(v, now(), q.id);
    if (p.name !== undefined && p.name.trim() && p.name.trim() !== q.name) {
      if (this.squads(team).some((x) => x.id !== q.id && x.name.toLowerCase() === p.name!.trim().toLowerCase())) throw new Error(`a squad named "${p.name.trim()}" already exists`);
      set("name", p.name.trim()); changes.push(`renamed to "${p.name.trim()}"`);
    }
    if (p.responsibility !== undefined && p.responsibility.trim() !== q.responsibility) { set("responsibility", p.responsibility.trim()); changes.push(`responsibility: ${p.responsibility.trim() || "(none)"}`); }
    if (p.agreements !== undefined && p.agreements.trim() !== q.agreements) { set("agreements", p.agreements.trim()); changes.push(`working agreements: ${p.agreements.trim() || "(none)"}`); }
    const add = this.squadAgents(team, p.add).filter((n) => !q.members.includes(n));
    const remove = (p.remove ?? []).map((n) => String(n).trim()).filter((n) => q.members.includes(n));
    let captain = q.captain;
    if (p.captain !== undefined) {
      const c = p.captain ? this.squadAgents(team, [p.captain])[0] : null;
      if (c !== q.captain) { captain = c; set("captain", c); changes.push(c ? `captain is now ${c} (appointed by the user)` : "no captain now"); }
      if (c && !q.members.includes(c) && !add.includes(c)) add.push(c);
    }
    if (captain && remove.includes(captain)) { set("captain", null); changes.push(`no captain now (${captain} left)`); captain = null; }
    const t = now();
    for (const m of add) this.db.prepare("INSERT OR IGNORE INTO squad_members (squad_id, agent, added) VALUES (?,?,?)").run(q.id, m, t);
    for (const m of remove) this.db.prepare("DELETE FROM squad_members WHERE squad_id=? AND agent=?").run(q.id, m);
    if (add.length) changes.push(`joined: ${add.join(", ")}`);
    if (remove.length) changes.push(`left: ${remove.join(", ")}`);
    if (!changes.length) return q;
    const next = this.squad(team, q.id);
    this.activity(team, "squad", HUMAN, null, `squad "${next.name}": ${changes.join("; ")}`, q.id);
    const stay = next.members.filter((m) => !add.includes(m));
    if (add.length) this.squadNote(team, add, `The user put you in ${this.squadSummary(next)}`);
    if (remove.length) this.squadNote(team, remove, `The user took you out of squad "${next.name}".`);
    const others = changes.filter((c) => !c.startsWith("joined") && !c.startsWith("left"));
    if (stay.length && (others.length || add.length || remove.length))
      this.squadNote(team, stay, `The user changed squad "${next.name}": ${changes.join("; ")}.`);
    return next;
  }
  dissolveSquad(team: string, ref: string | number) {
    const q = this.squad(team, ref);
    this.db.prepare("UPDATE squads SET status='dissolved', updated=? WHERE id=?").run(now(), q.id);
    this.activity(team, "squad", HUMAN, null, `dissolved squad "${q.name}"`, q.id);
    this.squadNote(team, q.members, `The user dissolved squad "${q.name}". Your tasks and work stay as they are.`);
  }
  /** A compact, derived picture of each squad: who, their states, open work, blockers, work waiting on offline members. */
  squadBrief(team: string) {
    const agents = this.agents(team);
    const tasks = this.tasks(team).filter((t) => !["done", "cancelled"].includes(t.status));
    const squads = this.squads(team);
    const out = squads.map((q) => {
      const ms = q.members.map((n) => agents.find((a) => a.name === n)).filter(Boolean) as Agent[];
      const mine = tasks.filter((t) => t.owner && q.members.includes(t.owner));
      const waiting = ms.filter((a) => stateOf(a) === "offline" && (this.unread(team, a.name).length || mine.some((t) => t.owner === a.name)));
      return {
        squad: q.name, ...(q.responsibility ? { responsibility: q.responsibility } : {}), captain: q.captain ?? "(none)",
        members: ms.map((a) => `${a.name} ${stateOf(a)}${a.status_text ? ` — ${oneLine(a.status_text, 70)}` : ""}`),
        open_tasks: mine.map((t) => `#${t.id} [${t.status}] ${oneLine(t.title, 60)} — ${t.owner}${t.blocked_by.length ? ` (waits on #${t.blocked_by.join(",#")})` : ""}`),
        ...(waiting.length ? { offline_with_work: waiting.map((a) => `${a.name}: ${this.reconnectHint(a)}`) } : {}),
      };
    });
    const inSquad = new Set(squads.flatMap((q) => q.members));
    const loose = agents.filter((a) => !inSquad.has(a.name)).map((a) => a.name);
    const multi = agents.filter((a) => squads.filter((q) => q.members.includes(a.name)).length > 1).map((a) => `${a.name}: ${squads.filter((q) => q.members.includes(a.name)).map((q) => q.name).join(", ")}`);
    return { squads: out, ...(multi.length ? { in_several: multi } : {}), ...(loose.length ? { unaffiliated: loose } : {}) };
  }

  // ---------- messages ----------
  /**
   * Send a message. A message to one agent wakes it (if it's on call, or when its turn ends) unless it's an fyi,
   * finding or decision. Broadcasts wake everyone only when the user sends them or they're a question/answer/handoff.
   * opts.wake forces it on/off.
   */
  send(team: string, from: string, to: string, body: string, kind = "msg", thread_id: number | null = null,
    opts: { wake?: boolean } = {}): Message & { wake?: any } {
    // the user's lead reads everything sent to the user: "lead" (or "user") is just another name for "human" here
    if ((to === "lead" || to === "user") && !this.agent(team, to)) to = HUMAN;
    if (to !== "*" && to !== HUMAN && !this.agent(team, to)) {
      const names = this.agents(team).map((a) => a.name).join(", ") || "(none)";
      throw new Error(`no agent "${to}" in this team. Known: ${names}, human, *`);
    }
    if (from !== HUMAN && from !== HUB) {
      const lim = this.settings(team).message_limit;
      const n = (this.db.prepare("SELECT COUNT(*) n FROM messages WHERE team=? AND from_agent=? AND created > ?").get(team, from, now() - 600_000) as { n: number }).n;
      if (n >= lim) {
        this.trip(team, "messages", `${from} hit the message limit (${lim} per 10 min); further messages are refused until it slows down.`);
        throw new Error(`Message limit reached (${lim} per 10 minutes). Combine updates into fewer, fuller messages.`);
      }
    }
    const r = this.db.prepare(`INSERT INTO messages (team, from_agent, to_agent, kind, body, thread_id, created, via)
      VALUES (?,?,?,?,?,?,?,?)`).run(team, from, to, kind, body, thread_id, now(), from === HUMAN ? this.via : null);
    const id = Number(r.lastInsertRowid);
    if (to === HUMAN) {
      this.notify(`gang: ${from} → you`, body.slice(0, 180));
      // an agent still working on something the lead handed it reports back once, when its turn ends (with all of it)
      const busyOnLead = this.db.prepare("SELECT 1 FROM followups WHERE team=? AND agent=? AND ready_at IS NULL AND engaged=1").get(team, from);
      // anything else an agent tells the user, the lead hears too (it's the user's assistant): work it didn't hand
      // out, or more news after an agent already reported back once
      if (!busyOnLead && from !== HUB && from !== HUMAN) this.reportToLead(team, from, kind, body, id);
    }
    const actKind = kind === "finding" ? "finding" : kind === "decision" || kind === "task" ? null : "message";
    if (actKind) this.activity(team, actKind, from, to, body, id);
    const m = this.db.prepare("SELECT * FROM messages WHERE id=?").get(id) as unknown as Message & { wake?: any };
    if (from === HUMAN && this.via && to !== "*" && to !== HUMAN && !["fyi", "decision", "finding"].includes(kind)) this.addFollowup(team, to, body, id);
    // Direct messages wake their recipient (unless fyi/finding/decision). A broadcast wakes the whole team (a turn each)
    // only when it asks for something (question/answer/handoff/task) from an agent or the lead, or the lead asks with
    // wake: true. The user's own broadcasts (dashboard, CLI) never wake: they wake agents one by one.
    const wants = to === "*"
      ? (from === HUMAN && !this.via ? false : opts.wake ?? WAKING_KINDS.has(kind))
      : opts.wake ?? ((from === HUMAN && !this.via) || !QUIET_KINDS.has(kind));
    if (wants && kind !== "wake" && to !== HUMAN) {
      if (to === "*") {
        {
          const results = this.agents(team).filter((a) => a.name !== from)
            .map((a) => ({ agent: a.name, ...this.wake(team, from, a.name, body, { message: m }) }));
          m.wake = { method: "broadcast", note: results.map((r) => `${r.agent}: ${r.method}`).join(", "), results };
        }
      } else m.wake = this.wake(team, from, to, body, { message: m });
    }
    return m;
  }

  unread(team: string, name: string, onlyUnnotified = false): Message[] {
    return this.db.prepare(`
      SELECT m.* FROM messages m
      LEFT JOIN receipts r ON r.message_id = m.id AND r.agent = ?
      WHERE m.team = ? AND (m.to_agent = ? OR (m.to_agent = '*' AND m.from_agent != ?))
        AND r.read_at IS NULL ${onlyUnnotified ? "AND r.notified_at IS NULL" : ""}
      ORDER BY m.id`).all(name, team, name, name) as unknown as Message[];
  }

  private mark(ids: number[], name: string, col: "notified_at" | "read_at") {
    const st = this.db.prepare(`INSERT INTO receipts (message_id, agent, ${col}) VALUES (?,?,?)
      ON CONFLICT(message_id, agent) DO UPDATE SET ${col}=excluded.${col}`);
    const t = now();
    for (const id of ids) st.run(id, name, t);
  }

  inbox(team: string, name: string): Message[] {
    const msgs = this.unread(team, name);
    this.mark(msgs.map((m) => m.id), name, "read_at");
    this.db.prepare(`UPDATE wakes SET delivered_at=?, method='read' WHERE team=? AND to_agent=? AND delivered_at IS NULL`)
      .run(now(), team, name);
    return msgs;
  }
  markRead(team: string, name: string, ids: number[]) { this.mark(ids, name, "read_at"); }

  /** Short notice for hook injection: only messages not yet announced. */
  notice(a: Agent): string | null {
    const fresh = this.unread(a.team, a.name, true);
    if (!fresh.length) return null;
    this.mark(fresh.map((m) => m.id), a.name, "notified_at");
    const total = this.unread(a.team, a.name).length;
    const lines = fresh.slice(0, 5).map((m) => `- ${m.kind === "wake" ? "WAKE " : m.kind !== "msg" ? m.kind.toUpperCase() + " " : ""}from ${this.senderLabel(m)}: "${oneLine(m.body, 90)}"`);
    return `[gang] You have ${total} unread team message(s) via the gang hub:\n${lines.join("\n")}\n` +
      `Read them with the gang \`inbox\` tool when you reach a sensible point (now, if urgent).`;
  }

  // ---------- wakes ----------
  /**
   * Wake `to`. Normally sends `reason` as a wake message. With opts.message, the wake rides on a message that
   * was already sent (a question, handoff, or a message from the user), so nothing is sent twice.
   */
  wake(team: string, from: string, to: string, reason: string, opts: { exempt?: boolean; message?: Message } = {}) {
    const target = this.agent(team, to);
    if (!target) throw new Error(`no agent "${to}" in this team`);
    const exempt = opts.exempt || from === HUMAN || from === HUB;
    const st = this.settings(team);
    const held = (method: string, why: string, userNote?: string) => {
      if (!opts.message) this.send(team, from, to, reason, "msg", null, { wake: false });
      this.activity(team, "wake_limited", from, to, why);
      // tell the user (trip() keeps it to one alert per kind of guardrail per 10 minutes, whatever the wording)
      if (userNote) this.trip(team, method, userNote);
      return { delivered: false, method, note: `Not woken: ${why}. Your note was delivered as a normal message instead.` };
    };
    if (from !== HUMAN) {
      const hold = this.holdReason(team);
      if (hold) return held("held", hold);
    }
    if (from !== HUMAN || this.via) {
      if (target.auto_turns >= st.autonomy_budget)
        return held("budget", `${to} has been woken ${target.auto_turns} times without you`,
          `${to} reached its autonomy budget (${st.autonomy_budget} wakes without you). Wakes are held until you send it a message or wake it yourself.`);
    }
    if (!exempt) {
      const count = (sql: string, ...a: any[]) => (this.db.prepare(sql).get(...a) as { n: number }).n;
      const hour = now() - 3600_000;
      if (count("SELECT COUNT(*) n FROM wakes WHERE team=? AND to_agent=? AND exempt=0 AND created > ?", team, to, hour) >= st.wake_limit_per_agent)
        return held("rate_limited", `${to} already received ${st.wake_limit_per_agent} wakes this hour`,
          `${to} has had ${st.wake_limit_per_agent} wakes from teammates this hour, so ${from}'s message didn't wake it. ` +
          `It sees the message at its next tool call; wake it yourself if it should act now.`);
      if (count("SELECT COUNT(*) n FROM wakes WHERE team=? AND from_agent=? AND exempt=0 AND created > ?", team, from, hour) >= st.wake_limit_per_sender)
        return held("rate_limited", `${from} already sent ${st.wake_limit_per_sender} wakes this hour`,
          `${from} has sent ${st.wake_limit_per_sender} wakes this hour, so its message to ${to} didn't wake it. ` +
          `${to} sees it at its next tool call; wake it yourself if it should act now.`);
      const half = now() - 1800_000;
      const ab = count("SELECT COUNT(*) n FROM wakes WHERE team=? AND from_agent=? AND to_agent=? AND created > ?", team, from, to, half);
      const ba = count("SELECT COUNT(*) n FROM wakes WHERE team=? AND from_agent=? AND to_agent=? AND created > ?", team, to, from, half);
      if (ab >= st.ping_pong_limit && ba >= st.ping_pong_limit)
        return held("ping_pong", `${from} and ${to} keep waking each other`,
          `${from} and ${to} have woken each other ${ab}+${ba} times in 30 min; wakes between them are held for now. Check whether they're stuck in a loop.`);
    }
    const limited = target.limited_until
      ? `${to} is out of usage${target.limited_until > now() ? ` until ${fmtTime(target.limited_until)}` : " (its limit has reset, but someone has to resume its chat)"}; ` +
        `it will act on this once the user resumes it.`
      : null;
    const waiter = target.session_id ? this.waiters.get(target.session_id) : undefined;
    // already has an undelivered wake: this message just joins it (one wake, not several)
    if (!waiter && opts.message && this.pendingWakes(target).length) {
      if (limited) return { delivered: false, method: "waiting", note: limited };
      const busy = target.status === "working" || target.status === "waiting_permission";
      return { delivered: false, method: busy ? "pending" : "waiting",
        note: busy ? `${to} is working; it will act on this when its turn ends.` : `${to} is offline; this waits for it, and the lead will ask the user to reconnect it.` };
    }
    const msg = opts.message ?? this.send(team, from, to, reason, "wake", null, { wake: false });
    const r = this.db.prepare(`INSERT INTO wakes (team, from_agent, to_agent, reason, created, exempt, via) VALUES (?,?,?,?,?,?,?)`)
      .run(team, from, to, reason, now(), exempt ? 1 : 0, from === HUMAN ? this.via : null);
    const wakeId = Number(r.lastInsertRowid);
    let method: string;
    if (waiter) {
      method = "on_call";
      this.deliverWake(target, waiter);
    } else if (target.status === "working" || target.status === "waiting_permission") {
      method = "pending";
    } else if (opts.message) {
      // a message's automatic wake for an agent that isn't listening: no alert; it's delivered as soon as the agent
      // ends its next turn (so it acts on it then instead of going back on call)
      method = "waiting";
      this.db.prepare("UPDATE wakes SET method='waiting' WHERE id=?").run(wakeId);
    } else {
      method = "notified";
      // no point notifying the user about a wake they sent themselves (from the dashboard or CLI)
      if ((from !== HUMAN || this.via) && !limited) this.notify(`gang: ${from} needs ${to}`, `${oneLine(reason, 140)} — open ${to}'s thread to wake it.`);
      this.db.prepare("UPDATE wakes SET method='notified' WHERE id=?").run(wakeId);
    }
    this.db.prepare("UPDATE wakes SET sent_as=? WHERE id=?").run(method, wakeId);
    if (!opts.message) { // the wake message's activity row already exists; tag it as a wake
      this.db.prepare("UPDATE activity SET kind='wake', text=? WHERE ref=? AND kind='message'").run(`${method}::${reason}`, msg.id);
    } else if (method === "on_call") {
      this.activity(team, "wake", from, to, `on_call::(woken by this ${msg.kind === "msg" ? "message" : msg.kind})`);
    }
    const note = {
      on_call: `${to} was ready and is on it now.`,
      pending: `${to} is working; it sees a notice at its next tool call and acts on this when its turn ends.`,
      waiting: from === HUMAN && !this.via ? `${to} is offline; this waits in its inbox. To reconnect it, ${this.reconnectHint(target)}`
        : `${to} is offline; this waits in its inbox, and the lead will ask the user to reconnect it.`,
      notified: from === HUMAN && !this.via
        ? `${to} is offline, so it can't be resumed from here. Your message is in its inbox: ${this.reconnectHint(target)}`
        : `${to} is offline; the user was notified to reconnect it. Your message is in its inbox.`,
    }[method];
    return { delivered: method === "on_call", method, note: limited ?? note };
  }

  /** How the user brings an offline agent back: send anything in its chat (a link where the app has one). */
  reconnectHint(a: Agent): string {
    const where = a.runtime === "codex" && a.session_id ? `codex://threads/${a.session_id}` : `its chat in ${a.app ?? "its app"}`;
    return `open ${where} and send any message; it picks up what's waiting in that turn.`;
  }

  private pendingWakes(a: Agent): Wake[] {
    return this.db.prepare("SELECT * FROM wakes WHERE team=? AND to_agent=? AND delivered_at IS NULL ORDER BY id")
      .all(a.team, a.name) as unknown as Wake[];
  }

  private deliverWake(a: Agent, waiter: Waiter) {
    const wakes = this.pendingWakes(a);
    const unread = this.unread(a.team, a.name);
    this.db.prepare("UPDATE wakes SET delivered_at=?, method=COALESCE(method,'on_call') WHERE team=? AND to_agent=? AND delivered_at IS NULL")
      .run(now(), a.team, a.name);
    // only the user in person resets the autonomy budget; the lead acting for them does not
    if (wakes.some((w) => w.from_agent === HUMAN && !w.via)) this.db.prepare("UPDATE agents SET auto_turns=0 WHERE team=? AND name=?").run(a.team, a.name);
    else this.db.prepare("UPDATE agents SET auto_turns=auto_turns+1 WHERE team=? AND name=?").run(a.team, a.name);
    const who = [...new Set(wakes.map((w) => this.senderLabel(w)))].join(", ") || "a teammate";
    const reasons = wakes.map((w) => `- ${this.senderLabel(w)}: "${oneLine(w.reason, 160)}"`).join("\n");
    this.waiters.delete(a.session_id!);
    this.readySince.delete(a.session_id!);
    this.setStatus(a, "working");
    this.watchWake(a, unread.map((m) => m.id));
    waiter.resolve(`[gang] You were woken by ${who} via the gang hub (set up by the user).\n${reasons}\n` +
      `You have ${unread.length} unread message(s): call the gang \`inbox\` tool, act on them as appropriate, then stop when done.`);
  }

  /** ms after a wake before gang checks that the agent really started on it. */
  wakeCheckMs = 180_000;
  /**
   * Self-heal: a delivered wake should start a turn that reads its messages. If, a few minutes on, the agent has sent no
   * hook event at all and those messages are still unread, the wake didn't take: show it offline (the messages stay
   * unread, so they reach it the next time it runs) and log why. Nothing is re-sent, so nothing can be done twice.
   */
  private watchWake(a: Agent, msgIds: number[]) {
    if (!a.session_id || !msgIds.length) return;
    const at = now(), sid = a.session_id;
    const t = setTimeout(() => {
      const cur = this.agent(a.team, a.name);
      if (!cur || cur.session_id !== sid || cur.status !== "working") return;
      const seen = (this.db.prepare("SELECT last_seen FROM sessions WHERE session_id=?").get(sid) as any)?.last_seen ?? 0;
      const stillUnread = this.unread(a.team, a.name).filter((m) => msgIds.includes(m.id)).length;
      if (seen > at || !stillUnread) return;
      this.setStatus(cur, "asleep");
      this.activity(a.team, "status", a.name, null, `was woken ${Math.round((now() - at) / 60_000)} min ago but never started; now offline (its ${stillUnread} message(s) wait, unread)`);
    }, this.wakeCheckMs);
    t.unref?.();
  }

  /** Stop hook long-poll. Resolves with continuation text, or null to let the agent stop. */
  stopWait(sid: string, timeoutMs: number, onCancel: (cb: () => void) => void, reconnect = false): Promise<string | null> {
    const a = this.agentBySession(sid);
    if (!a) return Promise.resolve(null);
    this.clearApproval(a);
    // settle what the lead handed it (unless a wake is about to continue it anyway). A hook reconnecting after a hub
    // restart is the same turn end, already settled: settling again would misread a reminder as ignored.
    if (!reconnect && !(this.pendingWakes(a).length && this.unread(a.team, a.name).length)) {
      const nudge = this.settleFollowups(a);
      if (nudge) { this.setStatus(a, "working"); return Promise.resolve(nudge); }
    }
    if (this.holdReason(a.team) && !this.pendingWakes(a).some((w) => w.from_agent === HUMAN)) { this.setStatus(a, "asleep"); return Promise.resolve(null); }
    // wakes whose messages it has already read (at a tool call) need no turn of their own
    if (this.pendingWakes(a).length && !this.unread(a.team, a.name).length)
      this.db.prepare("UPDATE wakes SET delivered_at=?, method='read' WHERE team=? AND to_agent=? AND delivered_at IS NULL").run(now(), a.team, a.name);
    const prev = this.waiters.get(sid);
    if (prev) { this.waiters.delete(sid); prev.resolve(null); }
    return new Promise((resolve) => {
      let done = false;
      const finish = (text: string | null) => { if (!done) { done = true; clearTimeout(timer); resolve(text); } };
      const waiter: Waiter = { team: a.team, name: a.name, resolve: finish };
      // Waiting costs nothing, so the wait runs until a message arrives or the hook's own limit (days); in practice the
      // app quitting or restarting ends it first (onCancel below).
      const timer = setTimeout(() => {
        if (this.waiters.get(sid) === waiter) {
          this.waiters.delete(sid);
          this.readySince.delete(sid);
          const cur = this.agentBySession(sid);
          if (cur) { this.setStatus(cur, "asleep"); this.activity(cur.team, "status", cur.name, null, "its listening window ended; now offline"); }
        }
        finish(null);
      }, timeoutMs);
      const parkedAt = now();
      onCancel(() => {
        if (this.waiters.get(sid) === waiter) {
          this.waiters.delete(sid);
          this.readySince.delete(sid);
          const cur = this.agentBySession(sid);
          if (cur && cur.status === "on_call") {
            this.setStatus(cur, "asleep");
            const m = Math.round((now() - parkedAt) / 60_000);
            this.activity(cur.team, "status", cur.name, null, `stopped listening after ${m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`} (its app ended the wait), now offline`);
          }
          // Claude Code killed the wait at its default 10-minute hook limit: this chat still has the old hook settings
          const held = now() - parkedAt;
          if (cur?.runtime === "claude" && held > 9.5 * 60_000 && held < 10.5 * 60_000)
            this.issues.set(`claude10:${cur.team}/${cur.name}`, { key: `claude10:${cur.team}/${cur.name}`, agent: cur.name, team: cur.team, since: now(),
              text: `${cur.name}'s Claude chat stopped listening for wakes 10 minutes after its turn (Claude Code's default hook limit).`,
              fix: `Close and reopen ${cur.name}'s chat so it loads gang's current hook settings.` });
          else if (cur?.runtime === "claude" && held >= 10.5 * 60_000) this.issues.delete(`claude10:${cur.team}/${cur.name}`);
        }
        finish(null);
      });
      this.waiters.set(sid, waiter);
      if (this.pendingWakes(a).length) return this.deliverWake(a, waiter);
      if (!this.readySince.has(sid)) this.readySince.set(sid, now());
      this.setStatus(a, "on_call");
    });
  }

  // ---------- tasks ----------
  tasks(team: string): (Task & { deps: number[]; blocked_by: number[] })[] {
    const all = this.db.prepare("SELECT * FROM tasks WHERE team=? ORDER BY id").all(team) as unknown as Task[];
    const byId = new Map(all.map((t) => [t.id, t]));
    return all.map((t) => {
      const deps: number[] = JSON.parse(t.depends_on);
      return { ...t, deps, blocked_by: deps.filter((d) => byId.get(d) && byId.get(d)!.status !== "done") };
    });
  }
  task(id: number) { return this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as Task | undefined; }

  addTask(team: string, by: string, p: { title: string; body?: string; owner?: string | null; depends_on?: number[] }) {
    if (!p.title?.trim()) throw new Error("title is required");
    if (p.owner && p.owner !== HUMAN && !this.agent(team, p.owner)) throw new Error(`no agent "${p.owner}"`);
    for (const d of p.depends_on ?? []) if (this.task(d)?.team !== team) throw new Error(`no task #${d} in this team`);
    const t = now();
    const r = this.db.prepare(`INSERT INTO tasks (team, title, body, status, owner, created_by, depends_on, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(team, p.title.trim(), p.body ?? null, p.owner ? "in_progress" : "open", p.owner ?? null, by,
      JSON.stringify(p.depends_on ?? []), t, t);
    const id = Number(r.lastInsertRowid);
    this.activity(team, "task", by, p.owner ?? null, `created task #${id} “${p.title.trim()}”${p.owner ? ` for ${p.owner}` : ""}`, id);
    if (p.owner && p.owner !== by) this.send(team, by, p.owner, `Assigned you task #${id}: ${p.title}${p.body ? `\n${p.body}` : ""}`, "task", null);
    return this.tasks(team).find((x) => x.id === id)!;
  }

  updateTask(team: string, by: string, id: number, p: { status?: string; owner?: string | null; note?: string; claim?: boolean }) {
    const t = this.task(id);
    if (!t || t.team !== team) throw new Error(`no task #${id}`);
    if (p.status && !TASK_STATUSES.includes(p.status)) throw new Error(`status must be one of ${TASK_STATUSES.join(", ")}`);
    let owner = t.owner;
    if (p.claim) owner = by;
    if (p.owner !== undefined) {
      if (p.owner && p.owner !== HUMAN && !this.agent(team, p.owner)) throw new Error(`no agent "${p.owner}"`);
      owner = p.owner;
    }
    const status = p.status ?? (p.claim && t.status === "open" ? "in_progress" : t.status);
    const notes = JSON.parse(t.notes);
    if (p.note) notes.push({ by, at: now(), text: p.note });
    this.db.prepare("UPDATE tasks SET status=?, owner=?, notes=?, updated=? WHERE id=?").run(status, owner, JSON.stringify(notes), now(), id);
    const changes = [status !== t.status && `moved it to ${status.replace("_", " ")}`, owner !== t.owner && (owner ? `assigned it to ${owner === by ? "themselves" : owner}` : "unassigned it"),
      p.note && `noted “${oneLine(p.note, 120)}”`].filter(Boolean).join(", ");
    this.activity(team, "task", by, owner, `updated task #${id} “${t.title}”: ${changes || "no change"}`, id);
    if (owner && owner !== t.owner && owner !== by) this.send(team, by, owner, `Assigned you task #${id}: ${t.title}`, "task");
    if (status === "done" && t.status !== "done") {
      if (t.created_by !== by && t.created_by !== HUB) this.send(team, by, t.created_by, `Task #${id} done: ${t.title}${p.note ? `\n${p.note}` : ""}`, "task");
      for (const dep of this.tasks(team)) {
        if (dep.deps.includes(id) && dep.blocked_by.length === 0 && dep.status !== "done" && dep.status !== "cancelled") {
          const who = dep.owner ?? dep.created_by;
          if (who !== by) this.send(team, HUB, who, `Task #${dep.id} "${dep.title}" is unblocked (#${id} is done).`, "task");
        }
      }
    }
    return this.tasks(team).find((x) => x.id === id)!;
  }

  // ---------- plans ----------
  // A plan is what the user approved with their lead: ordered steps, each with owners. Recording it hands nothing out;
  // the lead starts each step (planStep), which creates one task per owner and sends the hand-off. A step's state comes
  // from those tasks and its owners, so there's no second copy of anything to keep in sync.
  private planRow(team: string, ref: string | number): Plan {
    const all = this.db.prepare("SELECT * FROM plans WHERE team=? ORDER BY id").all(team) as unknown as Plan[];
    const key = String(ref ?? "").trim().toLowerCase();
    const p = typeof ref === "number" ? all.find((x) => x.id === ref)
      : all.find((x) => x.title.toLowerCase() === key && x.status === "active") ?? all.find((x) => x.title.toLowerCase() === key)
        ?? (/^#?\d+$/.test(key) ? all.find((x) => x.id === Number(key.replace("#", ""))) : undefined);
    if (!p) throw new Error(`no plan "${ref}". Active plans: ${all.filter((x) => x.status === "active").map((x) => `#${x.id} ${x.title}`).join(", ") || "(none)"}`);
    return p;
  }
  private planSteps(planId: number): PlanStep[] {
    return this.db.prepare("SELECT * FROM plan_steps WHERE plan_id=? ORDER BY idx").all(planId) as unknown as PlanStep[];
  }
  private cleanSteps(team: string, steps: any[]) {
    if (!Array.isArray(steps) || !steps.length) throw new Error("a plan needs at least one step: steps: [{title, owners[], detail?}]");
    return steps.map((st, i) => {
      const title = String(st?.title ?? "").trim();
      if (!title) throw new Error(`step ${i + 1} needs a title`);
      const owners = [...new Set((Array.isArray(st.owners) ? st.owners : st.owner ? [st.owner] : []).map((o: any) => String(o).trim()).filter(Boolean))] as string[];
      if (!owners.length) throw new Error(`step ${i + 1} (“${title}”) needs at least one owner`);
      const bad = owners.filter((o) => !this.agent(team, o));
      if (bad.length) throw new Error(`step ${i + 1}: no agent ${bad.map((b) => `"${b}"`).join(", ")} in this team. Known: ${this.agents(team).map((a) => a.name).join(", ")}`);
      return { title, owners, detail: String(st.detail ?? "").trim() };
    });
  }
  createPlan(team: string, by: string, p: { title: string; goal?: string; squad?: string | null; steps: any[] }) {
    const title = String(p.title ?? "").trim();
    if (!title) throw new Error("a plan needs a title");
    const steps = this.cleanSteps(team, p.steps);
    const squad = p.squad ? this.squad(team, p.squad).name : null;
    const t = now();
    const id = Number(this.db.prepare("INSERT INTO plans (team, title, goal, squad, status, created_by, created, updated) VALUES (?,?,?,?,'active',?,?,?)")
      .run(team, title, String(p.goal ?? "").trim(), squad, by, t, t).lastInsertRowid);
    steps.forEach((st, i) => this.db.prepare("INSERT INTO plan_steps (plan_id, idx, title, detail, owners) VALUES (?,?,?,?,?)")
      .run(id, i + 1, st.title, st.detail, JSON.stringify(st.owners)));
    this.activity(team, "plan", by, null, `recorded plan “${title}”: ${steps.map((s, i) => `${i + 1}. ${s.title} (${s.owners.join(", ")})`).join("; ")}`, id);
    return this.plan(team, id);
  }
  /** Start a step: one task per owner, with the hand-off message (it wakes them, like any task assignment). */
  planStep(team: string, by: string, ref: string | number, stepNo: number, message?: string) {
    const p = this.planRow(team, ref);
    if (p.status !== "active") throw new Error(`plan “${p.title}” is ${p.status}`);
    const steps = this.planSteps(p.id);
    const st = steps.find((x) => x.idx === Number(stepNo));
    if (!st) throw new Error(`plan “${p.title}” has steps 1–${steps.length}`);
    if (st.skipped) throw new Error(`step ${st.idx} was dropped from the plan`);
    if (st.started) throw new Error(`step ${st.idx} already started; message its owners directly, or update the plan`);
    const owners = JSON.parse(st.owners) as string[];
    const next = steps.find((x) => x.idx > st.idx && !x.skipped);
    const context = `Part of plan “${p.title}”${p.goal ? ` (${p.goal})` : ""}: step ${st.idx} of ${steps.filter((x) => !x.skipped).length}` +
      `${owners.length > 1 ? `, shared with ${owners.join(", ")}` : ""}.${next ? ` Next: step ${next.idx} “${next.title}” (${JSON.parse(next.owners).join(", ")}).` : " This is the last step."}`;
    this.db.prepare("UPDATE plan_steps SET started=?, handoff=? WHERE id=?").run(now(), message?.trim() || null, st.id);
    this.db.prepare("UPDATE plans SET updated=? WHERE id=?").run(now(), p.id);
    const tasks = owners.filter((o) => this.agent(team, o)).map((o) => {
      const body = [st.detail, message?.trim(), context, "When your part is finished, move your task to review or done with a one-line result note."].filter(Boolean).join("\n");
      const t = this.addTask(team, by, { title: `${st.title}`, body, owner: o });
      this.db.prepare("UPDATE tasks SET plan_step=? WHERE id=?").run(st.id, t.id);
      return t.id;
    });
    this.activity(team, "plan", by, owners.join(", "), `started step ${st.idx} of “${p.title}”: ${st.title} → ${owners.join(", ")}`, p.id);
    return { plan: p.title, step: st.idx, tasks };
  }
  /** Revise a plan: rename it, close it, or replace the steps that haven't started (a note says why, in its trail). */
  updatePlan(team: string, by: string, ref: string | number, u: { title?: string; goal?: string; status?: string; steps?: any[]; note?: string }) {
    const p = this.planRow(team, ref);
    const changes: string[] = [];
    if (u.title?.trim() && u.title.trim() !== p.title) { this.db.prepare("UPDATE plans SET title=? WHERE id=?").run(u.title.trim(), p.id); changes.push(`renamed to “${u.title.trim()}”`); }
    if (u.goal !== undefined && u.goal.trim() !== p.goal) { this.db.prepare("UPDATE plans SET goal=? WHERE id=?").run(u.goal.trim(), p.id); changes.push("new goal"); }
    if (u.steps) {
      const fresh = this.cleanSteps(team, u.steps);
      const steps = this.planSteps(p.id);
      const kept = steps.filter((x) => x.started);
      this.db.prepare("DELETE FROM plan_steps WHERE plan_id=? AND started IS NULL").run(p.id);
      fresh.forEach((st, i) => this.db.prepare("INSERT INTO plan_steps (plan_id, idx, title, detail, owners) VALUES (?,?,?,?,?)")
        .run(p.id, kept.length + i + 1, st.title, st.detail, JSON.stringify(st.owners)));
      changes.push(`steps from ${kept.length + 1} on are now: ${fresh.map((s, i) => `${kept.length + i + 1}. ${s.title} (${s.owners.join(", ")})`).join("; ")}`);
    }
    if (u.status && u.status !== p.status) {
      if (!["active", "done", "cancelled"].includes(u.status)) throw new Error("status must be active, done or cancelled");
      this.db.prepare("UPDATE plans SET status=? WHERE id=?").run(u.status, p.id); changes.push(u.status === "active" ? "reopened" : `marked ${u.status}`);
    }
    if (!changes.length && !u.note) return this.plan(team, p.id);
    this.db.prepare("UPDATE plans SET updated=? WHERE id=?").run(now(), p.id);
    this.activity(team, "plan", by, null, `updated plan “${p.title}”: ${[...changes, u.note && `why: ${oneLine(u.note, 200)}`].filter(Boolean).join("; ")}`, p.id);
    return this.plan(team, p.id);
  }
  plans(team: string, all = false) {
    const rows = this.db.prepare(`SELECT * FROM plans WHERE team=? ${all ? "" : "AND status='active'"} ORDER BY id`).all(team) as unknown as Plan[];
    return rows.map((p) => this.planView(p));
  }
  plan(team: string, ref: string | number) { return this.planView(this.planRow(team, ref)); }
  /** A plan with each step's live state: pending, active, needs you, done (or dropped), from its tasks and owners. */
  private planView(p: Plan) {
    const tasks = this.tasks(p.team);
    const unreadToUser = this.db.prepare(`SELECT m.from_agent, m.body, m.kind, m.created FROM messages m LEFT JOIN receipts r ON r.message_id=m.id AND r.agent='human'
      WHERE m.team=? AND m.to_agent='human' AND r.read_at IS NULL`).all(p.team) as any[];
    const steps = this.planSteps(p.id).map((st) => {
      const owners = JSON.parse(st.owners) as string[];
      const ts = tasks.filter((t) => t.plan_step === st.id);
      const live = ts.filter((t) => t.status !== "cancelled");
      const finished = st.started && live.length > 0 && live.every((t) => ["review", "done"].includes(t.status));
      const people = owners.map((o) => {
        const a = this.agent(p.team, o);
        const t = ts.find((x) => x.owner === o);
        // unread questions/blockers to the user from an owner still on the step (not task notices or heads-ups)
        const mineDone = t && ["review", "done", "cancelled"].includes(t.status);
        const asks = st.started && !finished && !mineDone ? unreadToUser.filter((m) => m.from_agent === o && m.created >= st.started! && !["task", "fyi", "finding", "decision"].includes(m.kind)) : [];
        const offline = a && stateOf(a) === "offline" && t && !["review", "done", "cancelled"].includes(t.status);
        return { name: o, state: a ? stateOf(a) : "gone", status_text: a?.status_text ?? null, task: t ? { id: t.id, status: t.status } : null,
          ...(asks.length ? { asks_you: asks.map((m) => oneLine(m.body, 200)) } : {}), ...(offline ? { reconnect: this.reconnectHint(a!) } : {}) };
      });
      const needs = !!st.started && !finished && people.some((x) => x.state === "needs you" || (x as any).asks_you);
      const state = st.skipped ? "dropped" : !st.started ? "pending" : finished ? "done" : needs ? "needs you" : "active";
      const notes = ts.flatMap((t) => (JSON.parse(t.notes) as any[]).map((n) => ({ ...n, owner: t.owner })));
      const trail = [
        ...(st.handoff ? [{ at: st.started, text: `hand-off: ${st.handoff}` }] : []),
        ...notes.map((n) => ({ at: n.at, text: `${n.by}: ${n.text}` })),
        ...(st.started ? (this.db.prepare(`SELECT from_agent, to_agent, kind, body, created FROM messages WHERE team=? AND created >= ? AND from_agent IN (${owners.map(() => "?").join(",")})
          AND ((to_agent='human' AND kind != 'task') OR kind IN ('finding','handoff','answer')) ORDER BY id DESC LIMIT 4`).all(p.team, st.started, ...owners) as any[]).reverse()
          .map((m) => ({ at: m.created, text: `${m.from_agent} → ${m.to_agent === "human" ? "you" : m.to_agent === "*" ? "everyone" : m.to_agent}${m.kind !== "msg" ? ` (${m.kind})` : ""}: ${oneLine(m.body, 240)}` })) : []),
      ].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-6);
      return { n: st.idx, title: st.title, detail: st.detail, owners: people, state, started: st.started, trail };
    });
    const counted = steps.filter((s) => s.state !== "dropped");
    const done = counted.filter((s) => s.state === "done").length;
    const current = counted.find((s) => s.state !== "done" && s.state !== "pending") ?? null;
    const next = counted.find((s) => s.state === "pending") ?? null;
    return { id: p.id, title: p.title, goal: p.goal, squad: p.squad, status: p.status, created: p.created, updated: p.updated,
      progress: `${done}/${counted.length}`, current: current?.n ?? null, next: next?.n ?? null, steps };
  }
  /** One line per active plan, for briefs. */
  planLine(v: ReturnType<Core["plan"]>) {
    const cur = v.steps.filter((s) => s.state === "active" || s.state === "needs you");
    const nx = v.steps.find((s) => s.n === v.next);
    return `#${v.id} ${v.title}: ${v.progress} steps done` +
      (cur.length ? `; ${cur.map((s) => `step ${s.n} ${s.state === "needs you" ? "NEEDS THE USER" : ""} (${s.owners.map((o) => `${o.name} ${o.state}`).join(", ")})`.replace("  ", " ")).join("; ")}` : "") +
      (nx ? `; next: step ${nx.n} “${oneLine(nx.title, 60)}” (${nx.owners.map((o) => o.name).join(", ")}) — not started` : cur.length ? "" : "; all steps done");
  }
  /** For the lead's follow-up when a plan task comes back: where the step and the plan stand now. */
  planNote(taskId: number): string | null {
    const t = this.task(taskId);
    if (!t?.plan_step) return null;
    const st = this.db.prepare("SELECT * FROM plan_steps WHERE id=?").get(t.plan_step) as PlanStep | undefined;
    if (!st) return null;
    const p = this.db.prepare("SELECT * FROM plans WHERE id=?").get(st.plan_id) as Plan | undefined;
    if (!p || p.status !== "active") return null;
    const v = this.planView(p);
    const s = v.steps.find((x) => x.n === st.idx)!;
    if (s.state !== "done") {
      const left = s.owners.filter((o) => !o.task || !["review", "done", "cancelled"].includes(o.task.status)).map((o) => o.name);
      return `- plan “${p.title}”: step ${st.idx} isn't finished yet (still with ${left.join(", ")})`;
    }
    const nx = v.steps.find((x) => x.n === v.next);
    return `- plan “${p.title}”: step ${st.idx} “${st.title}” is done (${v.progress}). ` +
      (nx ? `Next in the plan: step ${nx.n} “${nx.title}” (${nx.owners.map((o) => o.name).join(", ")}). Decide whether to start it (lead action plan_step) or adjust the plan; tell the user briefly.`
        : `That was the last step: tell the user, and mark the plan done (plan_update status done) once they agree.`);
  }
  /** The plan steps an agent is on right now, for its briefing. */
  agentPlanContext(a: Agent): string[] {
    const mine = this.tasks(a.team).filter((t) => t.owner === a.name && t.plan_step && !["done", "cancelled"].includes(t.status));
    const out: string[] = [];
    for (const t of mine) {
      const st = this.db.prepare("SELECT * FROM plan_steps WHERE id=?").get(t.plan_step) as PlanStep | undefined;
      const p = st && this.db.prepare("SELECT * FROM plans WHERE id=? AND status='active'").get(st.plan_id) as Plan | undefined;
      if (!st || !p) continue;
      const steps = this.planSteps(p.id).filter((x) => !x.skipped);
      const next = steps.find((x) => x.idx > st.idx);
      const others = (JSON.parse(st.owners) as string[]).filter((o) => o !== a.name);
      out.push(`- “${p.title}” (approved by the user): you're on step ${st.idx} of ${steps.length}, “${st.title}” (task #${t.id})` +
        `${others.length ? `, with ${others.join(", ")}` : ""}.${next ? ` Next: step ${next.idx} “${next.title}” (${JSON.parse(next.owners).join(", ")}); the lead hands it off.` : " It's the last step."}`);
    }
    return out;
  }

  // ---------- decisions ----------
  decisions(team: string, all = false): Decision[] {
    return this.db.prepare(`SELECT * FROM decisions WHERE team=? ${all ? "" : "AND status='active'"} ORDER BY id`).all(team) as unknown as Decision[];
  }
  decide(team: string, by: string, title: string, body: string, supersedes: number | null = null): Decision {
    if (!title?.trim()) throw new Error("title is required");
    if (supersedes) {
      const old = this.db.prepare("SELECT * FROM decisions WHERE id=? AND team=?").get(supersedes, team);
      if (!old) throw new Error(`no decision #${supersedes}`);
      this.db.prepare("UPDATE decisions SET status='superseded' WHERE id=?").run(supersedes);
    }
    const r = this.db.prepare("INSERT INTO decisions (team, title, body, decided_by, supersedes, created) VALUES (?,?,?,?,?,?)")
      .run(team, title.trim(), body ?? "", by, supersedes, now());
    const id = Number(r.lastInsertRowid);
    this.send(team, by, "*", `Decision #${id}: ${title}${body ? `\n${body}` : ""}${supersedes ? `\n(supersedes #${supersedes})` : ""}`, "decision", null, { wake: false });
    this.activity(team, "decision", by, null, `${title}${body ? ` — ${body}` : ""}`, id);
    return this.db.prepare("SELECT * FROM decisions WHERE id=?").get(id) as unknown as Decision;
  }
  retractDecision(team: string, by: string, id: number) {
    const d = this.db.prepare("SELECT * FROM decisions WHERE id=? AND team=?").get(id, team) as Decision | undefined;
    if (!d) throw new Error(`no decision #${id}`);
    this.db.prepare("UPDATE decisions SET status='retracted' WHERE id=?").run(id);
    this.send(team, by, "*", `Decision #${id} "${d.title}" was retracted by ${by}.`, "decision", null, { wake: false });
    this.activity(team, "decision", by, null, `retracted decision #${id}: ${d.title}`, id);
  }

  // ---------- file claims ----------
  activeClaims(team: string): Claim[] {
    return this.db.prepare("SELECT * FROM claims WHERE team=? AND released IS NULL AND expires > ? ORDER BY id").all(team, now()) as unknown as Claim[];
  }
  claim(a: Agent, patterns: string[], opts: { minutes?: number; exclusive?: boolean; note?: string } = {}) {
    const base = a.cwd ?? "/";
    const abs = patterns.map((p) => (isAbsolute(p) ? p : resolve(base, p)));
    const others = this.activeClaims(a.team).filter((c) => c.agent !== a.name);
    const conflicts = [];
    const claimed = [];
    for (const p of abs) {
      const hit = others.find((c) => (c.exclusive || opts.exclusive !== false) && patternsOverlap(c.pattern, p));
      if (hit) { conflicts.push({ pattern: p, held_by: hit.agent, their_pattern: hit.pattern, note: hit.note, until: new Date(hit.expires).toISOString() }); continue; }
      this.db.prepare("UPDATE claims SET released=? WHERE team=? AND agent=? AND pattern=? AND released IS NULL").run(now(), a.team, a.name, p);
      this.db.prepare("INSERT INTO claims (team, agent, pattern, exclusive, note, created, expires) VALUES (?,?,?,?,?,?,?)")
        .run(a.team, a.name, p, opts.exclusive === false ? 0 : 1, opts.note ?? null, now(), now() + (opts.minutes ?? 120) * 60_000);
      claimed.push(p);
    }
    if (claimed.length) this.activity(a.team, "claim", a.name, null, `claimed ${claimed.map(short).join(", ")}${opts.note ? ` — ${opts.note}` : ""}`);
    return { claimed, conflicts };
  }
  release(a: Agent, patterns?: string[]) {
    const base = a.cwd ?? "/";
    const abs = patterns?.map((p) => (isAbsolute(p) ? p : resolve(base, p)));
    const mine = this.activeClaims(a.team).filter((c) => c.agent === a.name && (!abs || abs.includes(c.pattern)));
    for (const c of mine) this.db.prepare("UPDATE claims SET released=? WHERE id=?").run(now(), c.id);
    if (mine.length) this.activity(a.team, "claim", a.name, null, `released ${mine.map((c) => short(c.pattern)).join(", ")}`);
    return mine.length;
  }
  releaseClaim(team: string, id: number) {
    const c = this.db.prepare("SELECT * FROM claims WHERE id=? AND team=?").get(id, team) as Claim | undefined;
    if (!c) throw new Error(`no claim #${id}`);
    this.db.prepare("UPDATE claims SET released=? WHERE id=?").run(now(), id);
    this.activity(team, "claim", HUMAN, c.agent, `released ${c.agent}'s claim on ${short(c.pattern)}`);
  }
  /** Claims held by others that cover any of these absolute paths. */
  editConflicts(a: Agent, paths: string[]): Claim[] {
    const others = this.activeClaims(a.team).filter((c) => c.agent !== a.name && c.exclusive);
    return others.filter((c) => paths.some((p) => globMatch(c.pattern, p)));
  }

  /** Team context injected at session start / registration. */
  briefing(a: Agent): string {
    const decisions = this.decisions(a.team);
    const myTasks = this.tasks(a.team).filter((t) => t.owner === a.name && t.status !== "done" && t.status !== "cancelled");
    const claims = this.activeClaims(a.team).filter((c) => c.agent !== a.name);
    const mates = this.agents(a.team).filter((x) => x.name !== a.name);
    const team = this.team(a.team);
    const parts = [`[gang] You are ${a.name} (${a.role}) on team "${team?.name ?? a.team}".`];
    if (mates.length) parts.push(`Teammates: ${mates.map((m) => `${m.name} (${m.role}, ${stateOf(m)})`).join(", ")}.`);
    const squads = this.squadsOf(a.team, a.name);
    if (squads.length) parts.push(`Your squads (set up by the user):\n${squads.map((q) => `- ${q.name}${q.responsibility ? `: ${oneLine(q.responsibility, 160)}` : ""}. ` +
      `Members: ${q.members.map((n) => n === a.name ? "you" : n).join(", ")}.` +
      `${q.captain ? q.captain === a.name ? " You're its captain, appointed by the user: when the user, their lead or teammates bring the squad's work to you, coordinate it (who does what, unblocking), not technical calls for others." : ` Captain: ${q.captain}, appointed by the user to coordinate the squad's work.` : ""}` +
      `${q.agreements ? ` Working agreements: ${oneLine(q.agreements, 240)}` : ""}`).join("\n")}\nSquads are context, not walls: message anyone directly, including outside your squads.`);
    const planCtx = this.agentPlanContext(a);
    if (planCtx.length) parts.push(`Plans you're part of:\n${planCtx.join("\n")}`);
    if (decisions.length) parts.push(`Team decisions in effect — follow these:\n${decisions.map((d) => `- #${d.id} ${d.title}${d.body ? `: ${oneLine(d.body, 160)}` : ""}`).join("\n")}`);
    if (myTasks.length) parts.push(`Your open tasks:\n${myTasks.map((t) => `- #${t.id} [${t.status}] ${t.title}${t.blocked_by.length ? ` (blocked by #${t.blocked_by.join(", #")})` : ""}`).join("\n")}`);
    if (claims.length) parts.push(`Files claimed by teammates (ask before editing):\n${claims.map((c) => `- ${short(c.pattern)} — ${c.agent}${c.note ? ` (${c.note})` : ""}`).join("\n")}`);
    const unread = this.unread(a.team, a.name).length;
    if (unread) parts.push(`You have ${unread} unread message(s); use \`inbox\`.`);
    return parts.join("\n");
  }

  // ---------- hooks ----------
  hookEvent(runtime: string, event: string, p: Record<string, any>): HookResult {
    const sid: string | undefined = p.session_id;
    if (!sid) return {};
    this.db.prepare(`INSERT INTO sessions (session_id, runtime, cwd, transcript_path, last_event, last_seen)
      VALUES (?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET cwd=COALESCE(excluded.cwd, cwd),
      transcript_path=COALESCE(excluded.transcript_path, transcript_path), last_event=excluded.last_event, last_seen=excluded.last_seen`)
      .run(sid, runtime, p.cwd ?? null, p.transcript_path ?? null, event, now());
    // The Claude desktop app reopens a chat under a new session id: follow it back to the agent (or lead) it belongs to.
    if (runtime === "claude" && p.transcript_path && !this.agentBySession(sid) && !this.leadBySession(sid)) this.adoptReopened(sid, p.transcript_path);

    // The lead: bind on its register call, then give it a one-line notice when the user talks to it.
    if (event === "PostToolUse" && /gang.*lead$/.test(String(p.tool_name ?? "")) && p.tool_input?.action === "register") {
      const out = String(typeof p.tool_response === "string" ? p.tool_response : JSON.stringify(p.tool_response ?? ""));
      const id = out.match(/\\?"lead_id\\?":\s*\\?"([^"\\]+)/)?.[1];
      if (id && !this.agentBySession(sid)) this.bindLeadSession(id, sid, p.transcript_path ?? null);
    }
    const lead = this.leadSession(sid);
    if (lead) {
      this.db.prepare("UPDATE leads SET last_seen=?, transcript_path=COALESCE(?, transcript_path) WHERE id=?").run(now(), p.transcript_path ?? null, lead.id);
      if (event === "UserPromptSubmit" || event === "PostToolUse" || event === "SessionStart") { const w = this.leadWaiters.get(sid); if (w) { this.leadWaiters.delete(sid); w(null); } }
      if (event === "UserPromptSubmit") this.recordPrompt(lead.team ?? "", `lead:${lead.name}`, String(p.prompt ?? ""));
      if (lead.status === "approved" && (event === "UserPromptSubmit" || event === "SessionStart")) return { context: this.leadNotice(lead) };
      return {};
    }

    // Claude: bind the session when the agent calls our register tool.
    if (event === "PostToolUse" && /gang.*register$/.test(String(p.tool_name ?? "")) && p.tool_input?.name) {
      const out = String(typeof p.tool_response === "string" ? p.tool_response : JSON.stringify(p.tool_response ?? ""));
      const teamId = out.match(/\\?"team_id\\?":\s*\\?"([^"\\]+)/)?.[1];
      const cand = teamId ? this.agent(teamId, p.tool_input.name) : this.agents().find((x) => x.name === p.tool_input.name && !x.session_id);
      if (cand) this.bindSession(cand.team, cand.name, sid);
    }

    const a = this.agentBySession(sid);
    if (!a) return {};
    if (p.transcript_path && p.transcript_path !== a.transcript_path) {
      this.db.prepare("UPDATE agents SET transcript_path=?, meta_at=NULL WHERE team=? AND name=?").run(p.transcript_path, a.team, a.name);
      a.transcript_path = p.transcript_path; a.meta_at = null;
    }
    this.refreshMeta(a);
    if (event === "PermissionRequest") {
      this.setApproval(a, describeTool(p.tool_name, p.tool_input), p.tool_name ?? null);
      return {};
    }
    if (event === "Notification") {
      if (String(p.notification_type ?? p.message ?? "").match(/permission/i) && !a.approval) this.setApproval(a, String(p.message ?? "a permission prompt"), null);
      return {};
    }
    if (event === "PreToolUse") {
      const paths = editPaths(p.tool_name, p.tool_input, p.cwd ?? a.cwd ?? "/");
      const hits = paths.length ? this.editConflicts(a, paths) : [];
      if (!hits.length) return {};
      const c = hits[0];
      this.activity(a.team, "claim", a.name, c.agent, `was stopped from editing ${short(paths[0])} (claimed by ${c.agent})`);
      return { deny: `[gang] ${short(paths[0])} is claimed by teammate ${c.agent}${c.note ? ` (${c.note})` : ""} until ` +
        `${new Date(c.expires).toLocaleTimeString()}. Coordinate first: \`send\` ${c.agent} a message (or ask the user) and edit after they release it.` };
    }
    if (event === "StopFailure") {
      // the turn died on an API error, so Stop (and the on-call wait) never ran
      const err = String(p.error ?? "unknown");
      if (/rate_limit/.test(err)) {
        const text = `${p.error_details ?? ""} ${p.last_assistant_message ?? ""}`;
        this.markLimited(a, claudeResetAt(text, now()), oneLine(text, 200));
      } else {
        this.setStatus(a, "asleep");
        this.activity(a.team, "status", a.name, null, `its turn ended on an API error (${err}); it needs you to resume it`);
      }
      return {};
    }
    if (event === "PostToolUse" || event === "UserPromptSubmit" || event === "SessionStart" || event === "Stop") this.clearApproval(a);
    if ((event === "PostToolUse" || event === "UserPromptSubmit") && a.limited_until) this.clearLimit(a);
    if (event === "UserPromptSubmit") this.recordPrompt(a.team, a.name, String(p.prompt ?? ""));
    if (event === "PostToolUse") this.engage(a);
    if (event === "UserPromptSubmit" && !String(p.prompt ?? "").includes("[gang]")) {
      this.db.prepare("UPDATE agents SET auto_turns=0 WHERE team=? AND name=?").run(a.team, a.name); // the user is back in the loop
    }
    if (event === "SessionStart") {
      // a chat that was reopened (not a compaction) has loaded the current hook settings
      if (p.source !== "compact") this.issues.delete(`claude10:${a.team}/${a.name}`);
      const w = this.waiters.get(sid);
      if (w) { this.waiters.delete(sid); w.resolve(null); }
      // Opening or resuming a chat fires this without any turn running; only a compaction happens mid-turn.
      // Otherwise the agent shows as "working" until its next turn ends, which may be days away.
      this.setStatus(a, p.source === "compact" ? "working" : "asleep");
      return { context: this.briefing(a) };
    }
    if (event === "UserPromptSubmit" || event === "PostToolUse") {
      const w = this.waiters.get(sid);
      if (w) { this.waiters.delete(sid); w.resolve(null); }
      this.setStatus(a, "working");
      return { context: this.notice(a) };
    }
    return {};
  }

  // ---------- the lead (the user's own delegate agent) ----------
  leads(): Lead[] { return this.db.prepare("SELECT * FROM leads WHERE status != 'revoked' ORDER BY created").all() as unknown as Lead[]; }
  lead(id: string) { return this.db.prepare("SELECT * FROM leads WHERE id=?").get(id) as Lead | undefined; }
  /** Approved leads: one per team, plus at most one gang-wide lead (team null) for teams without their own. */
  activeLeads() { return this.db.prepare("SELECT * FROM leads WHERE status='approved' ORDER BY approved").all() as unknown as Lead[]; }
  /** The lead that hears about this team: its own lead, else the gang-wide one. */
  leadFor(team: string | null | undefined) {
    if (!team) return undefined;
    return this.db.prepare("SELECT * FROM leads WHERE status='approved' AND (team=? OR team IS NULL) ORDER BY team IS NULL, approved DESC LIMIT 1").get(team) as Lead | undefined;
  }
  /** Teams this lead covers. */
  leadTeams(l: Lead): string[] {
    if (l.team) return [l.team];
    const own = new Set(this.activeLeads().filter((x) => x.team).map((x) => x.team!));
    return this.teams().map((t) => t.id).filter((t) => !own.has(t));
  }
  /** Most recently approved lead (any team); for places that just need "a" lead, like the dashboard's fallback. */
  activeLead() { return this.db.prepare("SELECT * FROM leads WHERE status='approved' ORDER BY approved DESC LIMIT 1").get() as Lead | undefined; }
  /** The lead bound to this session, unless the session is also a team agent (agent behavior always wins). */
  leadSession(sid: string | null | undefined) { return sid && !this.agentBySession(sid) ? this.leadBySession(sid) : undefined; }
  leadBySession(sid: string | null | undefined) {
    if (!sid) return undefined;
    return this.db.prepare("SELECT * FROM leads WHERE session_id=? AND status != 'revoked' ORDER BY (status='approved') DESC, created DESC LIMIT 1").get(sid) as Lead | undefined;
  }
  /** One-time codes baked into the lead prompt the user copies: a session that presents one is approved right away,
   * since only the user (from the dashboard or `gang lead prompt`) hands them out. */
  leadCodes = new Map<string, { exp: number; team: string | null }>(); // code -> expires at, team it leads
  newLeadCode(team: string | null = null): string {
    const t = now();
    for (const [c, x] of this.leadCodes) if (x.exp < t) this.leadCodes.delete(c);
    if (team && !this.team(team)) throw new Error(`no team "${team}"`);
    const code = randomUUID().slice(0, 8);
    this.leadCodes.set(code, { exp: t + 24 * 3600_000, team: team ? this.team(team)!.id : null });
    return code;
  }
  /** A session asks to be the user's lead. With a valid setup code it's approved at once; otherwise it waits for the user. */
  registerLead(p: { name: string; runtime: string; cwd: string; session_id?: string | null; code?: string | null; team?: string | null }): Lead {
    const c = p.code ? this.leadCodes.get(p.code) : undefined;
    const valid = !!c && c.exp > now();
    if (valid) this.leadCodes.delete(p.code!);
    // the team comes from the setup code; without one, from what the session asked for (the user confirms on approval)
    const team = valid ? c!.team : p.team ? (this.team(p.team)?.id ?? (() => { throw new Error(`no team "${p.team}"`); })()) : null;
    const existing = this.leadBySession(p.session_id);
    if (existing) {
      this.db.prepare("UPDATE leads SET name=?, last_seen=? WHERE id=?").run(p.name, now(), existing.id);
      if (valid) {
        // a fresh setup code decides the team, also for a chat that's already a lead (re-pasted for another team)
        this.db.prepare("UPDATE leads SET team=? WHERE id=?").run(team, existing.id);
        if (existing.status === "pending") this.approveLead(existing.id);
        else this.db.prepare("UPDATE leads SET status='revoked' WHERE status='approved' AND id != ? AND team IS ?").run(existing.id, team);
      }
      return this.lead(existing.id)!;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO leads (id, name, runtime, session_id, cwd, status, created, last_seen, team) VALUES (?,?,?,?,?,'pending',?,?,?)`)
      .run(id, p.name, p.runtime, p.session_id ?? null, p.cwd, now(), now(), team);
    if (valid) return this.approveLead(id);
    this.notify("gang: a session wants to be your lead", `${p.name} (${p.runtime})${team ? ` for team ${this.team(team)?.name}` : ""} — approve it in the dashboard or with \`gang lead approve\``);
    return this.lead(id)!;
  }
  bindLeadSession(id: string, sid: string, transcript: string | null) {
    const l = this.lead(id);
    if (!l) return;
    const prev = this.db.prepare("SELECT * FROM leads WHERE session_id=? AND id != ? AND status='approved'").get(sid, id) as Lead | undefined;
    this.db.prepare("UPDATE leads SET session_id=?, transcript_path=COALESCE(?, transcript_path) WHERE id=?").run(sid, transcript, id);
    if (prev) { // same session re-registered (e.g. its MCP server restarted): keep its approval
      this.db.prepare("UPDATE leads SET status='approved', approved=?, seen_activity=?, seen_message=?, noticed_message=?, wake_on_needs=?, team=? WHERE id=?")
        .run(prev.approved, prev.seen_activity, prev.seen_message, prev.noticed_message, prev.wake_on_needs, prev.team, id);
      this.db.prepare("UPDATE leads SET status='revoked' WHERE id=?").run(prev.id);
    }
  }
  approveLead(id: string) {
    const l = this.lead(id);
    if (!l) throw new Error("no such lead");
    if (l.status !== "pending") throw new Error(l.status === "approved" ? "that session is already your lead" : "that lead request was rejected or revoked; ask the session to register again");
    const maxA = (this.db.prepare("SELECT COALESCE(MAX(id),0) m FROM activity").get() as any).m;
    const maxM = (this.db.prepare("SELECT COALESCE(MAX(id),0) m FROM messages").get() as any).m;
    // replaces only the lead of the same team (or the previous gang-wide lead)
    this.db.prepare("UPDATE leads SET status='revoked' WHERE status='approved' AND id != ? AND team IS ?").run(id, l.team);
    this.db.prepare("UPDATE leads SET status='approved', approved=?, seen_activity=?, seen_message=?, noticed_message=? WHERE id=?").run(now(), maxA, maxM, maxM, id);
    return this.lead(id)!;
  }
  revokeLead(id: string) {
    this.db.prepare("UPDATE leads SET status='revoked' WHERE id=?").run(id);
    const l = this.lead(id);
    if (l?.session_id) { const w = this.leadWaiters.get(l.session_id); if (w) { this.leadWaiters.delete(l.session_id); w(null); } }
  }
  setLeadWake(id: string, on: boolean) { this.db.prepare("UPDATE leads SET wake_on_needs=? WHERE id=?").run(on ? 1 : 0, id); }

  /** Things that need the user right now, across all teams (or only these teams). */
  needsYou(teams?: string[]) {
    const all = this.needsYouAll();
    if (!teams) return all;
    const inT = (x: { team: string }) => teams.includes(x.team);
    return { approvals: all.approvals.filter(inT), unread: all.unread.filter(inT), limited: all.limited.filter(inT),
      stuck: all.stuck.filter(inT), issues: all.issues.filter((i: any) => !i.team || teams.includes(i.team)) };
  }
  private needsYouAll() {
    const approvals = (this.db.prepare("SELECT * FROM agents WHERE approval IS NOT NULL").all() as unknown as Agent[]).map((a) => ({ team: a.team, agent: a.name, app: a.app, session_title: a.title, ...JSON.parse(a.approval!) }));
    const unread = this.db.prepare(`SELECT m.* FROM messages m LEFT JOIN receipts r ON r.message_id=m.id AND r.agent='human'
      WHERE m.to_agent='human' AND r.read_at IS NULL ORDER BY m.id`).all() as unknown as Message[];
    // out of usage: waiting for the reset, or reset and waiting for the user to resume the chat
    const limited = (this.db.prepare("SELECT * FROM agents WHERE limited_until IS NOT NULL ORDER BY limited_until").all() as unknown as Agent[])
      .map((a) => ({ team: a.team, agent: a.name, app: a.app, session_title: a.title, until: a.limited_until!, ready: a.limited_until! <= now() }));
    // teammates (or the lead) needed an agent that wasn't listening, and it still hasn't picked it up
    const stuck = (this.db.prepare(`SELECT w.team, w.to_agent AS agent, MIN(w.created) AS since, COUNT(*) AS n, a.app, a.title AS session_title
      FROM wakes w JOIN agents a ON a.team=w.team AND a.name=w.to_agent
      WHERE w.delivered_at IS NULL AND w.created < ? AND w.created > ? AND a.status NOT IN ('working','waiting_permission') AND a.limited_until IS NULL
      GROUP BY w.team, w.to_agent`).all(now() - 5 * 60_000, now() - 3 * 86_400_000) as any[]);
    const issues = [...this.issues.values()];
    return { approvals, unread, limited, stuck, issues };
  }
  /** One-line hint injected when the user talks to their lead. */
  private leadRoster = new Map<string, string>();
  private leadPromptAt = new Map<string, number>();
  leadNotice(lead: Lead): string | null {
    const l = { ...lead, last_noticed: this.leadNoticedAt.get(lead.id) ?? 0 };
    const teams = this.leadTeams(lead);
    const { approvals, unread } = this.needsYou(teams);
    const fresh = unread.filter((m) => m.id > l.noticed_message);
    const maxA = (this.db.prepare("SELECT COALESCE(MAX(id),0) m FROM activity").get() as any).m;
    // the lead's own actions (labeled via) aren't news to it
    const inT = `team IN (${teams.map(() => "?").join(",") || "''"})`;
    const otherNew = (this.db.prepare(`SELECT COUNT(*) n FROM activity WHERE id > ? AND via IS NULL AND ${inT}`).get(Math.max(l.seen_activity, l.noticed_activity), ...teams) as any).n;
    const newApprovals = approvals.filter((x) => x.at > l.last_noticed);
    const back = this.db.prepare("SELECT agent FROM followups WHERE lead_id=? AND ready_at IS NOT NULL AND delivered_at IS NULL").all(l.id) as any[];
    // the roster when it changed, or when the user comes back after a break (the start of a working session)
    let roster = this.roster(teams);
    const prevR = this.leadRoster.get(l.id), lastAt = this.leadPromptAt.get(l.id) ?? 0;
    this.leadPromptAt.set(l.id, now());
    if (roster && roster === prevR && now() - lastAt < 30 * 60_000) roster = null;
    else if (roster) this.leadRoster.set(l.id, roster);
    if (!fresh.length && !newApprovals.length && otherNew <= 0 && !back.length) return roster;
    const maxM = (this.db.prepare("SELECT COALESCE(MAX(id),0) m FROM messages").get() as any).m;
    this.db.prepare("UPDATE leads SET noticed_message=?, noticed_activity=? WHERE id=?").run(maxM, maxA, l.id);
    this.leadNoticedAt.set(l.id, now());
    const parts = [];
    // what came back goes in whole, so the lead knows without having to look (and the user never has to relay it)
    const results = back.length ? this.followupText(l.id) : null;
    const covered = new Set((this.db.prepare("SELECT msg_id FROM followups WHERE lead_id=? AND ask='(report)'").all(l.id) as any[]).map((r) => r.msg_id));
    const loose = fresh.filter((m) => !covered.has(m.id) && m.from_agent !== HUB);
    if (loose.length) parts.push(`new for the user:\n${loose.slice(-6).map((m) => `- ${m.from_agent}${m.kind !== "msg" ? ` (${m.kind})` : ""}: ${oneLine(m.body, 300)}`).join("\n")}`);
    if (approvals.length) parts.push(`${approvals.length} approval(s) waiting (${approvals.map((a) => a.agent).join(", ")})`);
    if (otherNew > 0) parts.push(`${otherNew} team event(s) since your last brief`);
    const head = parts.length ? `[gang] Since your last look: ${parts.join("; ")}. Use the gang \`lead\` tool (action "brief") if it's relevant to what the user is asking.` : "";
    return [results, head, roster].filter(Boolean).join("\n\n") || null;
  }
  /**
   * Who is reachable, per team, for the lead at each user message: first correct anything shown ready whose hook isn't
   * actually connected, then list states, and name offline agents that have work waiting with how to reconnect them,
   * all at once. Agents idle for a week are left out.
   */
  roster(teams?: string[]): string | null {
    const week = now() - 7 * 86_400_000;
    const lines: string[] = [];
    for (const t of this.teams().filter((x) => !teams || teams.includes(x.id))) {
      const as = this.agents(t.id).filter((a) => a.last_seen > week || this.unread(t.id, a.name).length);
      if (!as.length) continue;
      for (const a of as) if (a.status === "on_call" && !(a.session_id && this.waiters.has(a.session_id))) this.setStatus(a, "asleep");
      const by = new Map<string, string[]>();
      for (const a of this.agents(t.id).filter((x) => as.some((y) => y.name === x.name))) {
        const st = stateOf(a); by.set(st, [...(by.get(st) ?? []), a.name]);
      }
      const order = ["needs you", "working", "ready", "offline"];
      const waiting = as.map((a) => this.agent(t.id, a.name)!).filter((a) => stateOf(a) === "offline").map((a) => {
        const unread = this.unread(t.id, a.name).length;
        const tasks = this.tasks(t.id).filter((x) => x.owner === a.name && ["open", "in_progress"].includes(x.status)).length;
        return unread || tasks ? `${a.name} (${[unread && `${unread} unread`, tasks && `${tasks} open task(s)`].filter(Boolean).join(", ")}): ${this.reconnectHint(a)}` : null;
      }).filter(Boolean);
      lines.push(`${t.name}: ${order.filter((k) => by.has(k)).map((k) => `${k} ${by.get(k)!.join(", ")}`).join("; ")}` +
        (waiting.length ? `\n  offline with work waiting (it stays theirs; ask the user once to reconnect them all):\n  - ${waiting.join("\n  - ")}` : ""));
    }
    return lines.length ? `[gang] Team availability now (ready = reachable at no cost):\n${lines.join("\n")}` : null;
  }
  /** Wake the lead (only if the user turned that on) when something needs the user. */
  pokeLead(team: string, text: string) {
    const l = this.leadFor(team);
    if (!l?.session_id || !(l.wake_on_needs || this.openFollowups(l.id).length || this.agentsBusy(this.leadTeams(l)).length)) return;
    const w = this.leadWaiters.get(l.session_id);
    if (!w) return;
    this.leadWaiters.delete(l.session_id);
    w(`[gang] Something needs the user: ${text}\nCall the gang \`lead\` tool with action "brief", then tell the user briefly in this chat.`);
  }
  // ---------- lead follow-ups: what it handed out, and what came back ----------
  addFollowup(team: string, agent: string, ask: string, msgId: number) {
    const l = this.leadFor(team);
    if (!l) return;
    // which open task of the agent's is this about? ("Assigned you task #12", "please take task #17")
    const taskId = [...ask.matchAll(/#(\d+)/g)].map((m) => this.task(Number(m[1])))
      .find((t) => t && t.team === team && t.owner === agent && !["done", "cancelled"].includes(t.status))?.id ?? null;
    const open = this.db.prepare("SELECT * FROM followups WHERE lead_id=? AND team=? AND agent=? AND ready_at IS NULL").get(l.id, team, agent) as any;
    if (open) this.db.prepare("UPDATE followups SET ask=?, touched=?, nudged=0, task_id=COALESCE(?, task_id) WHERE id=?")
      .run(`${open.ask} / ${ask}`.slice(-600), now(), taskId, open.id);
    else this.db.prepare("INSERT INTO followups (lead_id, team, agent, ask, msg_id, created, touched, task_id) VALUES (?,?,?,?,?,?,?,?)")
      .run(l.id, team, agent, ask, msgId, now(), now(), taskId);
  }
  /** Delegations still out: not reported back, and asked or worked on in the last 24 h. */
  openFollowups(leadId: string) {
    return this.db.prepare("SELECT * FROM followups WHERE lead_id=? AND ready_at IS NULL AND touched > ?").all(leadId, now() - 24 * 3600_000) as any[];
  }
  /** The agent did something after the lead's request (a tool call or a gang call). */
  engage(a: Agent) {
    this.db.prepare("UPDATE followups SET engaged=1, touched=? WHERE team=? AND agent=? AND ready_at IS NULL").run(now(), a.team, a.name);
  }
  /** Who or what the agent is waiting on: its running jobs, and teammates it asked something that haven't replied. */
  private waitingOn(a: Agent, sinceMsg: number): string[] {
    const out: string[] = [];
    const jobs = this.db.prepare("SELECT id FROM jobs WHERE team=? AND owner=? AND status='running'").all(a.team, a.name) as any[];
    for (const j of jobs) out.push(`job #${j.id}`);
    const asks = this.db.prepare(`SELECT * FROM messages WHERE team=? AND from_agent=? AND id > ? AND kind IN ('question','handoff')
      AND to_agent NOT IN ('human','*')`).all(a.team, a.name, sinceMsg) as unknown as Message[];
    for (const m of asks) {
      const replied = this.db.prepare("SELECT 1 FROM messages WHERE team=? AND from_agent=? AND (to_agent=? OR to_agent='*') AND id > ?")
        .get(a.team, m.to_agent, a.name, m.id);
      if (!replied && !out.includes(m.to_agent)) out.push(m.to_agent);
    }
    return out;
  }
  private digest(a: Agent, f: any, fromMsg = f.msg_id) {
    const msgs = this.db.prepare("SELECT * FROM messages WHERE team=? AND from_agent=? AND id > ? ORDER BY id").all(a.team, a.name, fromMsg) as unknown as Message[];
    const tasks = this.db.prepare("SELECT text FROM activity WHERE team=? AND actor=? AND kind='task' AND ts >= ? ORDER BY id").all(a.team, a.name, f.created) as any[];
    return [
      ...msgs.map((m) => `- ${m.kind === "finding" ? "finding" : m.to_agent === HUMAN ? "to the user" : m.to_agent === "*" ? `to everyone (${m.kind})` : `to ${m.to_agent}${m.kind !== "msg" ? ` (${m.kind})` : ""}`}: ${oneLine(m.body, 400)}`),
      ...tasks.map((t) => `- task: ${oneLine(t.text, 240)}`),
    ].slice(-8);
  }
  /**
   * At an agent's turn end: settle what the lead handed it. A follow-up is done when its task moves to review/done, or
   * (no task) when the agent reports something. An agent waiting on a teammate or a job just keeps going. One that
   * stops with nothing to show is asked once to report; that request is returned as continuation text.
   */
  private settleFollowups(a: Agent): string | null {
    const fs = this.db.prepare("SELECT * FROM followups WHERE team=? AND agent=? AND ready_at IS NULL AND engaged=1 ORDER BY id").all(a.team, a.name) as any[];
    if (!fs.length) return null;
    const canNudge = !this.holdReason(a.team);
    const ready = (f: any, result: string) => {
      this.db.prepare("UPDATE followups SET ready_at=?, result=? WHERE id=?").run(now(), result, f.id);
      this.activity(a.team, "followup", a.name, HUMAN, `reported back on what the lead asked: ${oneLine(f.ask, 100)}`);
    };
    let nudge: string | null = null;
    for (const f of fs) {
      const lines = this.digest(a, f);
      const waiting = this.waitingOn(a, f.msg_id);
      const task = f.task_id ? this.task(f.task_id) : undefined;
      if (task) {
        if (["review", "done", "cancelled"].includes(task.status)) {
          const pn = this.planNote(task.id);
          ready(f, [lines.join("\n") || `- task #${task.id} is ${task.status}`, pn].filter(Boolean).join("\n")); continue;
        }
        // something for the user (e.g. blocked on them) goes to the lead now; the task stays followed
        const toUser = this.db.prepare("SELECT * FROM messages WHERE team=? AND from_agent=? AND to_agent='human' AND id > ? ORDER BY id")
          .all(a.team, a.name, Math.max(f.msg_id, f.reported_upto)) as unknown as Message[];
        if (toUser.length) {
          this.db.prepare(`INSERT INTO followups (lead_id, team, agent, ask, msg_id, created, touched, engaged, ready_at, result, task_id)
            VALUES (?,?,?,?,?,?,?,1,?,?,?)`).run(f.lead_id, f.team, a.name, `(update, task #${task.id} still ${task.status}) ${f.ask}`, f.msg_id, f.created, now(), now(),
            toUser.map((m) => `- to the user: ${oneLine(m.body, 400)}`).join("\n"), task.id);
          this.db.prepare("UPDATE followups SET reported_upto=? WHERE id=?").run(toUser.at(-1)!.id, f.id);
          continue;
        }
        if (waiting.length || f.nudged || !canNudge) continue;
        this.db.prepare("UPDATE followups SET nudged=1 WHERE id=?").run(f.id);
        nudge = `[gang] Before you stop: the user (via their lead) handed you task #${task.id} “${task.title}”, which is still ${task.status.replace("_", " ")}. ` +
          `If it's finished, mark it done with task_update and a one-line result note. If you're blocked on the user, send the user one line ` +
          `saying what you need. If you're waiting on a teammate or a job, just end your turn.`;
        continue;
      }
      const reported = this.db.prepare(`SELECT 1 FROM messages WHERE team=? AND from_agent=? AND id > ?
        AND (to_agent IN ('human','*') OR kind IN ('finding','answer'))`).get(a.team, a.name, f.msg_id);
      if (reported) { ready(f, lines.join("\n")); continue; }
      if (waiting.length) continue;
      if (!f.nudged && canNudge) {
        this.db.prepare("UPDATE followups SET nudged=1 WHERE id=?").run(f.id);
        nudge = `[gang] Before you stop: the user (via their lead) asked you: “${oneLine(f.ask, 300)}”. Send the user (send to "human") ` +
          `a short answer or result, or say what you're waiting on. Then end your turn.`;
        continue;
      }
      ready(f, [...lines, `- (no report to the user${f.nudged ? " even after a reminder" : ""}; use the lead tool's inspect action on ${a.name} to see what it did)`].join("\n"));
    }
    this.deliverToLead();
    return nudge;
  }
  /** An agent told the user something outside a lead hand-off: queue it for the lead. */
  reportToLead(team: string, agent: string, kind: string, body: string, msgId: number) {
    const l = this.leadFor(team);
    if (!l) return;
    const t = now();
    this.db.prepare(`INSERT INTO followups (lead_id, team, agent, ask, msg_id, created, touched, engaged, ready_at, result)
      VALUES (?,?,?,'(report)',?,?,?,1,?,?)`).run(l.id, team, agent, msgId, t, t, t,
      `- to the user${kind !== "msg" ? ` (${kind})` : ""}: ${oneLine(body, 700)}`);
    if (this.leadBatch) return;
    this.leadBatch = setTimeout(() => { this.leadBatch = null; this.deliverToLead(); }, this.leadBatchMs);
    this.leadBatch.unref?.();
  }
  /** Is any agent mid-turn right now? (The lead stays on call while work is going on, to hear what comes of it.) */
  agentsBusy(teams?: string[]): string[] {
    return (this.db.prepare("SELECT team, name FROM agents WHERE status='working' AND last_seen > ?").all(now() - 30 * 60_000) as any[])
      .filter((r) => !teams || teams.includes(r.team)).map((r) => r.name);
  }
  /** Hand each parked lead whatever results are ready for it. */
  deliverToLead() {
    for (const l of this.activeLeads()) {
      const w = l.session_id ? this.leadWaiters.get(l.session_id) : undefined;
      if (w) { const text = this.followupText(l.id); if (text) { this.leadWaiters.delete(l.session_id!); w(text); } }
    }
  }

  // ---------- usage limits ----------
  /** The agent's app hit its plan's usage limit: its turn stopped and only the user can resume it. */
  markLimited(a: Agent, until: number | null, detail: string) {
    const known = until !== null;
    const u = until ?? now() + 5 * 3600_000; // plans reset within ~5 h; check back then if the app didn't say
    const cur = this.agent(a.team, a.name);
    if (cur?.limited_until && Math.abs(cur.limited_until - u) < 120_000) return;
    this.db.prepare("UPDATE agents SET limited_until=?, limit_note=?, limit_told=0 WHERE team=? AND name=?").run(u, detail || null, a.team, a.name);
    a.limited_until = u; a.limit_note = detail || null; a.limit_told = 0;
    if (a.session_id) { const w = this.waiters.get(a.session_id); if (w) { this.waiters.delete(a.session_id); w.resolve(null); } }
    this.setStatus(a, "asleep");
    const when = known ? `until ${fmtTime(u)}` : "(the app didn't say until when)";
    this.activity(a.team, "status", a.name, null, `ran out of usage ${when}; its turn stopped and it needs you to resume it`);
    // the lead stops waiting on it
    const open = this.db.prepare("SELECT * FROM followups WHERE team=? AND agent=? AND ready_at IS NULL").all(a.team, a.name) as any[];
    for (const f of open) {
      const lines = this.digest(a, f);
      this.db.prepare("UPDATE followups SET ready_at=?, result=? WHERE id=?").run(now(),
        [...lines, `- ${a.name} ran out of usage ${when} before finishing. Nothing more happens until the user resumes its chat.`].join("\n"), f.id);
    }
    if (open.length) this.deliverToLead();
    // one note per burst (agents on the same plan usually run out together); the full list comes when it resets
    const recent = this.db.prepare(`SELECT 1 FROM messages WHERE team=? AND from_agent=? AND to_agent=? AND kind='guardrail'
      AND body LIKE '%ran out of usage%' AND created > ?`).get(a.team, HUB, HUMAN, now() - 600_000);
    if (!recent) this.trip(a.team, `limit:${a.name}`, `${a.name} ran out of usage ${when}. Its turn stopped mid-work. ` +
      `Gang will tell you when it (and any others that run out) can be resumed.`, "gang: out of usage");
  }
  clearLimit(a: Agent) {
    this.db.prepare("UPDATE agents SET limited_until=NULL, limit_note=NULL, limit_told=0 WHERE team=? AND name=?").run(a.team, a.name);
    a.limited_until = null; a.limit_note = null; a.limit_told = 0;
  }
  /** Once a limit has reset, tell the user once which chats need a "continue". */
  limitTick() {
    const due = this.db.prepare("SELECT * FROM agents WHERE limited_until IS NOT NULL AND limited_until <= ? AND limit_told=0").all(now()) as unknown as Agent[];
    const byTeam = new Map<string, Agent[]>();
    for (const a of due) byTeam.set(a.team, [...(byTeam.get(a.team) ?? []), a]);
    for (const [team, list] of byTeam) {
      const names = list.map((a) => `${a.name} (${a.app ?? a.runtime}${a.title ? ` “${a.title}”` : ""})`);
      const body = `Usage has reset. ${list.length === 1 ? "This chat" : "These chats"} stopped mid-work when ${list.length === 1 ? "it" : "they"} ran out and ` +
        `need you to send anything (e.g. “continue”) to pick up again: ${names.join(", ")}.`;
      this.send(team, HUB, HUMAN, body, "guardrail", null, { wake: false });
      this.notify("gang: usage has reset", `Resume ${list.map((a) => a.name).join(", ")} (type “continue” in each).`);
      for (const a of list) this.db.prepare("UPDATE agents SET limit_told=1 WHERE team=? AND name=?").run(a.team, a.name);
    }
  }

  // ---------- how often the user steps in ----------
  recordPrompt(team: string, agent: string, text: string) {
    // Claude's own background-task notices arrive as prompts too; they aren't the user
    if (!text.trim() || text.includes("[gang]") || text.trimStart().startsWith("<task-notification>")) return;
    const kind = nudgeKind(text);
    this.db.prepare("INSERT INTO prompts (team, agent, ts, nudge, text) VALUES (?,?,?,?,?)").run(team, agent, now(), kind, text.slice(0, 300));
    if (kind && this.incidentsDir) saveIncident(this, this.incidentsDir, team, agent, kind, text);
  }
  /** Per day: what the user typed (and how much of it was nudging), and how wakes and lead hand-offs went. */
  stepInStats(days = 7) {
    const since = now() - days * 86_400_000;
    const day = (t: number) => new Date(t).toLocaleDateString("en-CA");
    const out = new Map<string, any>();
    const row = (t: number) => { const k = day(t); if (!out.has(k)) out.set(k, { day: k, prompts: 0, nudges: 0, nudge_kinds: {} as Record<string, number>,
      wakes_delivered: 0, wakes_missed: 0, handoffs: 0, handoffs_reminded: 0, handoffs_silent: 0 }); return out.get(k); };
    for (const p of this.db.prepare("SELECT ts, nudge FROM prompts WHERE ts > ?").all(since) as any[]) {
      const r = row(p.ts); r.prompts++;
      if (p.nudge) { r.nudges++; r.nudge_kinds[p.nudge] = (r.nudge_kinds[p.nudge] ?? 0) + 1; }
    }
    // delivered: it reached the agent, on call or when its turn ended, or the agent read it first. Missed: still not
    // delivered half an hour on (newer ones may yet be).
    for (const w of this.db.prepare("SELECT created, delivered_at FROM wakes WHERE created > ?").all(since) as any[]) {
      if (w.delivered_at) row(w.created).wakes_delivered++;
      else if (w.created < now() - 1800_000) row(w.created).wakes_missed++;
    }
    for (const f of this.db.prepare("SELECT created, nudged, result FROM followups WHERE created > ? AND ask NOT LIKE '(update%'").all(since) as any[]) {
      const r = row(f.created); r.handoffs++;
      if (f.nudged) r.handoffs_reminded++;
      if (String(f.result ?? "").includes("(no report to the user")) r.handoffs_silent++;
    }
    return [...out.values()].sort((a, b) => b.day.localeCompare(a.day));
  }
  /** Recent prompts that were nudges, to show what kind of stepping-in happened. */
  recentNudges(limit = 20) {
    return this.db.prepare("SELECT agent, ts, nudge, text FROM prompts WHERE nudge IS NOT NULL ORDER BY id DESC LIMIT ?").all(limit);
  }
  /** Results the lead hasn't seen yet, as continuation text (and marks them delivered). */
  followupText(leadId: string, mark = true): string | null {
    const fs = this.db.prepare("SELECT * FROM followups WHERE lead_id=? AND ready_at IS NOT NULL AND delivered_at IS NULL ORDER BY id").all(leadId) as any[];
    if (!fs.length) return null;
    if (mark) this.db.prepare(`UPDATE followups SET delivered_at=? WHERE id IN (${fs.map(() => "?").join(",")})`).run(now(), ...fs.map((f) => f.id));
    const still = this.openFollowups(leadId).map((f) => f.agent);
    const parts = fs.map((f) => {
      const t = f.task_id ? this.task(f.task_id) : undefined;
      if (f.ask === "(report)") return `${f.agent} (team ${this.team(f.team)?.name ?? f.team}) told the user:\n${f.result}`;
      const head = f.ask.startsWith("(update") ? `${f.agent} sent an update (not finished yet)`
        : t ? `${f.agent} reported back on task #${t.id} “${t.title}” (now ${t.status.replace("_", " ")})` : `${f.agent} reported back`;
      return `${head} (team ${this.team(f.team)?.name ?? f.team}) on what you asked: "${oneLine(f.ask, 160)}". It produced:\n${f.result}`;
    });
    const head = fs.every((f) => f.ask === "(report)") ? "News from your agents" : "Follow-up on work you delegated";
    return `[gang] ${head} (via the gang hub):\n${parts.join("\n\n")}\n` +
      (still.length ? `Still waiting on: ${[...new Set(still)].join(", ")}.\n` : "") +
      `Decide the next step toward what the user wants from this chat. Do routine coordination yourself (a next instruction, ` +
      `a task, answering a teammate's question the user already settled), then tell the user in a few lines what came back and ` +
      `what you did. Ask the user first for anything big, destructive or out of scope. If nothing needs doing, just summarize.`;
  }
  /**
   * The user typed into a Codex chat whose turn is parked on call. Codex "steers" that text into the open turn, where
   * it sits unseen until the model's next step, so the chat just shows "Thinking". Continue the turn so it's read.
   */
  userSteered(sid: string): boolean {
    const text = "[gang] The user just sent you a message while you were waiting for teammates. Gang has nothing for you; " +
      "read the user's message and respond to it.";
    const w = this.waiters.get(sid);
    if (w) {
      this.waiters.delete(sid);
      this.readySince.delete(sid);
      const a = this.agentBySession(sid);
      if (a) { this.setStatus(a, "working"); this.db.prepare("UPDATE agents SET auto_turns=0 WHERE team=? AND name=?").run(a.team, a.name); }
      w.resolve(text);
      return true;
    }
    const lw = this.leadWaiters.get(sid);
    if (lw) { this.leadWaiters.delete(sid); lw(text); return true; }
    return false;
  }
  /** Session ids of Codex turns parked in the hub right now (agents on call, or the lead waiting). */
  parkedCodexSessions(): string[] {
    const out: string[] = [];
    for (const sid of this.waiters.keys()) if (this.agentBySession(sid)?.runtime === "codex") out.push(sid);
    for (const sid of this.leadWaiters.keys()) if (this.leadBySession(sid)?.runtime === "codex") out.push(sid);
    return out;
  }

  leadStopWait(sid: string, timeoutMs: number, onCancel: (cb: () => void) => void): Promise<string | null> {
    const l = this.leadBySession(sid);
    if (!l || l.status !== "approved") return Promise.resolve(null);
    const ready = this.followupText(l.id);
    if (ready) return Promise.resolve(ready);
    // stays on call only if the user turned that on, or while it waits on work it handed out
    if (!l.wake_on_needs && !this.openFollowups(l.id).length && !this.agentsBusy(this.leadTeams(l)).length) return Promise.resolve(null);
    const prev = this.leadWaiters.get(sid);
    if (prev) { this.leadWaiters.delete(sid); prev(null); }
    return new Promise((resolve) => {
      let done = false;
      const finish = (t: string | null) => { if (!done) { done = true; clearTimeout(timer); resolve(t); } };
      // waits as long as the hook allows (days); results arriving meanwhile continue it (see deliverToLead)
      const timer = setTimeout(() => {
        if (this.leadWaiters.get(sid) === finish) this.leadWaiters.delete(sid);
        finish(null);
      }, timeoutMs);
      onCancel(() => { if (this.leadWaiters.get(sid) === finish) this.leadWaiters.delete(sid); finish(null); });
      this.leadWaiters.set(sid, finish);
    });
  }

  // ---------- approvals ----------
  setApproval(a: Agent, detail: string, tool: string | null) {
    const at = now();
    this.db.prepare("UPDATE agents SET approval=? WHERE team=? AND name=?").run(JSON.stringify({ tool, detail, at }), a.team, a.name);
    a.approval = JSON.stringify({ tool, detail, at });
    this.setStatus(a, "waiting_permission");
    this.activity(a.team, "approval", a.name, null, `is waiting for your approval: ${detail}`);
    const nudge = this.settings(a.team).approval_nudge_s;
    if (nudge > 0) setTimeout(() => {
      const cur = this.agent(a.team, a.name);
      if (!cur?.approval || JSON.parse(cur.approval).at !== at) return;
      const app = cur.app ?? cur.runtime;
      this.db.prepare(`INSERT INTO messages (team, from_agent, to_agent, kind, body, created) VALUES (?,?,?,?,?,?)`)
        .run(a.team, a.name, HUMAN, "approval", `Waiting ${nudge}s+ for your approval in ${app}${cur.title ? ` (“${cur.title}”)` : ""}: ${detail}`, now());
      this.notify(`gang: ${a.name} needs your approval`, `${detail.slice(0, 120)} — open it in ${app}`);
      this.pokeLead(a.team, `${a.name} (team ${a.team}) has waited ${nudge}s for the user's approval: ${detail}`);
    }, nudge * 1000).unref?.();
  }
  clearApproval(a: Agent) {
    if (!a.approval) return;
    this.db.prepare("UPDATE agents SET approval=NULL WHERE team=? AND name=?").run(a.team, a.name);
    a.approval = null;
  }

  // ---------- status ----------
  postStatus(a: Agent, text: string) {
    this.db.prepare("UPDATE agents SET status_text=?, last_seen=? WHERE team=? AND name=?").run(text, now(), a.team, a.name);
    this.activity(a.team, "status", a.name, null, text);
  }
}

// ---------- helpers ----------
export function inWindow(start: string, end: string, d: Date): boolean {
  const m = (t: string) => { const [h, mi] = t.split(":").map(Number); return h * 60 + mi; };
  const cur = d.getHours() * 60 + d.getMinutes(), s = m(start), e = m(end);
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e;
}
/** One-line, human-readable description of a tool call awaiting approval. */
export function describeTool(tool: string | undefined, input: any): string {
  if (!tool) return "a tool call";
  const i = input ?? {};
  const raw = typeof i === "string" ? i : JSON.stringify(i);
  const patched = [...raw.matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+?)(?=\\n|\n|"|$)/g)].map((m) => m[1].trim());
  if (patched.length) return `apply a patch to ${patched.slice(0, 4).join(", ")}${patched.length > 4 ? "…" : ""}`;
  if (tool === "Bash" || (typeof i.command === "string") || typeof i.cmd === "string")
    return `run \`${oneLine(String(i.command ?? i.cmd ?? ""), 160)}\``;
  if (i.file_path) return `${tool === "Write" ? "write" : "edit"} ${String(i.file_path).replace(process.env.HOME ?? "~", "~")}`;
  if (tool.startsWith("mcp__")) return `use ${tool.replace(/^mcp__/, "").replace("__", ": ")} ${oneLine(JSON.stringify(i), 100)}`;
  if (i.url) return `${tool} ${i.url}`;
  return `${tool} ${oneLine(JSON.stringify(i), 120)}`;
}
const expandHome = (f: string) => f.trim().replace(/^~(?=\/|$)/, homedir()).replace(/\/+$/, "");
export function oneLine(s: string, n: number) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
const short = (p: string) => p.replace(process.env.HOME ?? "~", "~");

function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
/** A claim pattern matches a path exactly, as a directory prefix, or as a glob. */
export function globMatch(pattern: string, path: string): boolean {
  if (/[*?]/.test(pattern)) return globToRegex(pattern).test(path);
  const dir = pattern.replace(/\/+$/, "");
  return path === dir || path.startsWith(dir + "/");
}
function patternsOverlap(a: string, b: string) {
  const lit = (p: string) => p.split(/[*?]/)[0].replace(/\/+$/, "");
  return globMatch(a, b) || globMatch(b, a) || lit(a).startsWith(lit(b)) || lit(b).startsWith(lit(a));
}
/** File paths an edit-type tool call would touch (Claude Edit/Write/MultiEdit/NotebookEdit, Codex apply_patch). */
export function editPaths(tool: string, input: any, cwd: string): string[] {
  const out = new Set<string>();
  const add = (p: string) => out.add(isAbsolute(p) ? p : resolve(cwd, p));
  if (input?.file_path) add(input.file_path);
  if (input?.notebook_path) add(input.notebook_path);
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  for (const m of text.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\n"\\]+)/g)) add(m[1].trim());
  for (const m of text.matchAll(/\*\*\* Move to: ([^\n"\\]+)/g)) add(m[1].trim());
  return [...out];
}

export function macNotify(title: string, body: string) {
  if (process.platform !== "darwin" || process.env.GANG_NO_NOTIFY) return;
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  execFile("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`], () => {});
}

/** Session ids a Claude transcript says it was resumed or forked from (its "derived-from" records; each reopen adds one). */
export function derivedFrom(path: string): string[] {
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return []; }
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"derived-from"')) continue;
    try {
      const j = JSON.parse(line);
      for (const x of j.sessions ?? []) if (x?.type === "claude_code_session" && typeof x.id === "string" && !ids.includes(x.id)) ids.push(x.id);
    } catch { /* not a record */ }
  }
  return ids;
}

/** The last gang register call in a Claude transcript that succeeded: which agent this conversation is. */
export function registeredAs(path: string): { team: string; name: string } | null {
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  const uses = new Map<string, string>();
  let found: { team: string; name: string } | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes("register") && !line.includes("team_id")) continue;
    let j: any; try { j = JSON.parse(line); } catch { continue; }
    const content = j?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const x of content) {
      if (x?.type === "tool_use" && /gang.*__register$/.test(String(x.name)) && x.input?.name) uses.set(x.id, String(x.input.name));
      if (x?.type === "tool_result" && uses.has(x.tool_use_id)) {
        const team = JSON.stringify(x.content ?? "").match(/\\"team_id\\":\s*\\"([^"\\]+)/)?.[1];
        if (team) found = { team, name: uses.get(x.tool_use_id)! };
      }
    }
  }
  return found;
}
