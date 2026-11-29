// Regression scenarios replaying what actually went wrong on a live team (messages #26–#53 in the user's hub, Nov 9–10).
// Everything runs through the real hub process, the real MCP shim (posing as Codex / Claude) and the real hook script,
// exactly as the desktop apps run them. Nothing calls Core directly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DatabaseSync } from "node:sqlite";

const CLI = resolve(import.meta.dirname, "../src/cli.ts");
const HOME = mkdtempSync(join(tmpdir(), "gang-scn-"));
const WORK = realpathSync(mkdtempSync(join(tmpdir(), "gang-scn-repo-")));
const PORT = "7795";
const URL = `http://127.0.0.1:${PORT}`;
// The hub renews a Codex on-call wait this long before the hook's deadline (production: 90 s before ~58 min).
// A stand-in for Codex's own log DB (~/.codex/logs_2.sqlite), where a message typed into an open turn shows up.
const CODEX_LOGS = join(HOME, "codex-logs.sqlite");
const env = { ...process.env, GANG_HOME: HOME, GANG_PORT: PORT, GANG_NO_NOTIFY: "1", GANG_RENEW_MARGIN_MS: "500",
  GANG_CODEX_LOGS: CODEX_LOGS, GANG_STEER_POLL_MS: "100", GANG_WATCH_MS: "150", GANG_WATCH_FIRST_MS: "100", GANG_LEAD_BATCH_MS: "200",
  GANG_CLAUDE_SETTINGS: join(HOME, "claude-settings.json"), CODEX_HOME: join(HOME, "codex-home") } as Record<string, string>;
let daemon: ChildProcess;
let codex: Client, claude: Client;
const hooks = new Set<ChildProcess>();
let TEAM = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mcp(name: string) {
  const c = new Client({ name, version: "1.0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-warnings", CLI, "mcp"], cwd: WORK, env }));
  return c;
}
/** Call a gang tool as the Codex agent whose thread id is `sid` (or as the Claude client when sid is null). */
async function as(sid: string | null, name: string, args: object) {
  const c = sid ? codex : claude;
  const r: any = await c.callTool({ name, arguments: args as any, ...(sid ? { _meta: { "x-codex-turn-metadata": { session_id: sid } } } : {}) });
  const text = r.content[0].text;
  if (r.isError) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}
/** Run the real hook script. `waitMs` shrinks the Codex Stop hook's ~1 h window. */
function hook(runtime: string, event: string, payload: object, waitMs = 60_000) {
  return new Promise<{ code: number; out: string; err: string; ms: number }>((res) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, ["--no-warnings", CLI, "hook", runtime, event], { env: { ...env, GANG_CODEX_WAIT_MS: String(waitMs) } });
    hooks.add(p);
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (code) => { hooks.delete(p); res({ code: code ?? -1, out, err, ms: Date.now() - t0 }); });
    p.stdin.end(JSON.stringify({ cwd: WORK, ...payload }));
  });
}
/** A Codex turn ending: returns the hook result once it resolves (or "still waiting" after `within` ms). */
async function stop(sid: string, within: number, waitMs = 60_000) {
  const p = hook("codex", "Stop", { session_id: sid }, waitMs);
  const r = await Promise.race([p, sleep(within).then(() => null)]);
  return { result: r, pending: p };
}
const reason = (r: { out: string } | null) => (r?.out ? JSON.parse(r.out).reason as string : null);
const post = async (path: string, b: object) => (await fetch(URL + path, { method: "POST", body: JSON.stringify({ team: TEAM, ...b }) })).json();
const state = async () => (await fetch(`${URL}/api/state?team=${encodeURIComponent(TEAM)}`)).json();
const status = async (name: string) => (await state()).agents.find((a: any) => a.name === name).status;
const prompt = (sid: string, text: string) => hook("codex", "UserPromptSubmit", { session_id: sid, prompt: text });
const toolUse = (sid: string) => hook("codex", "PostToolUse", { session_id: sid, tool_name: "shell", tool_input: { command: "ls" } });
/** Wait until `name` is on call (its Stop hook is parked on the hub). */
async function onCall(name: string) {
  for (let i = 0; i < 40; i++) { if (await status(name) === "on_call") return; await sleep(50); }
  assert.fail(`${name} never went on call (status ${await status(name)})`);
}
async function drain(sid: string) { await as(sid, "inbox", {}); }
const SIDS: Record<string, string> = { "planner-1": "cx-plan", "impl-1": "cx-impl", "reviewer-1": "cx-rev", "explorer-1": "cx-exp" };
/** End any turn earlier tests left running (the lead stays on call while anyone is mid-turn). */
async function idleAll() {
  for (const a of (await state()).agents) {
    if (a.status !== "working") continue;
    if (SIDS[a.name]) { const { pending } = await stop(SIDS[a.name], 0, 1500); await onCall(a.name); await post("/api/agent/release", { name: a.name }); await pending; }
    else { const p = hook("claude", "Stop", { session_id: "cl-notes" }, 1500); await sleep(150); await post("/api/agent/release", { name: a.name }); await p; }
  }
}

const codexLogs = new DatabaseSync(CODEX_LOGS);
codexLogs.exec(`CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ts_nanos INTEGER NOT NULL, level TEXT NOT NULL,
  target TEXT NOT NULL, feedback_log_body TEXT, thread_id TEXT)`);
