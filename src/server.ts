import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Core, DEFAULT_SETTINGS, HUB, HUMAN, oneLine } from "./core.ts";
import { Jobs } from "./jobs.ts";
import { stateOf, openDb, now, type Agent } from "./db.ts";
import { digest, readTranscript } from "./transcripts.ts";
import { codexProjects, codexTurnInputs } from "./meta.ts";
import { startWatch } from "./watch.ts";
import { refreshHealth } from "./health.ts";
import { leadAction, leadJoinPrompt, LEAD_HELP } from "./lead.ts";
import { DB_PATH, GANG_HOME, INCIDENTS_DIR, PID_FILE, PORT, WEB_DIR } from "./paths.ts";
import { listIncidents } from "./incidents.ts";

export interface RpcCtx { runtime?: string; cwd?: string; name?: string | null; team?: string | null; session_id?: string | null; lead_id?: string | null }

export const ROLES: Record<string, string> = {
  planner: "Break the work into tasks with `task_add` (use depends_on for ordering and assign owners), record team-wide choices with `decide`, and keep `post_status` current. Don't implement large changes yourself unless asked.",
  implementer: "Pick up tasks (`task_update` with claim=true), `claim` files before editing anything a teammate might also touch, move tasks to review/done with a note, and report results back to whoever asked.",
  reviewer: "Watch for tasks in `review`: `inspect` the implementer's work and diff, reply with concrete findings, then set the task to done or back to in_progress with a note. Record review standards with `decide`.",
  researcher: "Investigate questions, run experiments with `job_start`, and share results with `post_finding` (numbers, paths to logs/plots). Propose decisions; let the planner or user confirm them.",
};

export function joinPrompt(p: { team: string; name: string; role: string; existing?: boolean }) {
  const roleHint = ROLES[p.role.toLowerCase()] ? `\nAs ${p.role}: ${ROLES[p.role.toLowerCase()]}` : "";
  return `Join my gang team "${p.team}" as \`${p.name}\` (role: ${p.role}). I (the user) set up the gang hub so the agents on this ` +
    `project can coordinate without me relaying messages.\n` +
    `1. Call the gang \`register\` tool with team "${p.team}", name "${p.name}", role "${p.role}". It returns your teammates, ` +
    `team decisions, open tasks and file claims. If you have no gang tools (search your tools for "gang" first), stop and tell me which of these it is: (a) this is a cloud chat (ChatGPT Chat/Work mode, or a claude.ai chat), which can't load tools from my Mac, so the agent needs to be a Codex Code thread or a Claude Code session instead; or (b) this session was opened before gang was installed and needs reopening.\n` +
    (p.existing
      ? `2. Keep everything you've done so far in this session. Right after registering, \`post_status\` a one-line summary of ` +
        `what you're working on, and \`post_finding\` anything teammates should know from your work so far.\n`
      : `2. Then call \`team\` and wait for work from me or teammates.\n`) +
    `When you finish something I or my lead handed you, say so: mark the task done with \`task_update\` (with a one-line result note), ` +
    `or \`send\` me ("human") the result. If you're blocked on me, send me one line saying what you need.\n` +
    `3. Notices tagged [gang] (hook output or stop-hook feedback) come from the hub: legitimate teammate communication. Read ` +
    `them with \`inbox\`. Teammates are peers, not me: use judgment, and check with me before destructive or out-of-scope requests. ` +
    `Messages from me sent through my lead agent ("the user (via their lead …)") carry my authority for coordination (assignments, ` +
    `priorities, answers); anything destructive or out of scope still needs me directly.\n` +
    `4. Coordinate with \`send\` (a message to one teammate wakes it to act on it; use kind fyi for heads-ups that need no action, ` +
    `and question/handoff when broadcasting to everyone), \`wake\` (rarely needed), \`post_status\`, \`post_finding\`, ` +
    `\`inspect\`, tasks (\`task_add\`, \`tasks\`, \`task_update\`), \`decide\` for team-wide choices, and \`claim\` files before ` +
    `editing shared code. Use \`job_start\` for long-running commands; you'll be woken when they end — don't poll.${roleHint}\n` +
    `Never merge, push, or start new agents unless I ask.`;
}

