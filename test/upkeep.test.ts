// Usage limits, status that drifted from reality, gang's own health, and how often the user had to step in.
// Cases come from what actually happened on the user's team (Nov 16–17).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.GANG_HOME = mkdtempSync(join(tmpdir(), "gang-upkeep-"));
const DIR = process.env.GANG_HOME;
const { Core } = await import("../src/core.ts");
const { openDb } = await import("../src/db.ts");
const { codexResetAt, claudeResetAt, nudgeKind, rolloutEvents } = await import("../src/limits.ts");
const { Tailer, scanCodexLimits, reconcileStatus } = await import("../src/watch.ts");
const { checkHealth } = await import("../src/health.ts");
const { CLAUDE_ON_CALL_S } = await import("../src/install.ts");

function setup() {
  const notes: string[] = [];
  const core = new Core(openDb(join(DIR, `u${Math.random()}.db`)), { notify: (t, b) => notes.push(`${t}|${b}`), metaReader: () => null });
  const T = core.createTeam("Env", ["/repo"]).id;
  core.register({ team: T, name: "reviewer-1", role: "reviewer", runtime: "codex", cwd: "/repo", session_id: "cx-rev" });
  core.register({ team: T, name: "impl-2", role: "implementer", runtime: "claude", cwd: "/repo", session_id: "cl-impl" });
  return { core, T, notes };
}
const at = (s: string) => new Date(s).getTime();
const rollout = (ts: string, payload: object) => JSON.stringify({ timestamp: ts, type: "event_msg", payload }) + "\n";
const LIMIT_MSG = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 1:31 AM.";

test("reset times: Codex's “try again at 1:31 AM” and Claude's “resets 3pm”", () => {
  const t = at("2026-11-16T15:16:08"); // local time, like impl-1's limit
  const r = new Date(codexResetAt(LIMIT_MSG, t)!);
  assert.equal(r.getDate(), 17, "1:31 AM is the next morning"); assert.equal(r.getHours(), 1); assert.equal(r.getMinutes(), 31);
  assert.equal(new Date(codexResetAt("try again at 11:05 PM", t)!).getDate(), 16, "later the same day");
  assert.equal(codexResetAt("try again in 2 hours", t), t + 2 * 3600_000);
  assert.equal(codexResetAt("something else went wrong", t), null);
  const c = new Date(claudeResetAt("You've hit your limit · resets 3pm (America/Los_Angeles)", at("2026-11-17T10:00:00"))!);
  assert.equal(c.getHours(), 15); assert.equal(c.getDate(), 17);
  assert.equal(new Date(claudeResetAt("5-hour limit reached ∙ resets Nov 20, 9:30am", at("2026-11-17T10:00:00"))!).getDate(), 20);
});