/** What Codex logs when you send a message into a thread whose turn is still open (a "steer"). */
function codexSteer(thread: string) {
  codexLogs.prepare("INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id) VALUES (?,?,?,?,?,?)").run(
    Math.floor(Date.now() / 1000), 0, "DEBUG", "codex_core::session::handlers",
    `session_loop{thread_id=${thread}}: Submission thread_id=${thread} submission_id=x operation="turn_input" parent_turn_id=None`, thread);
}

before(async () => {
  // the hub's errors go to hub-stderr.log in the test's temp folder (a crash shows up as ECONNRESET otherwise)
  daemon = spawn(process.execPath, ["--no-warnings", CLI, "daemon"], { env, stdio: ["ignore", "ignore", openSync(join(HOME, "hub-stderr.log"), "a")] });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${URL}/health`)).ok) break; } catch {} await sleep(100); }
  TEAM = (await post("/api/teams/create", { name: "Evals", folders: [WORK] })).id;
  codex = await mcp("codex-mcp-client");
  claude = await mcp("claude-code");
  for (const [sid, name, role] of [["cx-plan", "planner-1", "planner"], ["cx-impl", "impl-1", "implementer"],
    ["cx-rev", "reviewer-1", "reviewer"], ["cx-exp", "explorer-1", "researcher"]])
    await as(sid, "register", { team: "Evals", name, role });
  const r = await as(null, "register", { team: "Evals", name: "notes-1", role: "researcher" });
  await hook("claude", "PostToolUse", { session_id: "cl-notes", tool_name: "mcp__gang__register", tool_input: { name: "notes-1" },
    tool_response: [{ type: "text", text: JSON.stringify(r) }] });
});
after(async () => {
  for (const p of hooks) p.kill();
  await codex?.close(); await claude?.close(); daemon?.kill();
});

test("#40–46: a plain `send` (no kind) to an on-call teammate wakes it", async () => {
  const { pending } = await stop("cx-plan", 0); await onCall("planner-1");
  const s = await as("cx-impl", "send", { to: "planner-1", body: "Prerequisite audit: no Docker daemon, no gcloud CLI, no EVALS_WORLD_IMAGE" });
  assert.match(s.note, /woken/, `sender is told the recipient was woken (got: ${s.note})`);
  const r = await pending;
  assert.match(reason(r)!, /woken by impl-1[\s\S]*Docker daemon/, "planner's Codex thread resumes with impl-1's message");
  await drain("cx-plan");
});

test("#40–46: a burst of messages to a busy teammate is acted on when its turn ends (one wake, not four)", async () => {
  await prompt("cx-plan", "keep planning"); await toolUse("cx-plan");
  assert.equal(await status("planner-1"), "working");
  const notes = [];
  for (const body of ["audit: no docker", "image built: marketplace-smoke:local", "source path: copy.bara.sky", "gh: repo not found"])
    notes.push((await as("cx-impl", "send", { to: "planner-1", body })).note);
  assert.ok(notes.every((n) => /busy|turn ends/.test(n)), `sender told it lands at turn end: ${notes.join(" | ")}`);
  const wakes = (await state()).activity.filter((a: any) => a.kind === "wake_limited");
  assert.equal(wakes.length, 0, "no wake was rate-limited away");
  // planner finishes its turn without having read them → the Stop hook immediately continues it with all four
  const { result } = await stop("cx-plan", 3000);
  assert.ok(result, "Stop hook returned right away instead of going on call");
  assert.match(reason(result)!, /4 unread/);
  await drain("cx-plan");
});

test("…but if the agent already read them during its turn, it just goes back on call (no pointless extra turn)", async () => {
  await prompt("cx-plan", "go"); await toolUse("cx-plan");
  await as("cx-impl", "send", { to: "planner-1", body: "one more thing: the image tag is :local" });
  await drain("cx-plan");
  const { result, pending } = await stop("cx-plan", 400);
  assert.equal(result, null, "still waiting on call");
  await onCall("planner-1");
  await post("/api/wake", { to: "planner-1", reason: "test cleanup" }); await pending; await drain("cx-plan");
});

test("#47/48: explorer's mapping sent while impl was mid-turn is delivered when impl's turn ends", async () => {
  await prompt("cx-impl", "build the image"); await toolUse("cx-impl");
  await as("cx-exp", "send", { to: "impl-1", body: "Read-only mapping: evals dcdf0cce lacks the generic workload adapter" });
  // impl sees a [gang] notice at its next tool call…
  const n = await toolUse("cx-impl");
  assert.match(n.out + n.err, /unread team message/);
  // …and if it doesn't act on it, the turn end resumes it instead of parking it on call
  const { result } = await stop("cx-impl", 3000);
  assert.match(reason(result)!, /workload adapter|1 unread/);
  await drain("cx-impl");
});

test("#50/51: your question to an asleep agent is acted on as soon as you reopen it — no second 'check your inbox' needed", async () => {
  // explorer's on-call window ran out (on_call_hours 0 → no renewal) → asleep
  await post("/api/teams/settings", { settings: { on_call_hours: 0 } });
  const { result: expired } = await stop("cx-exp", 4000, 1500);
  assert.ok(expired && !expired.out, "window ended without a continuation");
  assert.equal(await status("explorer-1"), "asleep");
  await post("/api/teams/settings", { settings: { on_call_hours: 8 } });
  const s = await post("/api/send", { to: "explorer-1", body: "Please do a narrow read-only follow-up on the two live-run unknowns", kind: "question" });
  assert.match(JSON.stringify(s), /asleep|isn't on call|open/i, "you're told it's asleep");
  // you type anything into its Codex thread; it answers that and ends its turn
  await prompt("cx-exp", "hey");
  const { result } = await stop("cx-exp", 3000);
  assert.match(reason(result)!, /narrow read-only follow-up/, "the turn end hands it your question");
  await drain("cx-exp");
});

test("#27/35: a handoff broadcast wakes every other on-call teammate, not the sender; a finding broadcast wakes nobody", async () => {
  // reviewer-1 is mid-turn (it's the one sending); the other three are on call
  const p = (await stop("cx-plan", 0)).pending, i = (await stop("cx-impl", 0)).pending, e = (await stop("cx-exp", 0)).pending;
  for (const a of ["planner-1", "impl-1", "explorer-1"]) await onCall(a);
  await prompt("cx-rev", "post your review");
  await as("cx-rev", "post_finding", { text: "loader leak in dataloader.py" });
  await as("cx-rev", "send", { to: "*", body: "fyi: standup notes are posted", kind: "fyi" });
  await sleep(300);
  for (const a of ["planner-1", "impl-1", "explorer-1"]) assert.equal(await status(a), "on_call", `${a} not woken by a finding/fyi`);
  const h = await as("cx-rev", "send", { to: "*", body: "Review result: [P1] use a runner-supported world image key", kind: "handoff" });
  for (const r of await Promise.all([p, i, e])) assert.match(reason(r)!, /P1/);
  assert.doesNotMatch(h.note, /reviewer-1:/, "the sender isn't woken by its own broadcast");
  // the reviewer's own turn end doesn't bounce back to it either
  const { result, pending } = await stop("cx-rev", 400);
  assert.equal(result, null); await onCall("reviewer-1");
  await post("/api/wake", { to: "reviewer-1", reason: "cleanup" }); await pending;
  for (const sid of ["cx-plan", "cx-impl", "cx-exp", "cx-rev"]) await drain(sid);
  await as(null, "inbox", {}); // notes-1 (Claude) got the handoff too
});

test("a plain fyi to one teammate does not wake it", async () => {
  const { pending } = await stop("cx-plan", 0); await onCall("planner-1");
  await as("cx-impl", "send", { to: "planner-1", body: "lint is clean", kind: "fyi" });
  await sleep(300);
  assert.equal(await status("planner-1"), "on_call");
  await post("/api/wake", { to: "planner-1", reason: "cleanup" }); await pending; await drain("cx-plan");
});

test("'agents fall asleep after ~1 h': Codex on-call is renewed with a one-line turn, then a real message still wakes it", async () => {
  // hook window 1.5 s stands in for Codex's ~1 h; the hub renews 0.5 s before it ends
  const before = (await state()).agents.find((a: any) => a.name === "impl-1").auto_turns;
  const first = await stop("cx-impl", 4000, 1500);
  assert.match(reason(first.result)!, /on-call renewal/, "renewed instead of falling asleep");
  assert.ok(first.result!.ms < 1500, "renewed before the hook's own deadline");
  // the agent replies "on call" and its turn ends again → back on call
  const second = await stop("cx-impl", 0, 1500);
  await onCall("impl-1");
  await as("cx-plan", "send", { to: "impl-1", body: "Assigned you task #5: run the live marketplace workload" });
  assert.match(reason(await second.pending)!, /task #5/);
  const after = (await state()).agents.find((a: any) => a.name === "impl-1").auto_turns;
  assert.equal(after, before + 1, "renewals don't use up the autonomy budget; only the real wake counts");
  await drain("cx-impl");
});

test("renewals stop after on_call_hours since the last real turn (renewals don't extend it)", async () => {
  await post("/api/teams/settings", { settings: { on_call_hours: 2.5 / 3600 } }); // 2.5 s
  await prompt("cx-rev", "review"); // a real turn starts the window
  let renewals = 0, last: any;
  for (let k = 0; k < 6; k++) {
    last = (await stop("cx-rev", 4000, 1500)).result;
    if (!reason(last)) break;
    renewals++;
  }
  assert.ok(renewals >= 1 && renewals <= 3, `renewed ${renewals}x within the window, then stopped`);
  assert.equal(await status("reviewer-1"), "asleep");
  await post("/api/teams/settings", { settings: { on_call_hours: 8 } });
});

test("no renewals while the team is paused, or when you switched the agent's on-call off", async () => {
  await post("/api/agent/wakeable", { name: "explorer-1", on: false });
  const off = await stop("cx-exp", 4000, 1500);
  assert.ok(off.result && !off.result.out, "on-call off: the turn just ends");
  assert.equal(await status("explorer-1"), "idle");
  await post("/api/agent/wakeable", { name: "explorer-1", on: true });
  await post("/api/teams/settings", { settings: { paused: true } });
  const paused = await stop("cx-exp", 4000, 1500);
  assert.ok(paused.result && !paused.result.out);
  await post("/api/teams/settings", { settings: { paused: false } });
});

test("Claude agents are never sent renewals (their wake-up hook isn't cut off)", async () => {
  const p = hook("claude", "Stop", { session_id: "cl-notes" }, 1500);
  const r = await Promise.race([p, sleep(2500).then(() => null)]);
  assert.equal(r, null, "still waiting after Codex's window would have ended");
  await as("cx-plan", "send", { to: "notes-1", body: "please summarize decision #2" });
  const done = await p;
  assert.equal(done.code, 2);
  assert.match(done.err, /summarize decision #2/);
});

test("a message that hits the wake limit isn't silently dropped: you're told, and the agent still sees it", async () => {
  await post("/api/teams/settings", { settings: { wake_limit_per_agent: 1 } });
  const { pending } = await stop("cx-rev", 0); await onCall("reviewer-1");
  await as("cx-impl", "send", { to: "reviewer-1", body: "first: fixed your P1" });
  await pending; await drain("cx-rev");
  await prompt("cx-rev", "x"); await toolUse("cx-rev");
  const s = await as("cx-impl", "send", { to: "reviewer-1", body: "second: also fixed the P2" });
  assert.match(s.note, /limit|held|not woken/i, `sender is told (got: ${s.note})`);
  const st = await state();
  const mine = JSON.stringify(st.messages.filter((m: any) => m.to_agent === "human"));
  assert.match(mine, /reviewer-1 has had 1 wakes[\s\S]*next tool call/, "you get an inbox note naming who was held");
  const n = await toolUse("cx-rev");
  assert.match(n.out + n.err, /also fixed the P2/, "reviewer-1 still sees the message at its next tool call");
  await drain("cx-rev");
  await post("/api/teams/settings", { settings: { wake_limit_per_agent: 12 } });
});

// ---------- the lead following through on what it delegated ----------
let LEAD = "";
async function leadDo(args: object) { return as("cx-lead", "lead", args); }
async function setupLead() {
  if (LEAD) return;
  const reg = await leadDo({ action: "register", name: "lead" });
  LEAD = reg.lead_id;
  await post("/api/lead/approve", { id: LEAD });
  await leadDo({ action: "brief" });
}
const leadStop = (within: number, waitMs = 60_000) => stop("cx-lead", within, waitMs);

test("lead (15:36, #64–67): it delegates, impl-1 reports back to someone else, and the lead is woken with the result", async () => {
  await setupLead();
  await prompt("cx-lead", "ask impl-1 to finish the read-only portal check now that I've logged in");
  const imp = await stop("cx-impl", 0); await onCall("impl-1");
  await leadDo({ action: "send", team: "Evals", to: "impl-1", kind: "question", body: "The user saved the portal login; please finish the read-only portal check." });
  await imp.pending;
  // the lead ends its turn while impl-1 works: it waits for the result instead of going idle
  const l = await leadStop(400);
  assert.equal(l.result, null, "lead stays on call while its delegation is open (even with wake-on-needs off)");
  // impl-1 works, replies to planner-1 (not the lead) and posts a finding, then ends its turn
  await toolUse("cx-impl"); await drain("cx-impl");
  await as("cx-impl", "post_finding", { text: "Authenticated portal check: evals@main resolves dcdf0cce; marketplace suite not exported" });
  await as("cx-impl", "send", { to: "planner-1", kind: "answer", body: "Portal check complete, see finding" });
  const back = await stop("cx-impl", 0); await onCall("impl-1");
  const r = await l.pending;
  const text = reason(r)!;
  assert.match(text, /impl-1/);
  assert.match(text, /marketplace suite not exported/, "the lead gets what impl-1 produced");
  assert.match(text, /next step/i, "and is asked to decide what's next");
  await post("/api/wake", { to: "impl-1", reason: "cleanup" }); await back.pending; await drain("cx-impl"); await drain("cx-plan");
});

test("lead: if the delegate already finished before the lead's turn ended, the lead continues immediately", async () => {
  await setupLead();
  await prompt("cx-lead", "ask explorer-1 to list the suites");
  await leadDo({ action: "send", team: "Evals", to: "explorer-1", kind: "question", body: "List the suites portal exposes for evals@main." });
  await prompt("cx-exp", "(woken)"); await toolUse("cx-exp"); await drain("cx-exp");
  await as("cx-exp", "send", { to: "human", body: "Suites: core, social, marketplace(missing)" });
  const e = await stop("cx-exp", 0); await onCall("explorer-1");
  const l = await leadStop(3000);
  assert.ok(l.result, "lead's Stop hook returned right away");
  assert.match(reason(l.result)!, /marketplace\(missing\)/);
  await post("/api/wake", { to: "explorer-1", reason: "cleanup" }); await e.pending; await drain("cx-exp");
});

test("lead: a delegate's turn that ends before it even saw the request doesn't count as done", async () => {
  await setupLead();
  await prompt("cx-plan", "planning"); await toolUse("cx-plan");          // planner busy with something else
  await leadDo({ action: "send", team: "Evals", to: "planner-1", body: "Re-plan task #5 around the portal gate." });
  await prompt("cx-lead", "ok");
  const l = await leadStop(0);
  const first = await stop("cx-plan", 3000);                              // turn end delivers the request…
  assert.match(reason(first.result)!, /Re-plan task #5/);
  await sleep(300);
  assert.equal(await Promise.race([l.pending.then(() => "woke"), sleep(10).then(() => "waiting")]), "waiting", "…which isn't a result yet");
  await toolUse("cx-plan"); await drain("cx-plan");
  await as("cx-plan", "task_update", { id: 1, note: "re-planned around the portal gate" }).catch(() => {});
  await as("cx-plan", "send", { to: "human", body: "Re-planned: #5 now waits on portal export" });
  await sleep(200);
  assert.equal(await Promise.race([l.pending.then(() => "woke"), sleep(10).then(() => "waiting")]), "waiting",
    "a message to the user mid-turn doesn't wake the lead early; it hears once, when the delegate is done");
  const done = await stop("cx-plan", 0); await onCall("planner-1");
  const got = reason(await l.pending)!;
  assert.match(got, /Follow-up[\s\S]*to the user: Re-planned: #5 now waits on portal export/);
  await post("/api/wake", { to: "planner-1", reason: "cleanup" }); await done.pending; await drain("cx-plan");
});

test("lead: with nothing delegated (and wake-on-needs off) its turn just ends, so you can keep typing to it", async () => {
  await setupLead();
  await idleAll();
  await leadDo({ action: "brief" }); // nothing left over from earlier tests
  await prompt("cx-lead", "what's up?");
  const l = await leadStop(3000);
  assert.ok(l.result && !l.result.out, "not parked on call");
});

test("lead: if its wait ran out, the result is waiting for it the next time you talk to it", async () => {
  await setupLead();
  await prompt("cx-lead", "ask reviewer-1 for a risk check");
  await leadDo({ action: "send", team: "Evals", to: "reviewer-1", kind: "question", body: "Risk check on porting marketplace to evals?" });
  const l = await leadStop(4000, 900);                                    // the lead's on-call window ends first
  assert.ok(l.result && !l.result.out);
  await prompt("cx-rev", "(woken)"); await toolUse("cx-rev"); await drain("cx-rev");
  await as("cx-rev", "post_finding", { text: "Risk: evals lacks the workload adapter; port needs contract changes" });
  const rv = await stop("cx-rev", 0); await onCall("reviewer-1");
  const n = await prompt("cx-lead", "anything new?");
  assert.match(n.out, /reviewer-1[\s\S]*(finished|done|reported)/i, "the notice says the delegated work came back");
  const b = await leadDo({ action: "brief" });
  assert.match(JSON.stringify(b), /workload adapter; port needs contract changes/);
  await post("/api/wake", { to: "reviewer-1", reason: "cleanup" }); await rv.pending; await drain("cx-rev");
});

// ---------- Nov 16: the lead heard "finished" too early, then never heard the real finish ----------
const leadWoke = (p: Promise<any>, ms = 300) => Promise.race([p.then(() => "woke"), sleep(ms).then(() => "waiting")]);
async function freshLeadTurn(text: string) { await leadDo({ action: "brief" }); await prompt("cx-lead", text); }

test("Nov 16 13:37–14:19: planner asks a teammate mid-task → lead keeps waiting; planner marks the task done → lead hears", async () => {
  await setupLead();
  await freshLeadTurn("have planner design the buyer-led protocol");
  const t = await leadDo({ action: "task_add", team: "Evals", owner: "planner-1", title: "Design buyer-led protocol revision",
    body: "Use researcher findings on job 107." });
  const l = await leadStop(0);
  // 13:41 — planner works, asks a teammate for input and ends its turn (it is NOT done)
  await prompt("cx-plan", "(woken)"); await toolUse("cx-plan"); await drain("cx-plan");
  await as("cx-plan", "send", { to: "explorer-1", kind: "question", body: "Please send me your job-107 chronology findings" });
  const p1 = await stop("cx-plan", 0); await onCall("planner-1");
  assert.equal(await leadWoke(l.pending), "waiting", "a turn that ends waiting on a teammate isn't 'finished'");
  // explorer answers → planner is woken, finishes, marks the task done (14:14)
  await prompt("cx-exp", "(woken)"); await toolUse("cx-exp"); await drain("cx-exp");
  await as("cx-exp", "send", { to: "planner-1", kind: "answer", body: "Sellers initiated before buyer contact at 3 points" });
  await p1.pending; await toolUse("cx-plan"); await drain("cx-plan");
  assert.equal(await leadWoke(l.pending), "waiting", "nothing reaches the lead mid-turn");
  await as("cx-plan", "task_update", { id: t.id, status: "done", note: "Buyer-led protocol: buyer posts need first; sellers respond only after" });
  const ex = await stop("cx-exp", 0);
  const p2 = await stop("cx-plan", 0);
  const text = reason(await l.pending)!;
  assert.match(text, new RegExp(`task #${t.id}[^\\n]*done`), "the lead is told the task is done");
  assert.match(text, /buyer posts need first/);
  await onCall("planner-1"); await onCall("explorer-1");
  for (const [n, s, p] of [["planner-1", "cx-plan", p2.pending], ["explorer-1", "cx-exp", ex.pending]] as const) {
    await post("/api/wake", { to: n, reason: "cleanup" }); await p; await drain(s);
  }
});