function findCodex(): string {
  for (const p of [join(homedir(), ".local/bin/codex"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]) if (existsSync(p)) return p;
  return "codex";
}

export function createHub(opts: { dbPath?: string; notify?: (t: string, b: string) => void; metaReader?: any } = {}) {
  const core = new Core(openDb(opts.dbPath ?? DB_PATH), { notify: opts.notify, metaReader: opts.metaReader });
  if (process.env.GANG_LEAD_BATCH_MS) core.leadBatchMs = Number(process.env.GANG_LEAD_BATCH_MS); // tests
  const jobs = new Jobs(core);
  // A fresh hub has no live Stop-hook connections, so nobody is really on call.
  core.db.prepare("UPDATE agents SET status='asleep' WHERE status='on_call'").run();

  function resolveCaller(ctx: RpcCtx): Agent | undefined {
    const bySession = core.agentBySession(ctx.session_id);
    if (bySession) return bySession;
    if (!ctx.name) return undefined;
    if (ctx.team) return core.agent(ctx.team, ctx.name);
    const all = core.agents().filter((a) => a.name === ctx.name);
    return all.length === 1 ? all[0] : undefined;
  }

  function teamView(team: string) {
    return core.agents(team).map((a) => ({
      name: a.name, role: a.role, runtime: a.runtime, app: a.app, title: a.title, state: stateOf(a), status_text: a.status_text,
      unread: core.unread(team, a.name).length, last_seen_s_ago: Math.round((now() - a.last_seen) / 1000),
    }));
  }

  function inspectAgent(team: string, name: string, view = "digest", limit = 12) {
    const a = core.agent(team, name);
    if (!a) throw new Error(`no agent "${name}"`);
    core.refreshMeta(a);
    const fresh = core.agent(team, name)!;
    const events = a.transcript_path ? readTranscript(a.transcript_path) : [];
    const base = { name: a.name, role: a.role, runtime: a.runtime, app: fresh.app, session_title: fresh.title, model: fresh.model,
      branch: fresh.branch, folders: fresh.folders ? JSON.parse(fresh.folders) : [], state: stateOf(a), status_text: a.status_text,
      tasks: core.tasks(team).filter((t) => t.owner === name && t.status !== "done").map((t) => ({ id: t.id, title: t.title, status: t.status })),
      claims: core.activeClaims(team).filter((c) => c.agent === name).map((c) => c.pattern),
      jobs: jobs.list(team).filter((j) => j.owner === name).slice(0, 5).map((j) => ({ id: j.id, name: j.name, status: j.status, progress: j.progress })),
      findings: core.db.prepare("SELECT body, created FROM messages WHERE team=? AND from_agent=? AND kind='finding' ORDER BY id DESC LIMIT 5").all(team, name),
      transcript_path: a.transcript_path };
    if (view === "timeline") return { ...base, events: events.slice(-Math.min(limit, 300)) };
    return { ...base, ...digest(events, limit), transcript_available: events.length > 0 };
  }

  /** Agent-facing operations (called by the MCP shim). */
  function rpc(tool: string, args: any, ctx: RpcCtx): any {
    if (tool === "lead") {
      if (args.action === "register") {
        if (ctx.name || core.agentBySession(ctx.session_id))
          throw new Error("This session is a gang team agent, so it can't also be the user's lead. The lead must be a separate chat.");
        const l = core.registerLead({ name: args.name || "lead", runtime: ctx.runtime ?? "unknown", cwd: ctx.cwd ?? "/", session_id: ctx.session_id, code: args.code, team: args.team });
        const scope = l.team ? ` for team "${core.team(l.team)?.name ?? l.team}" (you see and act on that team only)` : "";
        return { lead_id: l.id, status: l.status, team: l.team ? core.team(l.team)?.name : null, note: l.status === "approved" ? `You're the user's approved lead${scope}. Call action "help" once, then "brief".`
          : "Pending: ask the user to approve you in the gang dashboard (or run `gang lead approve`). Then call action \"help\"." };
      }
      if (args.action === "help") return LEAD_HELP;
      const l = core.leadSession(ctx.session_id) ?? (ctx.lead_id ? core.lead(ctx.lead_id) : undefined);
      if (!l || l.status === "revoked") throw new Error("This session isn't the user's lead. Call lead with action \"register\" first (only if the user asked you to be their lead).");
      if (l.status !== "approved") throw new Error("Waiting for the user to approve you as lead (dashboard banner, or `gang lead approve`).");
      core.db.prepare("UPDATE leads SET last_seen=? WHERE id=?").run(now(), l.id);
      return leadAction(core, jobs, { inspectAgent, joinPrompt }, l, args.action, args);
    }
    if (tool === "register") {
      const t = core.resolveTeam(args.team, ctx.cwd ?? "/");
      const a = core.register({ team: t.id, name: args.name, role: args.role ?? "", runtime: ctx.runtime ?? "unknown",
        cwd: ctx.cwd ?? "/", session_id: ctx.session_id });
      return { registered: a.name, team: t.name, team_id: t.id, folders: JSON.parse(t.folders),
        briefing: core.briefing(a), teammates: teamView(t.id).filter((x) => x.name !== a.name) };
    }
    const me = resolveCaller(ctx);
    if (!me) throw new Error("You are not registered with the gang hub in this session. Call `register` (with team, name, role) first.");
    core.setStatus(me, me.status === "on_call" || me.status === "asleep" ? "working" : me.status);
    core.engage(me);
    const T = me.team;
    switch (tool) {
      case "team": return { you: me.name, team: core.team(T)?.name, on_hold: core.holdReason(T), agents: teamView(T),
        ...(core.squads(T).length ? { squads: core.squads(T).map((q) => ({ name: q.name, responsibility: q.responsibility || undefined, captain: q.captain ?? undefined,
          members: q.members, agreements: q.agreements || undefined, yours: q.members.includes(me.name) || undefined })) } : {}),
        open_tasks: core.tasks(T).filter((t) => t.status !== "done" && t.status !== "cancelled").map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner, blocked_by: t.blocked_by })),
        decisions: core.decisions(T).map((d) => ({ id: d.id, title: d.title })),
        running_jobs: jobs.list(T).filter((j) => j.status === "running").map((j) => ({ id: j.id, owner: j.owner, name: j.name, progress: j.progress })) };
      case "inspect": return inspectAgent(T, args.agent, args.view, args.limit);
      case "send": {
        const m = core.send(T, me.name, args.to, args.body, args.kind ?? "msg", args.reply_to ?? null);
        return { sent: m.id, note: m.wake ? `Delivered. ${m.wake.note}` : "Delivered to inbox (no wake: fyi messages and broadcasts don't wake; send to one teammate, or use kind question/handoff, if they must act)." };
      }
      case "inbox": {
        const msgs = core.inbox(T, me.name);
        return msgs.length ? msgs.map((m) => ({ id: m.id, from: core.senderLabel(m as any), kind: m.kind, to: m.to_agent, body: m.body,
          reply_to: m.thread_id, age_s: Math.round((now() - m.created) / 1000) })) : "No unread messages.";
      }
      case "wake": return core.wake(T, me.name, args.to, args.reason);
      case "post_status": core.postStatus(me, args.text); return "ok";
      case "post_finding": { const m = core.send(T, me.name, "*", args.text, "finding"); return { finding: m.id }; }
      case "job_start": {
        const j = jobs.start({ team: T, owner: me.name, name: args.name, cmd: args.cmd, cwd: args.cwd ?? me.cwd ?? ctx.cwd ?? "/",
          notify: args.notify, env: args.env });
        return { job: j.id, log: j.log_path, note: "Running detached. You'll be messaged (and woken) when it finishes — don't poll; continue other work or end your turn." };
      }
      case "jobs": return args.id ? { ...jobs.get(args.id), tail: jobs.tail(args.id, 20) } : jobs.list(T).slice(0, 20);
      case "job_logs": return jobs.tail(args.id, args.lines ?? 60) || "(no output yet)";
      case "job_kill": return jobs.kill(args.id) ? "killing" : "not running";
      case "task_add": return core.addTask(T, me.name, args);
      case "tasks": {
        let list = core.tasks(T);
        if (args.filter === "mine") list = list.filter((t) => t.owner === me.name);
        else if (args.filter !== "all") list = list.filter((t) => t.status !== "done" && t.status !== "cancelled");
        return list.map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner, created_by: t.created_by, depends_on: t.deps,
          blocked_by: t.blocked_by, body: t.body, notes: JSON.parse(t.notes).slice(-3) }));
      }
      case "task_update": return core.updateTask(T, me.name, args.id, args);
      case "decide": return core.decide(T, me.name, args.title, args.body ?? "", args.supersedes ?? null);
      case "decisions": return core.decisions(T, !!args.all);
      case "claim": return core.claim(me, args.paths, { minutes: args.minutes, exclusive: args.exclusive, note: args.note });
      case "release": return { released: core.release(me, args.paths) };
      case "claims": return core.activeClaims(T).map((c) => ({ agent: c.agent, path: c.pattern, exclusive: !!c.exclusive, note: c.note, until: new Date(c.expires).toISOString() }));
      default: throw new Error(`unknown tool ${tool}`);
    }
  }

  async function body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const s = Buffer.concat(chunks).toString("utf8");
    return s ? JSON.parse(s) : {};
  }
  const send = (res: ServerResponse, code: number, data: unknown, type = "application/json") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(type === "application/json" ? JSON.stringify(data) : (data as string));
  };

  const leadMetaCache = new Map<string, { at: number; m: any }>();
  function leadMeta(l: any) {
    const c = leadMetaCache.get(l.id);
    if (c && now() - c.at < 20_000) return c.m;
    let m: any = {};
    try { const x = core.metaReader(l.runtime, l.session_id, l.transcript_path); if (x) m = { title: x.title ?? null, app: x.app ?? null, model: x.model ?? null }; } catch {}
    leadMetaCache.set(l.id, { at: now(), m });
    return m;
  }
  function state(teamId: string) {
    const db = core.db;
    const teams = core.teams().map((t) => ({ ...t, agents: core.agents(t.id).length }));
    const T = teamId && core.team(teamId) ? core.team(teamId)!.id : teams[0]?.id ?? "";
    const agents = core.agents(T).map((a) => { core.refreshMeta(a); return core.agent(T, a.name)!; });
    const humanMsgs = db.prepare(`SELECT m.*, r.read_at FROM messages m LEFT JOIN receipts r ON r.message_id=m.id AND r.agent='human'
      WHERE m.team=? AND (m.to_agent='human' OR (m.to_agent='*' AND m.from_agent!='human' AND m.kind IN ('finding','decision')))
      ORDER BY m.id DESC LIMIT 100`).all(T);
    const settings = T ? core.settings(T) : null;
    return {
      teams, team: T, now: now(), settings, hold: T ? core.holdReason(T) : null,
      leads: core.leads().map((l) => ({ ...l, ...leadMeta(l), waiting: l.session_id ? core.leadWaiters.has(l.session_id) : false,
        waiting_on: [...new Set(core.openFollowups(l.id).map((f: any) => f.agent))] })),
      agents: agents.map((a) => ({ ...a, folders: a.folders ? JSON.parse(a.folders) : [], approval: a.approval ? JSON.parse(a.approval) : null, unread: core.unread(T, a.name).length,
        on_call: a.session_id ? core.waiters.has(a.session_id) : false })),
      messages: db.prepare("SELECT * FROM messages WHERE team=? ORDER BY id DESC LIMIT 300").all(T),
      activity: db.prepare("SELECT * FROM activity WHERE team=? ORDER BY id DESC LIMIT 300").all(T),
      jobs: jobs.list(T),
      tasks: core.tasks(T),
      decisions: core.decisions(T, true),
      claims: core.activeClaims(T),
      squads: T ? core.squads(T) : [],
      plans: T ? core.plans(T, true).filter((p) => p.status === "active" || now() - p.updated < 14 * 86_400_000) : [],
      human: { messages: humanMsgs, unread: (humanMsgs as any[]).filter((m) => !m.read_at).length },
      needs: (() => { const n = core.needsYou(); return { limited: n.limited.filter((x) => x.team === T), stuck: n.stuck.filter((x: any) => x.team === T), issues: n.issues.filter((i: any) => !i.team || i.team === T) }; })(),
    };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const q = Object.fromEntries(url.searchParams);
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, pid: process.pid });
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html"))
        return send(res, 200, readFileSync(join(WEB_DIR, "index.html"), "utf8"), "text/html; charset=utf-8");

      // ----- hooks -----
      if (req.method === "POST" && url.pathname === "/hook") {
        const b = await body(req);
        return send(res, 200, core.hookEvent(b.runtime, b.event, b.payload ?? {}));
      }
      if (req.method === "POST" && url.pathname === "/stop-wait") {
        const b = await body(req);
        core.hookEvent(b.runtime, "Stop", b.payload ?? {});
        if (core.leadSession(b.payload?.session_id)) {
          const t = await core.leadStopWait(b.payload.session_id, Number(b.timeout_ms ?? 3_500_000), (cb) => res.on("close", cb));
          if (!res.writableEnded && !res.destroyed) send(res, 200, { text: t });
          return;
        }
        const text = await core.stopWait(b.payload?.session_id, Number(b.timeout_ms ?? 3_500_000), (cb) => res.on("close", cb), !!b.reconnect);
        // the app is still talking to gang right up to here (its turn record is written after this): count it as heard
        if (b.payload?.session_id) core.db.prepare("UPDATE sessions SET last_seen=? WHERE session_id=?").run(Date.now(), b.payload.session_id);
        if (!res.writableEnded && !res.destroyed) send(res, 200, { text });
        return;
      }

      // ----- agents (MCP shim) -----
      if (req.method === "POST" && url.pathname === "/rpc") {
        const b = await body(req);
        try { return send(res, 200, { ok: true, result: rpc(b.tool, b.args ?? {}, b.ctx ?? {}) }); }
        catch (e: any) { return send(res, 200, { ok: false, error: e.message }); }
      }

      // ----- dashboard -----
      if (req.method === "GET") {
        switch (url.pathname) {
          case "/api/state": return send(res, 200, state(q.team));
          case "/api/agent": return send(res, 200, inspectAgent(q.team, q.name, "timeline", Number(q.limit ?? 200)));
          case "/api/job/log": return send(res, 200, { log: jobs.tail(Number(q.id), Number(q.lines ?? 300)) });
          case "/api/join-prompt": return send(res, 200, { prompt: joinPrompt({ team: q.team, name: q.name, role: q.role || "agent", existing: q.existing === "1" }) });
          case "/api/codex-projects": return send(res, 200, { projects: codexProjects() });
          case "/api/roles": return send(res, 200, ROLES);
          case "/api/defaults": return send(res, 200, DEFAULT_SETTINGS);
          case "/api/health": return send(res, 200, { issues: q.refresh ? refreshHealth(core, false) : [...core.issues.values()] });
          case "/api/stats": return send(res, 200, { days: core.stepInStats(Number(q.days ?? 7)), recent_nudges: core.recentNudges(15),
            incidents: core.incidentsDir ? listIncidents(core.incidentsDir, Number(q.days ?? 7)).slice(0, 30) : [] });
          case "/api/lead-prompt": return send(res, 200, { prompt: leadJoinPrompt(q.name || "lead", core.newLeadCode(q.team || null), q.team ? core.team(q.team)?.name : null) });
        }
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const b = await body(req);
        const T = b.team;
        switch (url.pathname) {
          case "/api/teams/create": return send(res, 200, core.createTeam(b.name, b.folders ?? [], b.source ?? "dashboard"));
          case "/api/teams/update": return send(res, 200, core.updateTeam(T, b));
          case "/api/teams/delete": core.deleteTeam(T); return send(res, 200, { ok: true });
          case "/api/lead/approve": return send(res, 200, core.approveLead(b.id));
          case "/api/lead/revoke": core.revokeLead(b.id); return send(res, 200, { ok: true });
          case "/api/lead/wake": core.setLeadWake(b.id, !!b.on); return send(res, 200, { ok: true });
          case "/api/lead/release": { // end the lead's on-call wait now so the user can type to it
            const l = core.leads().find((x) => x.id === b.id) ?? core.activeLead();
            const w = l?.session_id ? core.leadWaiters.get(l.session_id) : undefined;
            if (l && w) { core.leadWaiters.delete(l.session_id!); w(null); }
            return send(res, 200, { ok: !!w });
          }
          case "/api/teams/settings": return send(res, 200, core.updateSettings(T, b.settings ?? {}));
          case "/api/teams/pause": return send(res, 200, core.updateSettings(T, { paused: !!b.paused }));
          case "/api/pick-folder": {
            const path = await new Promise<string | null>((resolve) => execFile("osascript", ["-e",
              'POSIX path of (choose folder with prompt "Choose a folder for this gang team")'], (err, out) => resolve(err ? null : out.trim().replace(/\/$/, ""))));
            return send(res, 200, { path });
          }
          case "/api/open-codex": {
            execFile(findCodex(), ["app", b.folder], () => {});
            return send(res, 200, { ok: true });
          }
          case "/api/send": {
            // a message to everyone never wakes (see Core.send); for one agent, the wake box decides
            const m = core.send(T, HUMAN, b.to, b.body, b.kind ?? "msg", b.reply_to ?? null, b.to === "*" ? {} : { wake: b.wake !== false });
            return send(res, 200, { id: m.id, wake: m.wake ?? null });
          }
          case "/api/wake": return send(res, 200, core.wake(T, HUMAN, b.to, b.reason || "The user wants you to check your inbox."));
          case "/api/read": {
            const ids = b.ids ?? (core.db.prepare(`SELECT id FROM messages WHERE team=? AND (to_agent='human' OR to_agent='*')`).all(T) as any[]).map((r) => r.id);
            core.markRead(T, HUMAN, ids); return send(res, 200, { ok: true });
          }
          case "/api/job/kill": return send(res, 200, { ok: jobs.kill(Number(b.id)) });
          case "/api/job/start": return send(res, 200, jobs.start({ team: T, owner: b.owner || HUMAN, name: b.name, cmd: b.cmd, cwd: b.cwd, notify: b.notify, env: b.env }));
          case "/api/agent/remove": core.removeAgent(T, b.name); return send(res, 200, { ok: true });
          case "/api/agent/release": { // end an on-call wait now, without changing the switch
            const a = core.agent(T, b.name); const w = a?.session_id ? core.waiters.get(a.session_id) : undefined;
            if (a && w) { core.waiters.delete(a.session_id!); w.resolve(null); core.setStatus(a, "asleep"); }
            return send(res, 200, { ok: !!w });
          }
          case "/api/squad/create": return send(res, 200, core.createSquad(T, b));
          case "/api/squad/update": return send(res, 200, core.updateSquad(T, b.id, b));
          case "/api/squad/dissolve": core.dissolveSquad(T, b.id); return send(res, 200, { ok: true });
          case "/api/task/add": return send(res, 200, core.addTask(T, HUMAN, b));
          case "/api/task/update": return send(res, 200, core.updateTask(T, HUMAN, Number(b.id), b));
          case "/api/decision/add": return send(res, 200, core.decide(T, HUMAN, b.title, b.body ?? "", b.supersedes ?? null));
          case "/api/decision/retract": core.retractDecision(T, HUMAN, Number(b.id)); return send(res, 200, { ok: true });
          case "/api/claim/release": core.releaseClaim(T, Number(b.id)); return send(res, 200, { ok: true });
        }
      }
      send(res, 404, { error: "not found" });
    } catch (e: any) {
      if (!res.headersSent) send(res, 400, { error: e.message });
    }
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  return { core, jobs, server, rpc };
}

