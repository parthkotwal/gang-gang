import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.GANG_HOME = mkdtempSync(join(tmpdir(), "gang-test-"));
const { Core, globMatch, editPaths, inWindow, describeTool } = await import("../src/core.ts");
const { Jobs } = await import("../src/jobs.ts");
const { openDb, stateOf } = await import("../src/db.ts");
const acts = (core: any, T: string) => core.db.prepare("SELECT text FROM activity WHERE team=?").all(T) as any[];
const pathsMod = await import("../src/paths.ts");
assert.ok(pathsMod.JOBS_DIR.startsWith(process.env.GANG_HOME!), "tests must not touch the real ~/.gang");

const noMeta = () => null;
function setup() {
  const notes: string[] = [];
  const core = new Core(openDb(join(process.env.GANG_HOME!, `t${Math.random()}.db`)), { notify: (t, b) => notes.push(`${t}|${b}`), metaReader: noMeta });
  const team = core.createTeam("Bench", ["/repo", "/data/bench"]);
  const T = team.id;
  core.register({ team: T, name: "planner", role: "planner", runtime: "claude", cwd: "/repo", session_id: "s-plan" });
  core.register({ team: T, name: "impl", role: "implementer", runtime: "codex", cwd: "/repo", session_id: "s-impl" });
  return { core, T, notes };
}
const never = () => {};

test("teams: multi-folder, lookup by name, resolve by folder", () => {
  const { core, T } = setup();
  assert.equal(core.team("bench")!.id, T);
  assert.deepEqual(core.teamsForPath("/data/bench/runs/1").map((t) => t.id), [T]);
  assert.equal(core.resolveTeam(null, "/data/bench/x").id, T);
  assert.equal(core.resolveTeam("Bench", "/elsewhere").id, T);
  assert.throws(() => core.createTeam("bench", []), /already exists/);
  core.createTeam("Other", ["/repo"]);
  assert.throws(() => core.resolveTeam(null, "/repo/src"), /several teams/);
  const auto = core.resolveTeam(null, process.cwd());
  assert.equal(auto.source, "auto");
});

test("messages: notice once, inbox marks read, broadcast excludes sender", () => {
  const { core, T } = setup();
  core.send(T, "planner", "impl", "can you check the loader?", "question");
  core.send(T, "planner", "*", "baseline is 71.2%", "finding");
  const impl = core.agent(T, "impl")!;
  assert.match(core.notice(impl)!, /2 unread/);
  assert.equal(core.notice(impl), null, "already notified");
  assert.equal(core.unread(T, "planner").length, 0);
  assert.equal(core.inbox(T, "impl").length, 2);
  assert.throws(() => core.send(T, "planner", "nobody", "x"), /no agent/);
});

test("hook events: unregistered sessions ignored; SessionStart gives a briefing", () => {
  const { core, T } = setup();
  assert.deepEqual(core.hookEvent("codex", "PostToolUse", { session_id: "hidden-helper", cwd: "/repo" }), {});
  core.decide(T, "planner", "Use seeds 1-3 for every run", "and report mean ± std");
  const r = core.hookEvent("codex", "SessionStart", { session_id: "s-impl", cwd: "/repo", transcript_path: "/t.jsonl" });
  assert.match(r.context!, /team "Bench"[\s\S]*Use seeds 1-3/);
  assert.equal(core.agent(T, "impl")!.transcript_path, "/t.jsonl");
});

test("claude session binds via PostToolUse of register (team_id in tool response)", () => {
  const { core, T } = setup();
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo" });
  core.hookEvent("claude", "PostToolUse", { session_id: "s-rev", cwd: "/repo", tool_name: "mcp__gang__register",
    tool_input: { name: "rev", team: "Bench" }, tool_response: [{ type: "text", text: JSON.stringify({ registered: "rev", team_id: T }) }] });
  assert.equal(core.agentBySession("s-rev")?.name, "rev");
});

test("wakes: on-call release, pending until stop, notify when asleep, rate limit", async () => {
  const { core, T, notes } = setup();
  core.updateSettings(T, { wake_limit_per_agent: 4 });
  const p = core.stopWait("s-impl", 5000, never);
  assert.equal(core.agent(T, "impl")!.status, "on_call");
  assert.equal(core.wake(T, "planner", "impl", "loader fixed").method, "on_call");
  assert.match((await p)!, /woken by planner/);

  core.hookEvent("codex", "PostToolUse", { session_id: "s-impl", cwd: "/repo" });
  assert.equal(core.wake(T, "planner", "impl", "urgent").method, "pending");
  assert.match((await core.stopWait("s-impl", 5000, never))!, /urgent/);

  core.setStatus(core.agent(T, "impl")!, "asleep");
  assert.equal(core.wake(T, "planner", "impl", "3").method, "notified");
  assert.equal(notes.length, 1);
  core.wake(T, "planner", "impl", "4");
  assert.equal(core.wake(T, "planner", "impl", "5").method, "rate_limited");
  assert.notEqual(core.wake(T, "human", "impl", "6").method, "rate_limited", "human is exempt");
  const kinds = (core.db.prepare("SELECT kind FROM activity WHERE team=?").all(T) as any[]).map((r) => r.kind);
  assert.ok(kinds.includes("wake") && kinds.includes("wake_limited"));
});

test("stop waits: replaced, cancelled → asleep, unregistered → immediate", async () => {
  const { core, T } = setup();
  const first = core.stopWait("s-plan", 5000, never);
  let cancel = () => {};
  const second = core.stopWait("s-plan", 5000, (cb) => (cancel = cb));
  assert.equal(await first, null);
  cancel();
  assert.equal(await second, null);
  assert.equal(core.agent(T, "planner")!.status, "asleep");
  assert.equal(await core.stopWait("nope", 5000, never), null);
});