test("reviewer-1 'Task #8 is queued': an ack isn't a result; after one reminder it can wait quietly, and the lead hears when it's done", async () => {
  await setupLead();
  await freshLeadTurn("queue a review");
  const t = await leadDo({ action: "task_add", team: "Evals", owner: "reviewer-1", title: "Review evals marketplace port" });
  const l = await leadStop(0);
  await prompt("cx-rev", "(woken)"); await toolUse("cx-rev"); await drain("cx-rev");
  await as("cx-rev", "send", { to: "planner-1", body: "Task is queued behind impl-1's port", kind: "fyi" });
  // turn ends with no result and no one to wait on → gang asks it once to report
  const n = await stop("cx-rev", 3000);
  assert.match(reason(n.result)!, new RegExp(`task #${t.id}[\\s\\S]*(done|blocked|waiting)`), "reminded once");
  assert.equal(await leadWoke(l.pending), "waiting");
  // it's genuinely waiting, so it just ends its turn again → no second reminder, lead still waiting
  const q = await stop("cx-rev", 400);
  assert.equal(q.result, null, "no reminder loop: back on call");
  await onCall("reviewer-1");
  assert.equal(await leadWoke(l.pending), "waiting");
  // later: the review happens and the task is marked done
  await as("cx-plan", "send", { to: "reviewer-1", kind: "handoff", body: "Port ready for review" });
  await q.pending; await toolUse("cx-rev"); await drain("cx-rev");
  await as("cx-rev", "task_update", { id: t.id, status: "done", note: "No findings" });
  const end = await stop("cx-rev", 0);
  assert.match(reason(await l.pending)!, /No findings/);
  await onCall("reviewer-1"); await post("/api/wake", { to: "reviewer-1", reason: "cleanup" }); await end.pending; await drain("cx-rev");
});