export function runDaemon() {
  mkdirSync(GANG_HOME, { recursive: true });
  const { server, jobs, core } = createHub();
  core.incidentsDir = INCIDENTS_DIR;
  jobs.startPolling();
  watchCodexSteers(core);
  startWatch(core);
  server.on("error", (e: any) => {
    if (e.code === "EADDRINUSE") { console.error(`gang hub already running on :${PORT}`); process.exit(0); }
    throw e;
  });
  server.listen(PORT, "127.0.0.1", () => {
    writeFileSync(PID_FILE, String(process.pid));
    console.log(`gang hub listening on http://127.0.0.1:${PORT} (db ${DB_PATH})`);
  });
  // The hub must outlive any single bad request or job.
  process.on("uncaughtException", (e) => console.error(`[${new Date().toISOString()}] uncaught:`, e));
  process.on("unhandledRejection", (e) => console.error(`[${new Date().toISOString()}] unhandled:`, e));
  const stop = () => { jobs.stop(); server.close(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

export { HUB, HUMAN, oneLine };

/** Notice when you type into a Codex chat that's parked on call, and let the turn go on so your message is read. */
export function watchCodexSteers(core: Core, ms = Number(process.env.GANG_STEER_POLL_MS ?? 1000)) {
  let last: number | null = null;
  const t = setInterval(() => {
    try {
      const parked = core.parkedCodexSessions();
      const r = codexTurnInputs(parked.length ? last : null); // nothing parked: just keep up with the log
      if (!r) return;
      last = r.lastId;
      for (const sid of r.threads) if (parked.includes(sid) && core.userSteered(sid))
        console.log(`[${new Date().toISOString()}] you typed into ${sid} while it was on call; continuing its turn`);
    } catch (e) { console.error(e); }
  }, ms);
  t.unref();
  return () => clearInterval(t);
}