test("Nov 17 00:58: a Codex renewal hits the usage limit → reviewer-1 shows out of usage, the lead stops waiting, you're told once", () => {
  const { core, T, notes } = setup();
  const path = join(DIR, `rollout-${Math.random()}.jsonl`);
  writeFileSync(path, rollout("2026-11-17T08:01:37Z", { type: "task_started" }));
  core.db.prepare("UPDATE agents SET transcript_path=? WHERE name='reviewer-1'").run(path);
  // the lead had handed reviewer-1 a review
  const lead = core.registerLead({ name: "lead", runtime: "codex", cwd: "/repo", session_id: "cx-lead" });
  core.approveLead(lead.id);
  core.via = "lead"; core.send(T, "human", "reviewer-1", "Please re-review PR 524"); core.via = null;
  core.engage(core.agent(T, "reviewer-1")!);
  const tailer = new Tailer();
  scanCodexLimits(core, tailer);
  assert.equal(core.agent(T, "reviewer-1")!.limited_until, null);
  const errAt = new Date(Date.now() - 60_000).toISOString();
  appendFileSync(path, rollout(errAt, { type: "task_complete", last_agent_message: "on call", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }));
  scanCodexLimits(core, tailer);
  const a = core.agent(T, "reviewer-1")!;
  assert.ok(a.limited_until && a.limited_until > Date.now(), "out of usage until 1:31 AM");
  assert.equal(a.status, "asleep");
  assert.match(core.followupText(lead.id)!, /reviewer-1 ran out of usage until .*1:31 AM/, "the lead hears instead of waiting");
  const toUser = core.db.prepare("SELECT body FROM messages WHERE to_agent='human' AND body LIKE '%ran out of usage%'").all() as any[];
  assert.equal(toUser.length, 1);
  assert.ok(notes.some((n) => n.startsWith("gang: out of usage")));
  // a teammate messaging it is told the truth instead of "it'll act when its session next ends a turn"
  const m = core.send(T, "impl-2", "reviewer-1", "can you look at #19?", "question");
  assert.match(m.wake!.note, /out of usage until/);
  // scanning again changes nothing (no second note)
  scanCodexLimits(core, tailer); scanCodexLimits(core, new Tailer()); // even a fresh read (hub restart)
  assert.equal((core.db.prepare("SELECT COUNT(*) n FROM messages WHERE to_agent='human' AND body LIKE '%ran out of usage%'").get() as any).n, 1);
  // when the limit resets, you get one list of chats to resume
  core.db.prepare("UPDATE agents SET limited_until=? WHERE name='reviewer-1'").run(Date.now() - 1000);
  core.limitTick(); core.limitTick();
  const reset = core.db.prepare("SELECT body FROM messages WHERE to_agent='human' AND body LIKE 'Usage has reset%'").all() as any[];
  assert.equal(reset.length, 1);
  assert.match(reset[0].body, /reviewer-1/);
  assert.equal(core.needsYou().limited[0].ready, true, "still listed as needing a resume");
  // you type "continue" → a new turn starts → it's back
  appendFileSync(path, rollout(new Date().toISOString(), { type: "task_started" }));
  scanCodexLimits(core, tailer);
  assert.equal(core.agent(T, "reviewer-1")!.limited_until, null);
  assert.equal(core.needsYou().limited.length, 0);
});

test("old usage-limit errors (more than a day ago) don't raise alarms when the hub first reads a transcript", () => {
  const { core, T } = setup();
  const path = join(DIR, `rollout-old-${Math.random()}.jsonl`);
  writeFileSync(path, rollout(new Date(Date.now() - 3 * 86_400_000).toISOString(), { type: "task_complete", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }));
  core.db.prepare("UPDATE agents SET transcript_path=? WHERE name='reviewer-1'").run(path);
  scanCodexLimits(core, new Tailer());
  assert.equal(core.agent(T, "reviewer-1")!.limited_until, null);
});

test("Claude: a turn that dies on the usage limit (StopFailure) is marked; other API errors at least stop it showing as working", () => {
  const { core, T } = setup();
  core.hookEvent("claude", "UserPromptSubmit", { session_id: "cl-impl", prompt: "go" });
  assert.equal(core.agent(T, "impl-2")!.status, "working");
  core.hookEvent("claude", "StopFailure", { session_id: "cl-impl", error: "overloaded" });
  assert.equal(core.agent(T, "impl-2")!.status, "asleep");
  core.hookEvent("claude", "UserPromptSubmit", { session_id: "cl-impl", prompt: "continue" });
  core.hookEvent("claude", "StopFailure", { session_id: "cl-impl", error: "rate_limit", error_details: "You've hit your limit · resets 3pm (America/Los_Angeles)" });
  const a = core.agent(T, "impl-2")!;
  assert.equal(new Date(a.limited_until!).getHours(), 15);
  core.hookEvent("claude", "UserPromptSubmit", { session_id: "cl-impl", prompt: "continue" });
  assert.equal(core.agent(T, "impl-2")!.limited_until, null, "typing to it clears it");
});