test("an agent that does the work but tells nobody is asked once to report, and the lead gets that report", async () => {
  await setupLead();
  await freshLeadTurn("ask impl-1 a thing");
  await leadDo({ action: "send", team: "Evals", to: "impl-1", kind: "question", body: "Is the seller required-tool list correct after PR 524?" });
  const l = await leadStop(0);
  await prompt("cx-impl", "(woken)"); await toolUse("cx-impl"); await drain("cx-impl");
  const n = await stop("cx-impl", 3000);                               // ends its turn having said nothing
  assert.match(reason(n.result)!, /seller required-tool list[\s\S]*(send the user|report)/i, "asked to report back");
  assert.equal(await leadWoke(l.pending), "waiting");
  await toolUse("cx-impl");
  await as("cx-impl", "send", { to: "human", kind: "answer", body: "Correct now: sellers no longer require marketplace__search_businesses" });
  const s = await stop("cx-impl", 0);
  assert.match(reason(await l.pending)!, /no longer require marketplace__search_businesses/);
  await onCall("impl-1"); await post("/api/wake", { to: "impl-1", reason: "cleanup" }); await s.pending; await drain("cx-impl");
});

test("…and if it still says nothing after the reminder, the lead hears that instead of waiting forever", async () => {
  await setupLead();
  await freshLeadTurn("ask explorer-1 a thing");
  await leadDo({ action: "send", team: "Evals", to: "explorer-1", kind: "question", body: "Which suites does portal list?" });
  const l = await leadStop(0);
  await prompt("cx-exp", "(woken)"); await toolUse("cx-exp"); await drain("cx-exp");
  await stop("cx-exp", 3000);                                           // reminder
  const s = await stop("cx-exp", 0);                                    // silent again
  assert.match(reason(await l.pending)!, /explorer-1[\s\S]*(nothing|no report)/i);
  await onCall("explorer-1"); await post("/api/wake", { to: "explorer-1", reason: "cleanup" }); await s.pending; await drain("cx-exp");
});