test("tasks: assign notifies owner; done notifies creator and unblocks dependents", () => {
  const { core, T } = setup();
  const a = core.addTask(T, "planner", { title: "fix truncation", owner: "impl" });
  const b = core.addTask(T, "planner", { title: "run 8k sweep", depends_on: [a.id] });
  assert.equal(a.status, "in_progress");
  assert.deepEqual(core.tasks(T).find((t) => t.id === b.id)!.blocked_by, [a.id]);
  assert.match(core.inbox(T, "impl")[0].body, /Assigned you task #\d+: fix truncation/);
  core.updateTask(T, "impl", a.id, { status: "done", note: "load_prompt no longer truncates" });
  const planner = core.inbox(T, "planner").map((m) => m.body).join("\n");
  assert.match(planner, /Task #\d+ done: fix truncation/);
  assert.match(planner, /"run 8k sweep" is unblocked/);
  assert.deepEqual(core.tasks(T).find((t) => t.id === b.id)!.blocked_by, []);
  core.updateTask(T, "impl", b.id, { claim: true });
  assert.equal(core.task(b.id)!.owner, "impl");
  assert.throws(() => core.updateTask(T, "impl", b.id, { status: "nope" }), /status must be/);
});

test("decisions: broadcast, supersede, retract", () => {
  const { core, T } = setup();
  const d1 = core.decide(T, "planner", "ctx 4096", "");
  const d2 = core.decide(T, "planner", "ctx 8192", "for the sweep", d1.id);
  assert.deepEqual(core.decisions(T).map((d) => d.id), [d2.id]);
  assert.match(core.inbox(T, "impl").at(-1)!.body, /supersedes #/);
  core.retractDecision(T, "human", d2.id);
  assert.equal(core.decisions(T).length, 0);
});

test("claims: conflicts, PreToolUse deny for Claude Edit and Codex apply_patch, release", () => {
  const { core, T } = setup();
  const impl = core.agent(T, "impl")!;
  const planner = core.agent(T, "planner")!;
  const r = core.claim(impl, ["eval/**", "config.py"], { note: "fixing truncation" });
  assert.equal(r.claimed.length, 2);
  assert.equal(core.claim(planner, ["eval/harness.py"]).conflicts[0].held_by, "impl");
  const deny = core.hookEvent("claude", "PreToolUse", { session_id: "s-plan", cwd: "/repo", tool_name: "Edit", tool_input: { file_path: "/repo/eval/harness.py" } });
  assert.match(deny.deny!, /claimed by teammate impl \(fixing truncation\)/);
  const patch = "*** Begin Patch\n*** Update File: config.py\n@@\n-A\n+B\n*** End Patch";
  assert.ok(core.hookEvent("codex", "PreToolUse", { session_id: "s-plan", cwd: "/repo", tool_name: "apply_patch", tool_input: { command: patch } }).deny);
  assert.deepEqual(core.hookEvent("codex", "PreToolUse", { session_id: "s-impl", cwd: "/repo", tool_name: "apply_patch", tool_input: { command: patch } }), {}, "own claim is fine");
  assert.equal(core.release(impl), 2);
  assert.deepEqual(core.hookEvent("claude", "PreToolUse", { session_id: "s-plan", cwd: "/repo", tool_name: "Edit", tool_input: { file_path: "/repo/eval/harness.py" } }), {});
});

test("glob + edit path helpers", () => {
  assert.ok(globMatch("/r/src/**", "/r/src/a/b.ts"));
  assert.ok(globMatch("/r/src/*.ts", "/r/src/a.ts"));
  assert.ok(!globMatch("/r/src/*.ts", "/r/src/a/b.ts"));
  assert.ok(globMatch("/r/src", "/r/src/x.py"));
  assert.ok(!globMatch("/r/src", "/r/srcx/x.py"));
  assert.deepEqual(editPaths("apply_patch", "*** Add File: a/b.py\n*** Delete File: c.py", "/r"), ["/r/a/b.py", "/r/c.py"]);
});

test("migration from v1 (project column) creates teams", () => {
  const path = join(process.env.GANG_HOME!, "v1.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE agents (project TEXT, name TEXT, role TEXT, runtime TEXT, session_id TEXT, transcript_path TEXT, cwd TEXT, status TEXT, status_text TEXT, last_seen INTEGER, created INTEGER, PRIMARY KEY (project, name));
    CREATE TABLE messages (id INTEGER PRIMARY KEY, project TEXT, from_agent TEXT, to_agent TEXT, kind TEXT, body TEXT, thread_id INTEGER, created INTEGER);
    CREATE TABLE wakes (id INTEGER PRIMARY KEY, project TEXT, from_agent TEXT, to_agent TEXT, reason TEXT, created INTEGER, delivered_at INTEGER, method TEXT, exempt INTEGER);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, project TEXT, owner TEXT, name TEXT, cmd TEXT, cwd TEXT, pid INTEGER, status TEXT, exit_code INTEGER, log_path TEXT, progress TEXT, notify TEXT, started INTEGER, ended INTEGER);
    CREATE TABLE activity (id INTEGER PRIMARY KEY, project TEXT, ts INTEGER, kind TEXT, actor TEXT, target TEXT, text TEXT);
    INSERT INTO agents VALUES ('/Users/x/gang-test','impl-1','implementer','codex','sid',NULL,'/Users/x/gang-test','asleep',NULL,1,1);`);
  old.close();
  const core = new Core(openDb(path), { metaReader: noMeta });
  const t = core.teams()[0];
  assert.equal(t.name, "gang-test");
  assert.deepEqual(t.folderList, ["/Users/x/gang-test"]);
  assert.equal(core.agentBySession("sid")!.team, t.id);
});

test("jobs: run, progress, finish wakes owner (exempt from limit); bad cwd rejected; kill", async () => {
  const { core, T } = setup();
  const jobs = new Jobs(core);
  for (let i = 0; i < 6; i++) core.db.prepare("INSERT INTO wakes (team, from_agent, to_agent, reason, created, exempt) VALUES (?,?,?,?,?,0)").run(T, "x", "impl", "r", Date.now());
  const waiting = core.stopWait("s-impl", 10_000, never);
  const j = jobs.start({ team: T, owner: "impl", name: "eval", cmd: "echo step 3/10; sleep 0.3; echo done; exit 3", cwd: process.cwd(), env: { PATH: process.env.PATH! } });
  for (let i = 0; i < 40 && jobs.get(j.id)!.status === "running"; i++) { await new Promise((r) => setTimeout(r, 100)); jobs.poll(); }
  assert.equal(jobs.get(j.id)!.status, "failed");
  assert.match((await waiting)!, /woken by gang/);
  assert.match(core.inbox(T, "impl").at(-1)!.body, /Job #\d+ "eval" failed \(exit 3\)[\s\S]*done/);
  assert.throws(() => jobs.start({ team: T, owner: "impl", cmd: "true", cwd: "/definitely/not/here" }), /does not exist/);
  const k = jobs.start({ team: T, owner: "planner", cmd: "sleep 30", cwd: process.cwd(), notify: "message", env: { PATH: process.env.PATH! } });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(jobs.kill(k.id));
  for (let i = 0; i < 30 && jobs.get(k.id)!.status === "running"; i++) { await new Promise((r) => setTimeout(r, 100)); jobs.poll(); }
  assert.equal(jobs.get(k.id)!.status, "killed");
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("guardrails: pause holds agent wakes and on-call; the user's own wakes still go through", async () => {
  const { core, T } = setup();
  const waiting = core.stopWait("s-impl", 5000, never);
  core.updateSettings(T, { paused: true });
  assert.equal(await waiting, null, "pausing releases agents that were on call");
  assert.equal(core.wake(T, "planner", "impl", "go").method, "held");
  assert.equal(await core.stopWait("s-impl", 5000, never), null, "no on-call while paused");
  assert.equal(core.agent(T, "impl")!.status, "asleep");
  assert.notEqual(core.wake(T, "human", "impl", "you go").method, "held");
  core.updateSettings(T, { paused: false });
  assert.equal(core.holdReason(T), null);
});

test("guardrails: quiet hours window math (incl. overnight)", () => {
  const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m);
  assert.ok(inWindow("23:00", "08:00", at(2)));
  assert.ok(inWindow("23:00", "08:00", at(23, 30)));
  assert.ok(!inWindow("23:00", "08:00", at(12)));
  assert.ok(inWindow("09:00", "17:00", at(12)));
  assert.ok(!inWindow("09:00", "17:00", at(17)));
});

test("guardrails: autonomy budget holds wakes until the user talks to the agent", async () => {
  const { core, T } = setup();
  core.updateSettings(T, { autonomy_budget: 2 });
  for (let i = 0; i < 2; i++) {
    const p = core.stopWait("s-impl", 5000, never);
    assert.equal(core.wake(T, i ? "gang" : "planner", "impl", `w${i}`, { exempt: i === 1 }).method, "on_call");
    await p;
  }
  assert.equal(core.agent(T, "impl")!.auto_turns, 2);
  const r = core.wake(T, "planner", "impl", "again");
  assert.equal(r.method, "budget");
  assert.ok(core.unread(T, "human").some((m) => m.kind === "guardrail" && /autonomy budget/.test(m.body)));
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "s-impl", cwd: "/repo", prompt: "[gang] You were woken…" });
  assert.equal(core.agent(T, "impl")!.auto_turns, 2, "hub continuations don't count as the user");
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "s-impl", cwd: "/repo", prompt: "keep going on the sweep" });
  assert.equal(core.agent(T, "impl")!.auto_turns, 0);
});

test("guardrails: ping-pong, per-sender and message limits", () => {
  const { core, T } = setup();
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo", session_id: "s-rev" });
  core.updateSettings(T, { ping_pong_limit: 2, wake_limit_per_sender: 3, message_limit: 5 });
  core.wake(T, "planner", "impl", "a"); core.wake(T, "impl", "planner", "b");
  core.wake(T, "planner", "impl", "c"); core.wake(T, "impl", "planner", "d");
  assert.equal(core.wake(T, "planner", "impl", "e").method, "ping_pong");
  assert.ok(core.unread(T, "human").some((m) => /keep waking|woken each other/.test(m.body)));
  assert.equal(core.wake(T, "planner", "rev", "f").method, "pending", "held wakes don't count; this is planner's 3rd");
  assert.equal(core.wake(T, "planner", "rev", "g").method, "rate_limited", "planner already sent 3 this hour");
  assert.throws(() => { for (let i = 0; i < 10; i++) core.send(T, "rev", "planner", `spam ${i}`); }, /Message limit/);
});

test("approvals: PermissionRequest shows what's pending, nudges the user, clears on next action", async () => {
  const { core, T, notes } = setup();
  core.updateSettings(T, { approval_nudge_s: 0.05 as any });
  core.hookEvent("claude", "PermissionRequest", { session_id: "s-plan", cwd: "/repo", tool_name: "Bash", tool_input: { command: "rm -rf build && make" } });
  const a = core.agent(T, "planner")!;
  assert.equal(a.status, "waiting_permission");
  assert.match(JSON.parse(a.approval!).detail, /run `rm -rf build && make`/);
  await sleep(120);
  assert.ok(core.unread(T, "human").some((m) => m.kind === "approval" && /rm -rf build/.test(m.body)));
  assert.ok(notes.some((n) => /needs your approval/.test(n)));
  core.hookEvent("claude", "PostToolUse", { session_id: "s-plan", cwd: "/repo", tool_name: "Bash" });
  assert.equal(core.agent(T, "planner")!.approval, null);
  assert.equal(core.agent(T, "planner")!.status, "working");
  assert.match(describeTool("apply_patch", { command: "*** Update File: a.py\n*** Add File: b.py" }), /patch to a.py, b.py/);
  assert.match(describeTool("mcp__github__create_pr", { title: "x" }), /github: create_pr/);
});

test("guardrails: max running jobs", () => {
  const { core, T } = setup();
  core.updateSettings(T, { max_running_jobs: 1 });
  const jobs = new Jobs(core);
  const j = jobs.start({ team: T, owner: "impl", cmd: "sleep 5", cwd: process.cwd(), env: { PATH: process.env.PATH! } });
  assert.throws(() => jobs.start({ team: T, owner: "impl", cmd: "true", cwd: process.cwd() }), /limit 1/);
  jobs.kill(j.id);
});

const { leadAction } = await import("../src/lead.ts");
function leadSetup() {
  const ctx = setup();
  ctx.core.leadBatchMs = 0;
  const jobs = new Jobs(ctx.core);
  const l = ctx.core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-lead" });
  const deps = { inspectAgent: () => ({ events: [] }), joinPrompt: (p: any) => `join ${p.team} as ${p.name}` };
  const run = (action: string, a: any = {}) => leadAction(ctx.core, jobs, deps, ctx.core.lead(l.id)!, action, a);
  return { ...ctx, l, run };
}

test("lead: pending until approved; one approved lead at a time; re-register keeps approval", () => {
  const { core, l } = leadSetup();
  assert.equal(l.status, "pending");
  core.approveLead(l.id);
  assert.equal(core.activeLead()!.id, l.id);
  const l2 = core.registerLead({ name: "lead2", runtime: "codex", cwd: "/", session_id: "s-lead2" });
  core.approveLead(l2.id);
  assert.equal(core.lead(l.id)!.status, "revoked");
  // same session registers again without a session id (Claude), then the hook binds it → approval carries over
  const again = core.registerLead({ name: "lead2", runtime: "codex", cwd: "/" });
  core.bindLeadSession(again.id, "s-lead2", null);
  assert.equal(core.lead(again.id)!.status, "approved");
  assert.equal(core.lead(l2.id)!.status, "revoked");
});

test("lead: the setup code in the copied prompt approves at once, works once, and a made-up code doesn't", async () => {
  const { core } = leadSetup();
  const { leadJoinPrompt } = await import("../src/lead.ts");
  const code = core.newLeadCode();
  assert.match(leadJoinPrompt("lead", code), new RegExp(`code "${code}"`));
  const a = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", code });
  assert.equal(a.status, "approved");
  assert.equal(core.activeLead()!.id, a.id);
  assert.equal(core.registerLead({ name: "x", runtime: "codex", cwd: "/", session_id: "s-x", code }).status, "pending"); // used up
  assert.equal(core.registerLead({ name: "y", runtime: "codex", cwd: "/", session_id: "s-y", code: "deadbeef" }).status, "pending");
  assert.equal(core.activeLead()!.id, a.id);
  // a chat that registered without the code can still pick it up by registering again with a fresh one
  const c2 = core.newLeadCode();
  assert.equal(core.registerLead({ name: "y", runtime: "codex", cwd: "/", session_id: "s-y", code: c2 }).status, "approved");
});

test("lead: acts as the user, labeled via lead; agents see the label; budget not reset by lead", async () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  run("send", { to: "impl", body: "please prioritise the 8k sweep" });
  const m = core.inbox(T, "impl").at(-1)!;
  assert.equal(m.from_agent, "human");
  assert.equal((m as any).via, "lead");
  assert.match(core.senderLabel(m as any), /the user \(via their lead; reply to "human"\)/);
  const act = core.db.prepare("SELECT * FROM activity WHERE team=? AND kind='message' ORDER BY id DESC LIMIT 1").get(T) as any;
  assert.equal(act.via, "lead");
  // lead wakes increment the autonomy budget and are held when it's spent
  core.updateSettings(T, { autonomy_budget: 1 });
  const p = core.stopWait("s-impl", 5000, never);
  run("wake", { to: "impl", reason: "go" });
  assert.match((await p)!, /the user \(via their lead; reply to "human"\)/);
  assert.equal(core.agent(T, "impl")!.auto_turns, 1);
  assert.equal(run("wake", { to: "impl", reason: "again" }).method, "budget");
  assert.equal(core.via, null, "via label is cleared after acting");
});

test("lead: brief shows what needs the user and only deltas", () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  core.send(T, "impl", "human", "should I use 8192 for all seeds?", "question");
  core.send(T, "impl", "*", "loader leak inflates acc by 0.8pt", "finding");
  core.hookEvent("claude", "PermissionRequest", { session_id: "s-plan", cwd: "/repo", tool_name: "Bash", tool_input: { command: "make clean" } });
  const b = run("brief");
  assert.match(b.needs_user.messages[0], /impl → user \[question\].*8192/);
  assert.match(b.needs_user.approvals[0], /planner .*run `make clean`/);
  assert.match(b.teams[0].new_since_last_brief.findings[0], /leak/);
  const b2 = run("brief");
  assert.equal(b2.teams[0].new_since_last_brief, undefined, "nothing new the second time");
  assert.equal(b2.needs_user.messages.length, 1, "still unread → still needs the user");
  run("reply", { id: core.unread(T, "human")[0].id, body: "yes, 8192" });
  assert.equal(core.needsYou().unread.length, 0);
  assert.match(core.inbox(T, "impl").at(-1)!.body, /yes, 8192/);
});

test("lead: notice on the user's turn; optional wake when something needs the user", async () => {
  const { core, T, l } = leadSetup();
  core.approveLead(l.id);
  core.send(T, "impl", "human", "done with the loader fix");
  const r = core.hookEvent("claude", "UserPromptSubmit", { session_id: "s-lead", prompt: "what's up?" });
  assert.match(r.context!, /impl \(team Bench\) told the user:[\s\S]*done with the loader fix/, "the content itself, not a count");
  assert.equal(core.hookEvent("claude", "UserPromptSubmit", { session_id: "s-lead", prompt: "and now?" }).context ?? null, null);
  assert.equal(await core.leadStopWait("s-lead", 1000, never), null, "wake is off by default");
  core.setLeadWake(l.id, true);
  const w = core.leadStopWait("s-lead", 5000, never);
  core.send(T, "planner", "human", "need a decision on seeds", "question");
  assert.match((await w)!, /planner \(team Bench\) told the user:[\s\S]*\(question\): need a decision on seeds/);
});

test("lead: unapproved or non-lead callers are refused by the server rpc", async () => {
  const { createHub } = await import("../src/server.ts");
  const hub = createHub({ dbPath: join(process.env.GANG_HOME!, `rpc${Math.random()}.db`), notify: () => {}, metaReader: noMeta });
  const reg = hub.rpc("lead", { action: "register", name: "lead" }, { runtime: "codex", cwd: "/", session_id: "L1" });
  assert.equal(reg.status, "pending");
  assert.throws(() => hub.rpc("lead", { action: "brief" }, { session_id: "L1" }), /Waiting for the user to approve/);
  assert.throws(() => hub.rpc("lead", { action: "brief" }, { session_id: "someone-else" }), /isn't the user's lead/);
  hub.core.approveLead(reg.lead_id);
  assert.ok(hub.rpc("lead", { action: "brief" }, { session_id: "L1" }).needs_user);
  assert.match(hub.rpc("lead", { action: "help" }, {}), /gang lead tool/);
});

test("lead: only pending requests can be approved; approving replaces the current lead", () => {
  const { core, l } = leadSetup();
  core.approveLead(l.id);
  assert.throws(() => core.approveLead(l.id), /already your lead/);
  const l2 = core.registerLead({ name: "lead", runtime: "codex", cwd: "/", session_id: "s-lead2" });
  core.revokeLead(l2.id);
  assert.throws(() => core.approveLead(l2.id), /rejected or revoked/);
  assert.equal(core.activeLead()!.id, l.id, "a stale approve can't bring a rejected request back");
});

test("lead: a team agent's session can't become a lead, and keeps working as an agent", async () => {
  const { createHub } = await import("../src/server.ts");
  const hub = createHub({ dbPath: join(process.env.GANG_HOME!, `rpc${Math.random()}.db`), notify: () => {}, metaReader: noMeta });
  hub.rpc("register", { name: "impl", role: "impl" }, { runtime: "codex", cwd: "/repo", session_id: "A1" });
  assert.throws(() => hub.rpc("lead", { action: "register" }, { runtime: "codex", cwd: "/repo", session_id: "A1" }), /team agent/);
  assert.throws(() => hub.rpc("lead", { action: "register" }, { runtime: "claude", cwd: "/repo", name: "impl", team: "x" }), /team agent/);
  // even if a lead row gets bound to an agent's session, agent behavior wins
  const { core, T } = setup();
  core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-impl" });
  assert.equal(core.leadSession("s-impl"), undefined);
  core.send(T, "planner", "impl", "please look at the loader");
  assert.match(core.hookEvent("claude", "PostToolUse", { session_id: "s-impl", tool_name: "Read" }).context!, /unread team message/);
});

test("lead: a one-team brief doesn't mark other news as seen; unknown team is an error", () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  core.send(T, "impl", "*", "loader leak inflates acc", "finding");
  assert.throws(() => run("brief", { team: "nope" }), /no team "nope"/);
  assert.match(run("brief", { team: T }).teams[0].new_since_last_brief.findings[0], /leak/);
  assert.match(run("brief").teams[0].new_since_last_brief.findings[0], /leak/, "still new for the full brief");
  assert.equal(run("brief").teams[0].new_since_last_brief, undefined);
});

test("lead: thread shows bodies verbatim (no $ replacement patterns)", () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  const m = core.send(T, "impl", "human", "cost is $& more, see $' and $1");
  assert.match(run("thread", { id: m.id })[0], /cost is \$& more, see \$' and \$1/);
});

test("lead: heads-up ignores the lead's own actions", () => {
  const { core, l, run } = leadSetup();
  core.approveLead(l.id);
  run("brief");
  run("send", { to: "impl", body: "go ahead" });
  run("task_add", { title: "rerun with 8192", owner: "impl" });
  const c = core.hookEvent("claude", "UserPromptSubmit", { session_id: "s-lead", prompt: "hi" }).context ?? "";
  assert.doesNotMatch(c, /Since your last look/, "its own actions aren't news");
  assert.match(c, /Team availability now/, "the first message of a session gets the roster");
  assert.equal(core.hookEvent("claude", "UserPromptSubmit", { session_id: "s-lead", prompt: "and?" }).context ?? null, null, "unchanged roster isn't repeated");
});

test("direct messages wake the recipient; fyi, findings, decisions and plain agent broadcasts don't", async () => {
  const { core, T } = setup();
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "codex", cwd: "/repo", session_id: "s-rev" });
  // a teammate's direct message (even kind msg) wakes an on-call recipient, with no duplicate message
  let p = core.stopWait("s-plan", 5000, never);
  const q = core.send(T, "rev", "planner", "shared the eval mapping: evals lacks the workload adapter");
  assert.equal(q.wake.method, "on_call");
  assert.match((await p)!, /woken by rev[\s\S]*workload adapter/);
  assert.equal(core.unread(T, "planner").length, 1, "one message, not message + wake");
  core.inbox(T, "planner");
  // fyi, findings, decisions, plain agent broadcasts: no wake
  p = core.stopWait("s-plan", 300, never);
  assert.equal(core.send(T, "rev", "planner", "lint is clean", "fyi").wake, undefined);
  core.send(T, "rev", "*", "found a loader leak", "finding");
  core.send(T, "impl", "*", "standup notes posted");
  core.decide(T, "human", "Use seeds 1-3", "");
  assert.equal(await p, null, "still on call until the window ends");
  // an agent's handoff broadcast wakes everyone else who's on call (not the sender)
  let pp = core.stopWait("s-plan", 5000, never), pr = core.stopWait("s-rev", 5000, never);
  const h = core.send(T, "impl", "*", "re-review please: P1 fixed", "handoff");
  assert.equal(h.wake.method, "broadcast");
  assert.doesNotMatch(h.wake.note, /impl:/);
  assert.match((await pp)!, /P1 fixed/); assert.match((await pr)!, /P1 fixed/);
  core.inbox(T, "planner"); core.inbox(T, "rev");
  // the user's own broadcast wakes no one (a turn each), even when asked to: the user wakes agents one by one
  const pi = core.stopWait("s-impl", 300, never); pr = core.stopWait("s-rev", 300, never);
  assert.equal(core.send(T, "human", "*", "please check your inboxes!", "msg", null, { wake: true }).wake, undefined);
  assert.equal(await pi, null); assert.equal(await pr, null);
  core.inbox(T, "impl"); core.inbox(T, "rev");
  // the lead acting for the user: direct messages wake, fyi doesn't
  core.via = "lead";
  assert.equal(core.send(T, "human", "impl", "note for later", "fyi").wake, undefined);
  assert.ok(core.send(T, "human", "impl", "please rerun with 8192").wake);
  core.via = null;
});

test("a message to an agent that isn't on call is acted on when its next turn ends; several become one wake", async () => {
  const { core, T } = setup();
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "s-plan", cwd: "/repo", prompt: "hi" }); // planner is working
  const a = core.send(T, "impl", "planner", "first finding");
  const b = core.send(T, "impl", "planner", "second finding");
  assert.equal(a.wake.method, "pending"); assert.equal(b.wake.method, "pending");
  const n = (core.db.prepare("SELECT COUNT(*) n FROM wakes WHERE to_agent='planner'").get() as any).n;
  assert.equal(n, 1, "coalesced into one wake");
  assert.match((await core.stopWait("s-plan", 5000, never))!, /2 unread/);
  // asleep agent: the message waits; when the user reopens it, its turn end delivers the wake instead of going on call
  core.setStatus(core.agent(T, "planner")!, "asleep");
  assert.equal(core.send(T, "impl", "planner", "third finding").wake.method, "waiting");
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "s-plan", cwd: "/repo", prompt: "continue" });
  assert.match((await core.stopWait("s-plan", 5000, never))!, /third finding/);
});

test("no renewals: a Codex wait listens for its whole window at no cost, then the agent shows offline (logged)", async () => {
  const { core, T } = setup();
  assert.equal(await core.stopWait("s-impl", 200, never), null, "no renewal turn, the wait just ends");
  assert.equal(core.agent(T, "impl")!.status, "asleep");
  assert.equal(stateOf(core.agent(T, "impl")!), "offline");
  assert.ok(acts(core, T).some((x: any) => /listening window ended/.test(x.text)));
});

test("states: working / ready / offline / needs you", () => {
  assert.equal(stateOf({ status: "on_call" }), "ready");
  assert.equal(stateOf({ status: "working" }), "working");
  for (const s of ["asleep", "idle", "offline"]) assert.equal(stateOf({ status: s }), "offline");
  assert.equal(stateOf({ status: "waiting_permission" }), "needs you");
  assert.equal(stateOf({ status: "on_call", limited_until: Date.now() + 60_000 }), "needs you");
});

test("a dropped wait (app quit, chat closed) shows offline at once and is logged with how long it listened", async () => {
  const { core, T } = setup();
  let cancel = () => {};
  const w = core.stopWait("s-impl", 60_000, (cb) => { cancel = cb; });
  assert.equal(stateOf(core.agent(T, "impl")!), "ready");
  cancel();
  assert.equal(await w, null);
  assert.equal(stateOf(core.agent(T, "impl")!), "offline");
  assert.ok(acts(core, T).some((x: any) => /stopped listening after .*now offline/.test(x.text)));
});

test("a hook reconnecting after a hub restart doesn't re-settle the turn (no false 'ignored the reminder')", async () => {
  const { core, T } = setup();
  const l = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-lead" });
  core.approveLead(l.id);
  core.via = "lead"; core.send(T, "human", "impl", "check the loader"); core.via = null;
  core.hookEvent("codex", "PostToolUse", { session_id: "s-impl", cwd: "/repo" }); // engaged
  core.inbox(T, "impl");
  assert.match((await core.stopWait("s-impl", 5000, never))!, /Before you stop/, "reminded once at its real turn end");
  // its hook dropped and reconnected (same turn end): no second settle
  let cancel = () => {};
  const again = core.stopWait("s-impl", 5000, (cb) => { cancel = cb; }, true);
  assert.equal(core.agent(T, "impl")!.status, "on_call", "listening again, not nudged or closed out");
  const f = core.db.prepare("SELECT ready_at FROM followups WHERE agent='impl'").get() as any;
  assert.equal(f.ready_at, null, "the follow-up is still open");
  cancel(); await again;
});

test("self-heal: a delivered wake the agent never starts on shows offline; its messages stay unread, nothing is re-sent", async () => {
  const { core, T } = setup();
  core.wakeCheckMs = 30;
  const w = core.stopWait("s-impl", 5000, never);
  core.send(T, "planner", "impl", "please rerun");
  assert.match((await w)!, /woken by planner/);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stateOf(core.agent(T, "impl")!), "offline");
  assert.equal(core.unread(T, "impl").length, 1);
  assert.ok(acts(core, T).some((x: any) => /never started/.test(x.text)));
  // an agent that did start (read its inbox) is left alone
  core.hookEvent("codex", "PostToolUse", { session_id: "s-impl", cwd: "/repo" });
  const w2 = core.stopWait("s-impl", 5000, never);
  core.send(T, "planner", "impl", "and again");
  await w2; core.inbox(T, "impl");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(core.agent(T, "impl")!.status, "working");
});

test("wakes keep how they were first routed even after the agent reads them itself", async () => {
  const { core, T } = setup();
  core.hookEvent("codex", "PostToolUse", { session_id: "s-impl", cwd: "/repo" });
  core.send(T, "planner", "impl", "please rerun"); // impl is working: pending
  core.inbox(T, "impl");
  await core.stopWait("s-impl", 50, never);
  const wk = core.db.prepare("SELECT method, sent_as FROM wakes WHERE to_agent='impl'").get() as any;
  assert.equal(wk.method, "read");
  assert.equal(wk.sent_as, "pending");
});

test("the lead's roster: states per team, and offline agents with work waiting named once with how to reconnect", async () => {
  const { core, T } = setup();
  const w = core.stopWait("s-plan", 5000, never);       // planner ready
  core.setStatus(core.agent(T, "impl")!, "asleep");      // impl offline...
  core.send(T, "human", "impl", "look at #3");          // ...with a message waiting
  const r = core.roster()!;
  assert.match(r, /ready planner/);
  assert.match(r, /offline impl/);
  assert.match(r, /impl \(1 unread\): open codex:\/\/threads\/s-impl and send any message/);
  assert.match(r, /it stays theirs/);
  // shown ready but its hook isn't really connected: corrected before listing
  core.setStatus(core.agent(T, "planner")!, "on_call"); core.waiters.clear();
  assert.match(core.roster()!, /offline [^\n]*planner/);
  void w;
});

test("the Claude Stop hook is installed with a long timeout (Claude Code's default is 10 min)", async () => {
  const { claudeHooks, CLAUDE_STOP_TIMEOUT_S } = await import("../src/install.ts");
  const stop = claudeHooks().Stop[0].hooks[0] as any;
  assert.equal(stop.async, true);
  assert.equal(stop.asyncRewake, true);
  assert.ok(stop.timeout >= CLAUDE_STOP_TIMEOUT_S && CLAUDE_STOP_TIMEOUT_S >= 7 * 24 * 3600, `timeout ${stop.timeout}s`);
});

test("smoke test, Nov 28: a team set up as /var/… matches an agent reporting /private/var/… (macOS links), no second team", async () => {
  const { realpathSync, mkdirSync } = await import("node:fs");
  const core = new Core(openDb(join(process.env.GANG_HOME!, `t${Math.random()}.db`)), { metaReader: noMeta, notify: () => {} });
  const dir = join(mkdtempSync(join(tmpdir(), "gang-link-")), "repo");
  mkdirSync(dir);
  assert.ok(dir.startsWith("/var/"), `tmpdir is under /var here (${dir})`);
  const team = core.createTeam("smoke", [dir]);
  const real = realpathSync(dir);
  assert.notEqual(real, dir);
  assert.equal(core.resolveTeam(null, real).id, team.id);
  assert.equal(core.resolveTeam(null, join(real, "src")).id, team.id);
  assert.equal(core.teams().length, 1);
});

// ---------- review fixes, Nov 28 ----------
test("a broadcast from the user never wakes; --notify message jobs only leave a message", async () => {
  const { core, T } = setup();
  const p = core.stopWait("s-plan", 300, never);
  assert.equal(core.send(T, "human", "*", "standup in 5", "question").wake, undefined);
  assert.equal(await p, null);
  const q = core.stopWait("s-plan", 300, never);
  assert.equal(core.send(T, "gang", "planner", "Job #1 succeeded", "job", null, { wake: false }).wake, undefined);
  assert.equal(await q, null);
});

test("guardrail alerts: one per kind per 10 minutes, however the wording changes", () => {
  const { core, T } = setup();
  for (const who of ["planner", "impl", "rev"]) core.trip(T, "rate_limited", `${who} has had 12 wakes this hour`);
  const alerts = core.db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='guardrail' AND team=?").get(T) as any;
  assert.equal(alerts.n, 1);
});

test("an agent's own gang problem belongs to its team and goes when the agent is removed or its chat reopens", () => {
  const { core, T } = setup();
  const other = core.createTeam("Other", ["/other"]).id;
  core.issues.set(`claude10:${T}/planner`, { key: `claude10:${T}/planner`, text: "x", since: Date.now(), agent: "planner", team: T });
  core.issues.set(`hooks:${T}/impl`, { key: `hooks:${T}/impl`, text: "y", since: Date.now(), agent: "impl", team: T });
  core.hookEvent("claude", "SessionStart", { session_id: "s-plan", source: "resume" });
  assert.ok(!core.issues.has(`claude10:${T}/planner`), "reopened chat clears it");
  core.removeAgent(T, "impl");
  assert.ok(!core.issues.has(`hooks:${T}/impl`), "removed agent clears it");
  void other;
});

test("step-in stats: a wake delivered late, or read first, isn't counted as missed", () => {
  const { core, T } = setup();
  const t = Date.now() - 3600_000;
  const ins = core.db.prepare("INSERT INTO wakes (team, from_agent, to_agent, reason, created, exempt, method, delivered_at) VALUES (?,?,?,?,?,?,?,?)");
  ins.run(T, "impl", "planner", "a", t, 0, "on_call", t + 1000);
  ins.run(T, "impl", "planner", "b", t, 0, "waiting", t + 600_000);  // delivered when its turn ended
  ins.run(T, "impl", "planner", "c", t, 0, "read", t + 5000);       // read at a tool call first
  ins.run(T, "impl", "planner", "d", t, 0, "notified", null);       // never got through
  ins.run(T, "impl", "planner", "e", Date.now(), 0, null, null);    // just sent: not missed yet
  const rows = core.stepInStats(1);
  const sum = (k: string) => rows.reduce((n: number, r: any) => n + r[k], 0);
  assert.equal(sum("wakes_delivered"), 3);
  assert.equal(sum("wakes_missed"), 1);
});

test("Claude desktop reopens a chat under a new session id: gang follows it to the agent (derived-from, or its register call)", async () => {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { core, T } = setup();
  const dir = join(process.env.GANG_HOME!, `proj-${Math.random()}`); mkdirSync(dir);
  const tr = (id: string, lines: object[]) => { const p = join(dir, `${id}.jsonl`); writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n"); return p; };
  // 1. a recorded chain: new → mid → s-plan (planner's registered session)
  tr("mid", [{ type: "derived-from", sessions: [{ type: "claude_code_session", id: "s-plan", via: "resume" }] }]);
  const p1 = tr("new1", [{ type: "custom-title" }, { type: "derived-from", sessions: [{ type: "claude_code_session", id: "mid", via: "fork" }] }]);
  core.hookEvent("claude", "UserPromptSubmit", { session_id: "new1", transcript_path: p1, prompt: "hi" });
  assert.equal(core.agent(T, "planner")!.session_id, "new1");
  assert.ok(acts(core, T).some((x: any) => /reopened under a new session id/.test(x.text)));
  // its Stop now listens as planner
  const w = core.stopWait("new1", 5000, never);
  assert.equal(stateOf(core.agent(T, "planner")!), "ready");
  core.send(T, "impl", "planner", "ping"); assert.match((await w)!, /ping/);
  // 2. no chain recorded (older reopen): the conversation's own register call says who it is
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo", session_id: "s-rev-old" });
  const p2 = tr("new2", [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__gang__register", input: { name: "rev", role: "reviewer" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: JSON.stringify({ registered: "rev", team_id: T }, null, 2) }] }] } }]);
  core.hookEvent("claude", "Stop", { session_id: "new2", transcript_path: p2 });
  assert.equal(core.agent(T, "rev")!.session_id, "new2");
  // 3. ...but never takes over an agent whose current session is still active
  const p3 = tr("new3", [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "mcp__gang__register", input: { name: "rev" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: JSON.stringify({ team_id: T }) }] }] } }]);
  core.hookEvent("claude", "PostToolUse", { session_id: "new2", transcript_path: p2 }); // rev's current session just spoke
  core.hookEvent("claude", "UserPromptSubmit", { session_id: "new3", transcript_path: p3, prompt: "x" });
  assert.equal(core.agent(T, "rev")!.session_id, "new2");
  // Dec 2 15:40: the app switched ids right as the old session's turn ended. Once the old one goes quiet, the new
  // session's next hook is followed (it isn't written off for good after the first look)
  core.db.prepare("UPDATE sessions SET last_seen=? WHERE session_id='new2'").run(Date.now() - 120_000);
  core.hookEvent("claude", "Stop", { session_id: "new3", transcript_path: p3 });
  assert.equal(core.agent(T, "rev")!.session_id, "new3");
});

test("Dec 2: an agent replying to \"lead\" reaches the user (and so the lead), instead of failing as an unknown teammate", () => {
  const { core, T } = setup();
  const m = core.send(T, "planner", "lead", "final handoff");
  assert.equal(m.to_agent, "human");
});

test("squads: create, context, quiet notes, update, dissolve, cleanup", () => {
  const { core, T } = setup();
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo", session_id: "s-rev" });
  assert.throws(() => core.createSquad(T, { name: "x", members: ["nobody"] }), /no agent "nobody"/);
  const q = core.createSquad(T, { name: "eval", responsibility: "the eval pipeline", agreements: "rev reviews every change", members: ["impl"], captain: "planner" });
  assert.deepEqual(q.members.sort(), ["impl", "planner"], "captain joins automatically");
  assert.throws(() => core.createSquad(T, { name: "EVAL" }), /already exists/);
  // members hear about it quietly: an fyi from the user, no wake
  const note = core.unread(T, "impl").at(-1)!;
  assert.equal(note.kind, "fyi"); assert.match(note.body, /captain planner, appointed by the user/);
  assert.equal(core.db.prepare("SELECT COUNT(*) n FROM wakes WHERE to_agent='impl'").get().n, 0);
  assert.equal(core.unread(T, "rev").length, 0, "non-members aren't told");
  // context: members see their squad and captain; the captain sees its role; non-members see nothing
  assert.match(core.briefing(core.agent(T, "impl")!), /Your squads \(set up by the user\):\n- eval: the eval pipeline\. Members: you, planner\. Captain: planner/);
  assert.match(core.briefing(core.agent(T, "planner")!), /You're its captain, appointed by the user/);
  assert.match(core.briefing(core.agent(T, "impl")!), /not walls: message anyone directly/);
  assert.doesNotMatch(core.briefing(core.agent(T, "rev")!), /squad/i);
  // overlapping membership and the derived brief
  core.createSquad(T, { name: "review", members: ["rev", "impl"] });
  core.addTask(T, "planner", { title: "wire the scorer", owner: "impl" });
  let b = core.squadBrief(T);
  assert.equal(b.squads.length, 2);
  assert.match(b.squads[0].open_tasks.join(), /wire the scorer — impl/);
  assert.deepEqual(b.in_several, ["impl: eval, review"]);
  assert.equal(b.unaffiliated, undefined);
  // update: captain change, membership; the old captain leaving clears it
  const u = core.updateSquad(T, "eval", { captain: "impl", add: ["rev"], remove: ["planner"] });
  assert.equal(u.captain, "impl"); assert.deepEqual(u.members.sort(), ["impl", "rev"]);
  assert.match(core.unread(T, "planner").at(-1)!.body, /took you out of squad "eval"/);
  assert.match(core.unread(T, "impl").at(-1)!.body, /captain is now impl \(appointed by the user\)/);
  assert.deepEqual(core.squadBrief(T).unaffiliated, ["planner"]);
  const v = core.updateSquad(T, "eval", { remove: ["impl"] });
  assert.equal(v.captain, null);
  // removing an agent from the team drops it from squads
  core.removeAgent(T, "rev");
  assert.deepEqual(core.squad(T, "eval").members, []);
  // dissolve: gone from lists and context, kept in history
  core.dissolveSquad(T, "review");
  assert.equal(core.squads(T).length, 1);
  assert.equal(core.squads(T, true).length, 2);
  assert.doesNotMatch(core.briefing(core.agent(T, "impl")!), /squad/i);
  assert.match(core.unread(T, "impl").at(-1)!.body, /dissolved squad "review"/);
  assert.ok(acts(core, T).some((r: any) => /dissolved squad "review"/.test(r.text)));
  core.deleteTeam(T);
  assert.equal(core.db.prepare("SELECT COUNT(*) n FROM squads").get().n, 0);
});

test("lead: squad actions are labeled via the lead and show in brief and squads", () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  assert.match(run("squads").hint, /No squads yet/);
  assert.match(run("squad_create", { name: "eval", responsibility: "evals", members: ["impl"], captain: "planner" }), /created squad "eval": .*captain planner/);
  const note = core.unread(T, "impl").at(-1)!;
  assert.equal(core.senderLabel(note as any), 'the user (via their lead; reply to "human")');
  assert.match(run("squad_update", { squad: "eval", captain: "" }), /^squad "eval": [^,]*, [^,]*$/);
  const b = run("squads");
  assert.equal(b.squads[0].captain, "(none)");
  assert.match(run("brief").teams[0].squads[0], /^eval: /);
  assert.equal(run("squad_dissolve", { squad: "eval" }), "dissolved");
  assert.equal(core.squads(T).length, 0);
});

test("leads per team: own approval, routing, and a tool scoped to the lead's team", () => {
  const { core, T } = setup();
  core.leadBatchMs = 0;
  const jobs = new Jobs(core);
  const O = core.createTeam("Other", ["/other"]).id;
  core.register({ team: O, name: "solo", role: "implementer", runtime: "claude", cwd: "/other", session_id: "s-solo" });
  const C = core.createTeam("Third", ["/third"]).id;
  core.register({ team: C, name: "c1", role: "planner", runtime: "claude", cwd: "/third", session_id: "s-c1" });
  // the original lead (no team) covers every team; a lead set up with a team's code leads only that team
  const wide = core.approveLead(core.registerLead({ name: "lead", runtime: "codex", cwd: "/", session_id: "s-wide" }).id);
  assert.equal(wide.team, null);
  const a = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-la", code: core.newLeadCode("Bench") });
  assert.equal(a.status, "approved"); assert.equal(a.team, T);
  const b = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-lb", code: core.newLeadCode(O) });
  assert.equal(core.lead(wide.id)!.status, "approved", "a team's lead doesn't replace the gang-wide one");
  assert.equal(core.leadFor(T)!.id, a.id); assert.equal(core.leadFor(O)!.id, b.id); assert.equal(core.leadFor(C)!.id, wide.id);
  assert.deepEqual(core.leadTeams(core.lead(wide.id)!), [C]);
  // a second lead for Bench replaces only Bench's
  const a2 = core.registerLead({ name: "lead2", runtime: "claude", cwd: "/", session_id: "s-la2", code: core.newLeadCode(T) });
  assert.equal(core.lead(a.id)!.status, "revoked"); assert.equal(core.lead(b.id)!.status, "approved");
  // what agents tell the user goes to their own team's lead
  core.send(T, "impl", "human", "bench result", "msg");
  core.send(O, "solo", "human", "other result", "msg");
  assert.match(core.followupText(a2.id, false) ?? "", /bench result/); assert.doesNotMatch(core.followupText(a2.id, false) ?? "", /other result/);
  assert.match(core.followupText(b.id, false) ?? "", /other result/);
  assert.equal(core.followupText(wide.id, false), null);
  // the per-message notice and roster only cover the lead's team
  const n = core.leadNotice(core.lead(b.id)!) ?? "";
  assert.match(n, /Other: /); assert.doesNotMatch(n, /Bench: |Third: /);
  // the lead tool: team defaults to its own; others are refused; brief and inbox show only its team
  const deps = { inspectAgent: () => ({ events: [] }), joinPrompt: (p: any) => `join ${p.team} as ${p.name}` };
  const run = (l: any, action: string, x: any = {}) => leadAction(core, jobs, deps, core.lead(l.id)!, action, x);
  assert.match(run(b, "status").leads, /team Other/);
  assert.deepEqual(run(b, "teams").map((t: any) => t.team), ["Other"]);
  assert.throws(() => run(b, "send", { team: "Bench", to: "impl", body: "hi" }), /lead for team "Other" only/);
  assert.throws(() => run(wide, "tasks", { team: "Bench" }), /has its own lead/);
  assert.ok(run(b, "send", { to: "solo", body: "go" }).sent);
  assert.deepEqual(run(b, "brief").teams.map((t: any) => t.team), ["Other"]);
  const inbox = run(b, "inbox", { all: true });
  assert.ok(inbox.some((x: string) => /other result/.test(x))); assert.ok(!inbox.some((x: string) => /bench result/.test(x)));
  const bench = core.db.prepare("SELECT id FROM messages WHERE body='bench result'").get() as any;
  assert.throws(() => run(b, "thread", { id: bench.id }), /another team's lead/);
  assert.throws(() => run(b, "team_create", { name: "X", folders: [] }), /you lead one team/);
});

test("leads per team: re-pasting for another team moves the lead; deleting a team revokes its lead; read stays in its team", () => {
  const { core, T } = setup();
  core.leadBatchMs = 0;
  const jobs = new Jobs(core);
  const O = core.createTeam("Other", ["/other"]).id;
  core.register({ team: O, name: "solo", role: "implementer", runtime: "claude", cwd: "/other", session_id: "s-solo" });
  const a = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-la", code: core.newLeadCode(T) });
  const b = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-lb", code: core.newLeadCode(O) });
  // the same chat pastes a fresh prompt for Other: it now leads Other, and replaces Other's lead
  const moved = core.registerLead({ name: "lead", runtime: "claude", cwd: "/", session_id: "s-la", code: core.newLeadCode(O) });
  assert.equal(moved.id, a.id); assert.equal(moved.team, O); assert.equal(moved.status, "approved");
  assert.equal(core.lead(b.id)!.status, "revoked");
  assert.equal(core.leadFor(T), undefined);
  // read with explicit ids only marks this lead's team's messages
  const benchMsg = core.send(T, "impl", "human", "bench note", "msg").id;
  const otherMsg = core.send(O, "solo", "human", "other note", "msg").id;
  const deps = { inspectAgent: () => ({ events: [] }), joinPrompt: () => "" };
  assert.deepEqual(leadAction(core, jobs, deps, core.lead(a.id)!, "read", { ids: [benchMsg, otherMsg] }), { marked: 1 });
  const readAt = (id: number) => (core.db.prepare("SELECT read_at FROM receipts WHERE message_id=? AND agent='human'").get(id) as any)?.read_at ?? null;
  assert.equal(readAt(benchMsg), null); assert.ok(readAt(otherMsg));
  // deleting a team revokes its lead
  core.deleteTeam(O);
  assert.equal(core.lead(a.id)!.status, "revoked");
});

test("squads: names win over ids, captain can't be named and removed at once, losing a captain is announced", () => {
  const { core, T } = setup();
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo", session_id: "s-rev" });
  const first = core.createSquad(T, { name: "alpha", members: ["impl"] });
  const two = core.createSquad(T, { name: String(first.id), members: ["rev"] }); // a squad named like the other's id
  assert.equal(core.squad(T, String(first.id)).id, two.id, "text finds by name");
  assert.equal(core.squad(T, first.id).id, first.id, "a number finds by id");
  assert.throws(() => core.updateSquad(T, "alpha", { captain: "impl", remove: ["impl"] }), /made captain and removed/);
  core.updateSquad(T, "alpha", { captain: "planner" });
  assert.match(core.briefing(core.agent(T, "planner")!), /bring the squad's work to you, coordinate it/);
  core.removeAgent(T, "planner");
  assert.equal(core.squad(T, "alpha").captain, null);
  assert.match(core.unread(T, "impl").at(-1)!.body, /planner left the team, so squad "alpha" has no captain now/);
});

test("plans: recorded without hand-offs; the lead starts steps; state from tasks and owners; the lead hears what's next", () => {
  const { core, T, l, run } = leadSetup();
  core.approveLead(l.id);
  core.register({ team: T, name: "rev", role: "reviewer", runtime: "claude", cwd: "/repo", session_id: "s-rev" });
  assert.throws(() => run("plan_create", { title: "x", steps: [{ title: "a", owners: ["nobody"] }] }), /no agent "nobody"/);
  assert.throws(() => run("plan_create", { title: "x", steps: [] }), /at least one step/);
  const before = core.db.prepare("SELECT COUNT(*) n FROM messages").get().n;
  assert.match(run("plan_create", { title: "Level 5", goal: "a portal-ready level-5 task", steps: [
    { title: "Freeze the spec", owners: ["planner", "rev"] }, { title: "Build the task", owners: ["impl"], detail: "one runnable task" },
    { title: "Review it", owners: ["rev"] }] }), /recorded plan #\d+ “Level 5” \(3 steps; nothing handed out yet\)/);
  assert.equal(core.db.prepare("SELECT COUNT(*) n FROM messages").get().n, before, "recording a plan sends nothing");
  let v = core.plan(T, "Level 5");
  assert.deepEqual(v.steps.map((s) => s.state), ["pending", "pending", "pending"]);
  assert.match(run("plans")[0], /Level 5: 0\/3 steps done; next: step 1 “Freeze the spec” \(planner, rev\) — not started/);
  // step 1: a task per owner, with the hand-off and the plan context; it wakes them like any assignment
  assert.match(run("plan_step", { plan: "Level 5", step: 1, body: "list both chains and the optimum" }), /started step 1 of “Level 5”: task\(s\) #\d+, #\d+/);
  assert.throws(() => run("plan_step", { plan: "Level 5", step: 1 }), /already started/);
  const note = core.unread(T, "rev").at(-1)!;
  assert.match(note.body, /list both chains and the optimum/); assert.match(note.body, /Part of plan “Level 5” \(a portal-ready level-5 task\): step 1 of 3, shared with planner, rev\. Next: step 2 “Build the task” \(impl\)/);
  assert.match(core.briefing(core.agent(T, "rev")!), /Plans you're part of:\n- “Level 5” \(approved by the user\): you're on step 1 of 3, “Freeze the spec”.*with planner/);
  v = core.plan(T, "Level 5");
  assert.equal(v.steps[0].state, "active"); assert.match(v.steps[0].trail[0].text, /hand-off: list both chains/);
  // a question to the user from an owner flags the step
  core.send(T, "rev", "human", "which optimum definition?", "question");
  v = core.plan(T, "Level 5");
  assert.equal(v.steps[0].state, "needs you"); assert.match(v.steps[0].owners.find((o) => o.name === "rev")!.asks_you![0], /which optimum/);
  core.markRead(T, "human", [core.db.prepare("SELECT MAX(id) m FROM messages").get().m]);
  // one owner done: not finished yet, and the lead hears who it's still with
  const [t1, t2] = v.steps[0].owners.map((o) => o.task!.id);
  const rev = core.agent(T, "rev")!; core.engage(rev); core.inbox(T, "rev");
  core.updateTask(T, "rev", t2, { status: "done", note: "spec frozen" });
  core.stopWait("s-rev", 1, never);
  assert.match(core.followupText(l.id, false) ?? "", /step 1 isn't finished yet \(still with planner\)/);
assert.equal(core.plan(T, "Level 5").steps[0].state, "active");
  // both done: the lead hears the step is done and what's next
  const pl = core.agent(T, "planner")!; core.engage(pl); core.inbox(T, "planner");
  core.updateTask(T, "planner", t1, { status: "review" });
  core.stopWait("s-plan", 1, never);
  assert.match(core.followupText(l.id) ?? "", /step 1 “Freeze the spec” is done \(1\/3\)\. Next in the plan: step 2 “Build the task” \(impl\)/);
  v = core.plan(T, "Level 5");
  assert.equal(v.steps[0].state, "done"); assert.ok(v.steps[0].trail.some((t) => /spec frozen/.test(t.text)));
  // revising replaces only the steps not started; closing it
  run("plan_update", { plan: "Level 5", steps: [{ title: "Build and review", owners: ["impl", "rev"] }], note: "merged review into build" });
  v = core.plan(T, "Level 5");
  assert.deepEqual(v.steps.map((s) => s.title), ["Freeze the spec", "Build and review"]);
  assert.ok(acts(core, T).some((r: any) => /why: merged review into build/.test(r.text)));
  assert.match(run("brief").teams[0].plans[0], /Level 5: 1\/2 steps done/);
  run("plan_update", { plan: "Level 5", status: "done" });
  assert.equal(core.plans(T).length, 0); assert.equal(core.plans(T, true)[0].status, "done");
  assert.throws(() => run("plan_step", { plan: v.id, step: 2 }), /is done/);
});