test("status drift: an agent stuck on “working” after its turn ended is corrected; one mid-turn is left alone", () => {
  const { core, T } = setup();
  const done = join(DIR, `claude-${Math.random()}.jsonl`);
  writeFileSync(done, [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" })].join("\n") + "\n");
  const busy = join(DIR, `codex-${Math.random()}.jsonl`);
  writeFileSync(busy, rollout("2026-11-17T08:00:00Z", { type: "task_started" }));
  const old = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(done, old, old); utimesSync(busy, old, old);
  core.db.prepare("UPDATE agents SET transcript_path=?, status='working', last_seen=? WHERE name='impl-2'").run(done, Date.now() - 10 * 60_000);
  core.db.prepare("UPDATE agents SET transcript_path=?, status='working', last_seen=? WHERE name='reviewer-1'").run(busy, Date.now() - 10 * 60_000);
  reconcileStatus(core);
  assert.equal(core.agent(T, "impl-2")!.status, "asleep", "its turn had ended");
  assert.equal(core.agent(T, "reviewer-1")!.status, "working", "a long tool call mid-turn is still working");
  // …unless nothing at all has happened for 45+ minutes and the transcript can't tell us
  core.db.prepare("UPDATE agents SET transcript_path=NULL, last_seen=? WHERE name='reviewer-1'").run(Date.now() - 50 * 60_000);
  reconcileStatus(core);
  assert.equal(core.agent(T, "reviewer-1")!.status, "asleep");
});

test("health: a missing hook timeout or StopFailure hook is reported with the fix; a complete install is clean", () => {
  const { core } = setup();
  core.db.prepare("UPDATE agents SET last_seen=? WHERE runtime='codex'").run(Date.now() - 3 * 86_400_000); // no Codex in use
  const settings = join(DIR, `settings-${Math.random()}.json`);
  process.env.GANG_CLAUDE_SETTINGS = settings;
  process.env.CODEX_HOME = join(DIR, "no-codex");
  const cmd = (e: string) => [{ hooks: [{ type: "command", command: `node /x/gang-gang/src/cli.ts hook claude ${e}`, ...(e === "Stop" ? { async: true, asyncRewake: true } : {}) }] }];
  writeFileSync(settings, JSON.stringify({ hooks: { Stop: cmd("Stop"), PostToolUse: cmd("PostToolUse") } }));
  const keys = checkHealth(core).map((i) => i.key);
  assert.ok(keys.includes("cfg:claude-timeout"), keys.join());
  assert.ok(keys.includes("cfg:claude-stopfailure"));
  const full = { hooks: { Stop: cmd("Stop"), PostToolUse: cmd("PostToolUse"), StopFailure: cmd("StopFailure") } };
  // an older install (8 h) is flagged so `gang init` brings it up to the current window
  full.hooks.Stop[0].hooks[0] = { ...full.hooks.Stop[0].hooks[0], timeout: 28800 } as any;
  writeFileSync(settings, JSON.stringify(full));
  assert.match(checkHealth(core).find((i) => i.key === "cfg:claude-timeout")?.text ?? "", /only 8 h/);
  full.hooks.Stop[0].hooks[0] = { ...full.hooks.Stop[0].hooks[0], timeout: CLAUDE_ON_CALL_S } as any;
  writeFileSync(settings, JSON.stringify(full));
  assert.deepEqual(checkHealth(core).map((i) => i.key), []);
  delete process.env.GANG_CLAUDE_SETTINGS; delete process.env.CODEX_HOME;
});

test("health: a Claude chat that still drops off call at exactly 10 minutes is flagged (it needs reopening)", async () => {
  const { core, T } = setup();
  const realNow = Date.now;
  let cancel: () => void = () => {};
  const t0 = realNow();
  Date.now = () => t0;
  const p = core.stopWait("cl-impl", 8 * 3600_000, (cb) => { cancel = cb; });
  Date.now = () => t0 + 10 * 60_000 + 200; // Claude Code kills the hook at its 10-minute default
  cancel();
  Date.now = realNow;
  assert.equal(await p, null);
  const issue = core.needsYou().issues.find((i) => i.agent === "impl-2");
  assert.match(issue!.fix!, /reopen impl-2's chat/);
  assert.equal(core.agent(T, "impl-2")!.status, "asleep");
});

test("stepping in: your nudges from the logs are recognized, real requests aren't", () => {
  for (const s of ["continue", "Continue.", "check your gang inbox", "please check your gang inbox ", "are you done", "ok i think they both are done?", "yeah i think the planner finished"])
    assert.ok(nudgeKind(s), s);
  for (const s of ["i dont want to ask them again, feel like this is something we can solve. would this repo be relevant?",
    "ok so lets discuss, what is this tradeoff", "[gang] Automatic on-call renewal", "Ok get an agent on that, what does that do"])
    assert.equal(nudgeKind(s), null, s);
  const { core, T } = setup();
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "cx-rev", prompt: "continue" });
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "cx-rev", prompt: "review the buyer-led diff for correctness" });
  core.hookEvent("codex", "UserPromptSubmit", { session_id: "cx-rev", prompt: "[gang] You were woken by impl-2" });
  const today = core.stepInStats(1)[0];
  assert.equal(today.prompts, 2);
  assert.equal(today.nudges, 1);
  assert.deepEqual(today.nudge_kinds, { continue: 1 });
  core.setStatus(core.agent(T, "reviewer-1")!, "asleep");
  core.send(T, "impl-2", "reviewer-1", "please look", "question"); // reviewer-1 isn't on call → not delivered
  assert.equal(core.stepInStats(1)[0].wakes_missed, 1);
});