test("a delegate waiting on its own job isn't nagged; the lead hears after the job ends and it reports", async () => {
  await setupLead();
  await freshLeadTurn("run the smoke");
  await leadDo({ action: "send", team: "Evals", to: "impl-1", body: "Run the local smoke and tell me the result." });
  const l = await leadStop(0);
  await prompt("cx-impl", "(woken)"); await toolUse("cx-impl"); await drain("cx-impl");
  await as("cx-impl", "job_start", { cmd: "sleep 1; echo smoke ok", name: "smoke" });
  const w = await stop("cx-impl", 400);
  assert.equal(w.result, null, "no reminder while its job runs");
  const woke = reason(await w.pending)!;                                // job end wakes impl-1
  assert.match(woke, /smoke/);
  await toolUse("cx-impl"); await drain("cx-impl");
  await as("cx-impl", "send", { to: "human", body: "Smoke passed (smoke ok)." });
  const s = await stop("cx-impl", 0);
  assert.match(reason(await l.pending)!, /Smoke passed/);
  await onCall("impl-1"); await post("/api/wake", { to: "impl-1", reason: "cleanup" }); await s.pending; await drain("cx-impl");
});

test("Nov 16 13:37 bug: re-asking an agent with a days-old open follow-up still keeps the lead waiting", async () => {
  await setupLead();
  await freshLeadTurn("old ask");
  await leadDo({ action: "send", team: "Evals", to: "planner-1", body: "Confirm status of the protocol work" });
  // that follow-up is now 3 days old
  const { execSync } = await import("node:child_process");
  execSync(`sqlite3 ${HOME}/gang.db "UPDATE followups SET created=created-259200000, touched=touched-259200000 WHERE agent='planner-1' AND ready_at IS NULL"`);
  await prompt("cx-lead", "ask planner again");
  await leadDo({ action: "send", team: "Evals", to: "planner-1", kind: "question", body: "Please design task #16's buyer-led revision" });
  const l = await leadStop(400);
  assert.equal(l.result, null, "lead waits on the re-ask");
  await prompt("cx-plan", "(woken)"); await toolUse("cx-plan"); await drain("cx-plan");
  await as("cx-plan", "send", { to: "human", body: "Buyer-led revision designed" });
  const s = await stop("cx-plan", 0);
  assert.match(reason(await l.pending)!, /Buyer-led revision designed/);
  await onCall("planner-1"); await post("/api/wake", { to: "planner-1", reason: "cleanup" }); await s.pending; await drain("cx-plan");
});

test("the lead's on-call is renewed while it waits on delegated work, and you can release it to type", async () => {
  await setupLead();
  await freshLeadTurn("delegate something long");
  await leadDo({ action: "send", team: "Evals", to: "reviewer-1", body: "Full review of PR 524, take your time" });
  const r = await leadStop(4000, 1500);
  assert.match(reason(r.result)!, /renewal[\s\S]*reviewer-1/, "renewed (not dropped) while waiting on reviewer-1");
  const again = await leadStop(0, 1500);
  await sleep(200);
  assert.equal((await state()).leads.find((x: any) => x.id === LEAD).waiting, true);
  const rel = await post("/api/lead/release", { id: LEAD });
  assert.equal(rel.ok, true);
  const out = await again.pending;
  assert.ok(!out.out, "released: the lead's turn ends so you can type");
  // nothing delegated → no renewal, the turn just ends
  await prompt("cx-rev", "(woken)"); await toolUse("cx-rev"); await drain("cx-rev");
  await as("cx-rev", "send", { to: "human", body: "Review done: no findings" });
  const s = await stop("cx-rev", 0); await onCall("reviewer-1");
  await idleAll();
  await leadDo({ action: "brief" });
  const idle = await leadStop(4000, 1500);
  assert.ok(idle.result && !idle.result.out, "nothing out → no renewal");
  await post("/api/wake", { to: "reviewer-1", reason: "cleanup" }); await s.pending; await drain("cx-rev");
});