test("rollout parsing ignores everything but turn starts and usage-limit failures", () => {
  const ev = rolloutEvents([
    rollout("2026-11-17T08:00:00Z", { type: "task_started" }).trim(),
    rollout("2026-11-17T08:01:00Z", { type: "task_complete", last_agent_message: "ok" }).trim(),
    rollout("2026-11-17T08:58:28Z", { type: "task_complete", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }).trim(),
    "{not json",
  ]);
  assert.deepEqual(ev.map((e) => e.kind), ["turn", "limit"]);
});

test("health: a long Codex turn (its start far back in the file) isn't mistaken for a format change", () => {
  const { core } = setup();
  const settings = join(DIR, `settings-ok-${Math.random()}.json`);
  writeFileSync(settings, "{}");
  process.env.GANG_CLAUDE_SETTINGS = settings; process.env.CODEX_HOME = join(DIR, "no-codex-2");
  const path = join(DIR, `long-${Math.random()}.jsonl`);
  let body = rollout(new Date().toISOString(), { type: "task_started" });
  const big = JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "item_completed", text: "x".repeat(5000) } }) + "\n";
  for (let i = 0; i < 200; i++) body += big; // ~1 MB of one turn's output
  writeFileSync(path, body);
  core.db.prepare("UPDATE agents SET transcript_path=?, last_seen=? WHERE name='reviewer-1'").run(path, Date.now());
  assert.ok(!checkHealth(core).some((i) => i.key === "fmt:codex-rollout"));
  writeFileSync(path, "x".repeat(50_000) + "\n"); // a transcript in some other shape
  assert.ok(checkHealth(core).some((i) => i.key === "fmt:codex-rollout"));
  delete process.env.GANG_CLAUDE_SETTINGS; delete process.env.CODEX_HOME;
});

test("the dashboard's script parses (a duplicate name once blanked the whole page)", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
  assert.ok(js.length > 1000);
  assert.doesNotThrow(() => new Function(js));
});

test("Nov 17 15:53 false alarm: a limit from hours ago that the agent has since moved past isn't reported", () => {
  const { core, T } = setup();
  const path = join(DIR, `rollout-past-${Math.random()}.jsonl`);
  const t = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  // the 00:58 renewal hit the limit; at 13:39 you typed "continue"; that turn ran on (start far back, then lots of output)
  writeFileSync(path, rollout(t(400), { type: "task_complete", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }) +
    JSON.stringify({ timestamp: t(20), type: "response_item", payload: { type: "reasoning" } }) + "\n");
  core.db.prepare("UPDATE agents SET transcript_path=? WHERE name='reviewer-1'").run(path);
  scanCodexLimits(core, new Tailer());
  assert.equal(core.agent(T, "reviewer-1")!.limited_until, null, "later output means it moved on");
  // only the error in view, but its hooks have fired since: also moved on
  writeFileSync(path, rollout(t(400), { type: "task_complete", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }));
  core.db.prepare("UPDATE agents SET status='on_call', last_seen=? WHERE name='reviewer-1'").run(Date.now() - 5 * 60_000);
  scanCodexLimits(core, new Tailer());
  assert.equal(core.agent(T, "reviewer-1")!.limited_until, null);
  assert.equal((core.db.prepare("SELECT COUNT(*) n FROM messages WHERE body LIKE '%ran out of usage%'").get() as any).n, 0);
});

test("bookkeeping Codex writes in the same moment as the limit error doesn't count as moving on", () => {
  const ev = rolloutEvents([
    rollout("2026-11-17T08:58:28.334Z", { type: "task_complete", error: { message: LIMIT_MSG, codex_error_info: "usage_limit_exceeded" } }).trim(),
    JSON.stringify({ timestamp: "2026-11-17T08:58:28.400Z", type: "token_usage_record", payload: {} }),
  ]);
  assert.equal(ev.at(-1)!.kind, "limit");
});