test("an agent blocked on you mid-task reaches the lead as an update, and the task stays followed until it's done", async () => {
  await setupLead();
  await freshLeadTurn("wire the deployment");
  const t = await leadDo({ action: "task_add", team: "Evals", owner: "explorer-1", title: "Wire pinned deployment submodule" });
  const l = await leadStop(0);
  await prompt("cx-exp", "(woken)"); await toolUse("cx-exp"); await drain("cx-exp");
  await as("cx-exp", "send", { to: "human", body: "Blocked: I need access to social-harness/deployment" });
  const s1 = await stop("cx-exp", 0);
  const up = reason(await l.pending)!;
  assert.match(up, /update \(not finished yet\)[\s\S]*need access to social-harness\/deployment/);
  await onCall("explorer-1");
  // the lead sorts it out and waits again; the eventual "done" still reaches it
  await prompt("cx-lead", "access granted");
  const l2 = await leadStop(400);
  assert.equal(l2.result, null, "still waiting on the task");
  await post("/api/wake", { to: "explorer-1", reason: "access granted" }); await s1.pending; await toolUse("cx-exp"); await drain("cx-exp");
  await as("cx-exp", "task_update", { id: t.id, status: "done", note: "Submodule initialized at 730e70" });
  const s2 = await stop("cx-exp", 0);
  assert.match(reason(await l2.pending)!, /Submodule initialized at 730e70/);
  await onCall("explorer-1"); await post("/api/wake", { to: "explorer-1", reason: "cleanup" }); await s2.pending; await drain("cx-exp");
});

test("Nov 16 portal-1: reopening a Claude session (no turn) doesn't leave it showing as working forever", async () => {
  // The Claude desktop app fires SessionStart when you open/resume a chat, even if you never send anything.
  await hook("claude", "SessionStart", { session_id: "cl-notes", source: "resume" });
  assert.notEqual(await status("notes-1"), "working", "opening the chat is not a turn");
  // A compaction happens mid-turn, so the agent really is still working then.
  await hook("claude", "UserPromptSubmit", { session_id: "cl-notes", prompt: "go" });
  await hook("claude", "SessionStart", { session_id: "cl-notes", source: "compact" });
  assert.equal(await status("notes-1"), "working");
  // and a real turn after a resume still shows as working
  await hook("claude", "SessionStart", { session_id: "cl-notes", source: "resume" });
  await hook("claude", "UserPromptSubmit", { session_id: "cl-notes", prompt: "go" });
  assert.equal(await status("notes-1"), "working");
});

test("Nov 16 22:54 & 22:58: typing into the lead or an agent while it's on call doesn't sit at \"Thinking\"", async () => {
  // agent on call → you type → Codex steers it into the parked turn; the turn must go on so the model reads it
  const { pending } = await stop("cx-exp", 0); await onCall("explorer-1");
  codexSteer("cx-exp");
  const r = await Promise.race([pending, sleep(3000).then(() => null)]);
  assert.ok(r, "the parked turn was released within seconds");
  assert.match(reason(r)!, /user just sent you a message/);
  assert.equal(await status("explorer-1"), "working");
  // the lead waiting on delegated work: same thing (this is the 22:58 moltzap message)
  await setupLead();
  await freshLeadTurn("delegate something");
  await leadDo({ action: "send", team: "Evals", to: "impl-1", body: "Investigate the seller wake path" });
  const l = await leadStop(300);
  assert.equal(l.result, null, "the lead is parked waiting on impl-1");
  codexSteer("cx-lead");
  const lr = await Promise.race([l.pending, sleep(3000).then(() => null)]);
  assert.match(reason(lr)!, /user just sent you a message/, "the lead's turn goes on with your message");
  // input to a chat that isn't parked (mid-turn steer, normal Codex behavior) is left alone
  await prompt("cx-rev", "do a thing");
  codexSteer("cx-rev"); await sleep(400);
  assert.equal(await status("reviewer-1"), "working");
  const s2 = await stop("cx-rev", 300);
  assert.equal(s2.result, null, "an old steer doesn't release a later on-call wait");
  await post("/api/wake", { to: "reviewer-1", reason: "cleanup" }); await s2.pending; await drain("cx-rev");
  await post("/api/lead/release", { id: LEAD });
});

test("Nov 17: agents that run out of usage show up as needing you, through the real hooks and the hub's watcher", async () => {
  // Claude: the turn dies on the limit → Claude Code fires StopFailure instead of Stop
  await hook("claude", "UserPromptSubmit", { session_id: "cl-notes", prompt: "summarize" });
  await hook("claude", "StopFailure", { session_id: "cl-notes", error: "rate_limit", error_details: "You've hit your limit · resets 3pm (America/Los_Angeles)" });
  let st = await state();
  assert.equal(st.agents.find((a: any) => a.name === "notes-1").status, "asleep", "not stuck on working");
  assert.ok(st.needs.limited.some((x: any) => x.agent === "notes-1"));
  // Codex: no hook fires; the hub reads it from the transcript
  const rollout = join(HOME, "rollout-exp.jsonl");
  writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started" } }) + "\n");
  await hook("codex", "PostToolUse", { session_id: "cx-exp", tool_name: "shell", tool_input: { command: "ls" }, transcript_path: rollout });
  await sleep(400);
  appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete",
    error: { message: "You’ve hit your usage limit. … try again at 1:31 AM.", codex_error_info: "usage_limit_exceeded" } } }) + "\n");
  for (let i = 0; i < 30 && !(await state()).needs.limited.some((x: any) => x.agent === "explorer-1"); i++) await sleep(100);
  st = await state();
  assert.ok(st.needs.limited.some((x: any) => x.agent === "explorer-1"), "the watcher spotted explorer-1's limit");
  const s = await as("cx-plan", "send", { to: "explorer-1", body: "can you check the gateway?" });
  assert.match(s.note, /out of usage until/, "the sender learns why it won't act");
  // you type "continue" in each chat → both are back
  await hook("claude", "UserPromptSubmit", { session_id: "cl-notes", prompt: "continue" });
  await prompt("cx-exp", "continue");
  st = await state();
  assert.equal(st.needs.limited.length, 0);
  const stats = await (await fetch(`${URL}/api/stats`)).json();
  assert.ok(stats.days[0].nudge_kinds.continue >= 2, "your two “continue”s are counted as stepping in");
  await drain("cx-exp"); await as(null, "inbox", {});
});

test("Nov 21 job 179: an agent's “still running” update doesn't end the lead's interest — its “job is done” 80 s later reaches the lead", async () => {
  await setupLead(); await idleAll();
  await freshLeadTurn("have explorer watch job 179");
  await leadDo({ action: "send", team: "Evals", to: "explorer-1", body: "Job 179 is running; tell the user when it finishes and how it went." });
  const l1 = await leadStop(300);
  assert.equal(l1.result, null, "the lead waits on explorer-1");
  await prompt("cx-exp", "(woken)"); await toolUse("cx-exp"); await drain("cx-exp");
  await as("cx-exp", "send", { to: "human", body: "Status on job 179: still running; I'm waiting on completion." });
  const s1 = await stop("cx-exp", 300);
  const first = await l1.pending;
  assert.match(reason(first)!, /still running/, "the lead hears the interim");
  // 17:56:52 — explorer-1 is still going (its turn continues) and reports the result
  await as("cx-exp", "send", { to: "human", body: "Job 179 is done and matches expectations.", kind: "answer" });
  const l2 = await leadStop(3000);
  assert.match(reason(l2.result)!, /explorer-1 \(team Evals\) told the user:[\s\S]*Job 179 is done/, "…and the result, without the user relaying it");
  await post("/api/wake", { to: "explorer-1", reason: "cleanup" }); await s1.pending; await drain("cx-exp");
});

test("Nov 22 17:29: work the lead never handed out (a teammate's handoff) still reaches the lead when the agent tells the user", async () => {
  await setupLead(); await idleAll();
  await freshLeadTurn("what's everyone up to");
  // planner-1 handed explorer-1 a comparison; explorer-1 is mid-turn on it, so the lead stays on call
  await prompt("cx-exp", "(woken by planner-1)"); await toolUse("cx-exp");
  const l = await leadStop(300);
  assert.equal(l.result, null, "the lead stays on call while an agent is working");
  await as("cx-exp", "send", { to: "human", body: "Job 179 vs 178: the buyer contacted c, a, b and paid c ($16).", kind: "answer" });
  const r = await Promise.race([l.pending, sleep(3000).then(() => null)]);
  assert.match(reason(r)!, /News from your agents[\s\S]*explorer-1[\s\S]*paid c \(\$16\)/, "the lead is woken with it");
  const s = await stop("cx-exp", 300); await post("/api/wake", { to: "explorer-1", reason: "cleanup" }); await s.pending; await drain("cx-exp");
});

test("Nov 22 18:30: when you talk to the lead, it already has what agents told you (content, not a count)", async () => {
  await setupLead(); await idleAll();
  await leadDo({ action: "brief" });
  // the lead isn't listening (its turn ended, or you freed it to type)
  const l = await leadStop(300);
  if (!l.result) { await post("/api/lead/release", { id: LEAD }); await l.pending; }
  await as("cx-rev", "send", { to: "human", body: "Review of #27: one P1, the buyer's timeout has no wake.", kind: "answer" });
  await sleep(400);
  const n = await hook("codex", "UserPromptSubmit", { session_id: "cx-lead", prompt: "what happened?" });
  assert.match(JSON.parse(n.out).hookSpecificOutput.additionalContext, /reviewer-1 \(team Evals\) told the user:[\s\S]*buyer's timeout has no wake/);
});

test("the things you actually typed to keep agents moving (Nov 20–22) are counted as nudges", async () => {
  const { nudgeKind } = await import("../src/limits.ts");
  for (const t of ["share this with my lead", "share your findings with my lead", "yeah researcher 1 finished. can you explain why it turned out the way it did??",
    "did the portal do its task", "check if the agents are done?", "are u waiting for anyone? if not please explain what just happened, i just got left out",
    "share ur findings when youre done", "i think you have a new task.", "check ur gang inbox"])
    assert.ok(nudgeKind(t), t);
  for (const t of ["ok so what from now", "how would they review it without a pr?", "Yes, design #26", "you can just use luna"])
    assert.equal(nudgeKind(t), null, t);
});
