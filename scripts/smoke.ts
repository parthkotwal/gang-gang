// Smoke test against the REAL apps: a real `codex exec` and a real interactive `claude` (in a hidden pseudo-terminal,
// never on your screen) join a throwaway team on a separate hub, hand work across, go on call, get woken by each
// other's replies, and report back. The unit tests fake the apps; this catches an app update that changed
// how hooks, MCP or on-call behave. It uses a little real usage (a few short turns), so run it after app updates:
//
//   npm run smoke            (about 2–5 minutes)
//
// Isolation: its own hub on another port with its own ~/.gang copy in a temp folder, and a temp git repo as the
// team folder. Your real hub, teams and agents are untouched. The apps use your installed gang hooks, which follow
// GANG_PORT to this hub. Claude asks whether to trust the temp repo; the test answers yes for that folder only
// (Claude remembers it in ~/.claude.json, like any folder you trust).
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { recordSmokePass, versionsInDb, smokePassPath } from "../src/versions.ts";
import { DB_PATH } from "../src/paths.ts";

const REPO = resolve(import.meta.dirname, "..");
const PORT = Number(process.env.SMOKE_PORT ?? 7798);
const HUB = `http://127.0.0.1:${PORT}`;
const ROOT = mkdtempSync(join(tmpdir(), "gang-smoke-"));
const DIR = join(ROOT, "repo");
const env = { ...process.env, GANG_PORT: String(PORT), GANG_HOME: join(ROOT, "gang"), GANG_NO_NOTIFY: "1" };
const procs: ChildProcess[] = [];
const killers: (() => void)[] = [];
let reached = false; // main() ran to the end (an early return isn't a pass)
const results: { level: "PASS" | "FAIL" | "INFO"; what: string }[] = [];
const pass = (what: string) => { results.push({ level: "PASS", what }); log(`✓ ${what}`); };
const fail = (what: string) => { results.push({ level: "FAIL", what }); log(`✗ ${what}`); };
const info = (what: string) => { results.push({ level: "INFO", what }); log(`· ${what}`); };
const t0 = Date.now();
const log = (s: string) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(path: string, body?: object): Promise<any> {
  const r = await fetch(HUB + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  return r.json();
}
async function until<T>(what: string, ms: number, f: () => Promise<T | null | undefined | false>): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await f(); if (v) return v; } catch {} await sleep(2000); }
  return null;
}
function run(name: string, cmd: string, args: string[], extraEnv: object = {}) {
  const merged: Record<string, string | undefined> = { ...env, ...extraEnv };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const p = spawn(cmd, args, { cwd: DIR, env: merged as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  const out: string[] = [];
  p.stdout!.on("data", (d) => out.push(String(d))); p.stderr!.on("data", (d) => out.push(String(d)));
  let exited: number | null = null;
  const done = new Promise<number>((r) => p.on("exit", (c) => { exited = Date.now(); r(c ?? -1); }));
  procs.push(p);
  return { p, out, done, exitedAt: () => exited, save: () => writeFileSync(join(ROOT, `${name}.log`), out.join("")) };
}
/** An interactive CLI in a hidden pseudo-terminal (macOS `script`), never on screen. Answers the folder-trust question
 * for the temp repo; any other question it stops at is reported by stuck(). Output goes to <name>.log. */
function tty(name: string, argv: string[], extraEnv: object = {}) {
  const merged: Record<string, string | undefined> = { ...env, ...extraEnv };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const fifo = join(ROOT, `${name}.in`), out = join(ROOT, `${name}.log`);
  execFileSync("mkfifo", [fifo]);
  const fd = openSync(fifo, "r+");              // `script` rejects a FIFO as its input, so `cat` pipes it in
  const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
  const inner = `stty cols 120 rows 40; exec ${argv.map(q).join(" ")}`;
  const p = spawn("sh", ["-c", `cat ${q(fifo)} | script -q /dev/null sh -c ${q(inner)} > ${q(out)} 2>&1`],
    { cwd: DIR, env: merged as NodeJS.ProcessEnv, stdio: "ignore", detached: true });
  let exited = false; p.on("exit", () => { exited = true; });
  const kill = () => { try { process.kill(-p.pid!, "SIGTERM"); } catch {} };
  killers.push(kill);
  const screen = () => { try { return readFileSync(out, "utf8").replace(/\x1b\[[0-9;?<>=]*[a-zA-Z~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[=>()78][0-9A-B]?/g, " ").replace(/\r/g, "\n"); } catch { return ""; } };
  const type = (x: string) => { try { writeSync(fd, x); } catch {} };
  let answered = 0, askedAt = 0;
  const iv = setInterval(() => {
    const s = screen(), fresh = s.slice(answered);
    if (/Yes, I trust this folder/.test(fresh) && /Enter to confirm/.test(fresh)) {
      answered = s.length; askedAt = 0; type("\x1b[B"); setTimeout(() => type("\r"), 400);
    } else if (/Enter to confirm/.test(fresh.slice(-1500))) askedAt ||= Date.now();
    else askedAt = 0;
  }, 700);
  return {
    screen, exited: () => exited,
    /** the question it's waiting on, if one has sat unanswered for 20 s */
    stuck: () => askedAt && Date.now() - askedAt > 20_000 ? screen().slice(answered).trim().split("\n").map((l) => l.trim()).filter(Boolean).slice(-8).join(" / ").slice(0, 300) : "",
    close: () => { clearInterval(iv); type("\x03"); setTimeout(() => { type("\x03"); setTimeout(kill, 1000); }, 500); },
  };
}
// remember which model the CLI accepted, so the next run doesn't spend turns finding it again
const GOOD = join(process.env.HOME!, ".gang", "smoke-codex-model");
const lastGood = () => { try { const m = readFileSync(GOOD, "utf8").trim(); return m ? [m] : []; } catch { return []; } };
/** Models Codex has cached for this account, newest first as Codex lists them. */
function codexModels(): string[] {
  try {
    const c = JSON.parse(readFileSync(join(process.env.CODEX_HOME ?? join(process.env.HOME!, ".codex"), "models_cache.json"), "utf8"));
    const list = c.models ?? c.data ?? c;
    return (Array.isArray(list) ? list : Object.values(list)).map((x: any) => x.slug ?? x.id ?? x.model).filter((x: any) => typeof x === "string" && !/review/.test(x));
  } catch { return []; }
}
const agent = async (team: string, name: string) => ((await api(`/api/state?team=${team}`)).agents ?? []).find((a: any) => a.name === name);

async function main() {
  for (const c of ["claude", "codex"]) {
    try { execFileSync("/usr/bin/which", [c], { stdio: "ignore" }); } catch { console.error(`smoke: \`${c}\` isn't on your PATH; this test needs both CLIs.`); process.exit(2); }
  }
  execFileSync("mkdir", ["-p", DIR]);
  execFileSync("git", ["init", "-q"], { cwd: DIR });
  writeFileSync(join(DIR, "README.md"), "smoke test repo\n");
  log(`workspace ${ROOT}`);

  // 1. a hub of its own
  const hub = run("hub", process.execPath, ["--no-warnings", join(REPO, "src/cli.ts"), "daemon"]);
  if (!(await until("hub", 15_000, async () => (await fetch(HUB + "/api/state")).ok))) { fail("test hub didn't start"); return; }
  const team = (await api("/api/teams/create", { name: "smoke", folders: [DIR] })).id;
  pass(`test hub up on :${PORT}, team "smoke"`);

  // 2. Codex joins and goes on call
  const codexPrompt = "You are impl-1 on a gang team (a hub for coordinating coding agents). Call the gang `register` tool with " +
    "name \"impl-1\" and role \"implementer\". Then end your turn by replying with just: ready. " +
    "Later, gang will hand you messages from teammates; do exactly what they ask, using the gang tools to reply.";
  // The CLI uses your config's model, which may be one only the desktop app can use: fall back through the models
  // Codex has cached until one is accepted (SMOKE_CODEX_MODEL picks one outright).
  const candidates = [process.env.SMOKE_CODEX_MODEL, undefined, ...codexModels()].filter((m, i, a) => a.indexOf(m) === i).slice(0, 6);
  let codex!: ReturnType<typeof run>;
  let joined: any = null;
  for (const model of [...lastGood(), ...candidates].filter((m, i, a) => a.indexOf(m) === i)) {
    if (model === undefined && process.env.SMOKE_CODEX_MODEL) continue;
    codex = run("codex", "codex", ["exec", "--skip-git-repo-check", "-s", "workspace-write", "-c", "approval_policy=\"never\"",
      "-c", `mcp_servers.gang.env={GANG_PORT="${PORT}",GANG_HOME="${env.GANG_HOME}"}`,
      // exec can't ask before an MCP call, so it cancels them; let gang's (and only gang's) tools through, for this run only
      "-c", `mcp_servers.gang.default_tools_approval_mode="approve"`, ...(model ? ["-m", model] : []), codexPrompt]);
    joined = await until("codex register", 180_000, async () => {
      const text = codex.out.join("");
      if (/model_not_found|not supported when using Codex/.test(text) || codex.exitedAt()) return "stop";
      return (await agent(team, "impl-1")) ?? null;
    });
    if (joined !== "stop") { if (model) { info(`Codex CLI model: ${model}`); try { writeFileSync(GOOD, model ?? ""); } catch {} } break; }
    const text = codex.out.join("");
    codex.p.kill("SIGTERM");
    if (/model_not_found|not supported when using Codex/.test(text)) { info(`the Codex CLI can't use ${model ?? "your configured model"} on this account; trying another`); joined = null; continue; }
    codex.save();
    fail(`codex exec exited before registering: ${(text.match(/ERROR: .*/)?.[0] ?? text.slice(-300)).slice(0, 300)}`);
    return;
  }
  if (!joined || joined === "stop") { fail("Codex (codex exec) never registered as impl-1 — gang's MCP tools didn't load or reach the hub"); codex?.save(); return; }
  pass("Codex registered through gang's MCP tools");
  const onCall = await until("codex on call", 180_000, async () => { const a = await agent(team, "impl-1"); return a?.status === "on_call" ? a : null; });
  if (onCall) pass("Codex went on call after its turn (Stop hook reached the hub)");
  else { const a = await agent(team, "impl-1"); fail(`Codex never went on call (status ${a?.status}): its Stop hook isn't reaching the hub — untrusted hooks, or Codex changed`); }
  if (codex.exitedAt()) info("codex exec exited on its own after its first turn");

  // 3. Claude joins in an interactive session (the way you use it), hands Codex work and goes on call
  const claudePrompt = "You are planner-1 on a gang team. 1) Call the gang `register` tool with name \"planner-1\" and role \"planner\". " +
    "2) Call the gang `send` tool to impl-1 with kind \"handoff\" and body: \"Create a file named hello.txt in the repo root containing " +
    "exactly the word gang, then use the gang send tool to tell planner-1 (kind answer) the single word: done.\" 3) End your turn. " +
    "Later gang will bring you impl-1's reply: then use the gang `send` tool to tell human (kind answer) the single word: received, and end your turn.";
  // run from inside a Claude session (e.g. the desktop app's Code tab), the environment points a child `claude` at
  // that session's own login and marks it as nested: drop that so it uses the CLI's own sign-in, as in a terminal
  const hostEnv = Object.fromEntries(Object.keys(process.env).filter((k) => /^CLAUDE|^ANTHROPIC_BASE_URL$/.test(k)).map((k) => [k, undefined]));
  // the prompt goes first: --allowedTools takes every word after it
  const claude = tty("claude", ["claude", claudePrompt, "--no-chrome", "--allowedTools", "mcp__gang"], hostEnv);
  const authError = () => claude.screen().match(/Failed to authenticate[^\n]*|OAuth session expired[^\n]*|Not logged in[^\n]*|Please run \/login[^\n]*|Invalid API key[^\n]*/i)?.[0];
  const planner = await until("claude register", 180_000, async () => authError() || claude.stuck() || claude.exited() ? "stop" : (await agent(team, "planner-1")) ?? null);
  const plannerOk = planner && planner !== "stop" ? planner : null;
  if (plannerOk) pass(`Claude (interactive) registered through gang's MCP tools${plannerOk.session_id ? " and its session was bound by the PostToolUse hook" : ""}`);
  else if (authError()) fail(`not a gang problem: the Claude CLI isn't signed in (${authError()!.trim().slice(0, 120)}). In a terminal run \`claude\`, type /login and finish signing in, then run this again`);
  else if (claude.stuck()) fail(`Claude stopped at a question the test doesn't know how to answer: ${claude.stuck()}`);
  else fail(`Claude never registered as planner-1${claude.exited() ? " (it exited)" : ""}: ${claude.screen().trim().slice(-200)}`);
  if (plannerOk && !plannerOk.session_id) fail("Claude's session was never bound (its PostToolUse hook didn't reach the hub)");
  if (plannerOk) {
    const waiting = await until("claude on call", 180_000, async () => (await agent(team, "planner-1"))?.status === "on_call");
    if (waiting) pass("Claude went on call after its turn (its async Stop hook is waiting at the hub)");
    else fail(`Claude never went on call (status ${(await agent(team, "planner-1"))?.status}): its Stop hook isn't reaching the hub, or isn't async any more`);
  }

  // 4. Codex is woken on call and does the work
  // without a working Claude, hand off as the user instead, so the Codex half is still tested end to end
  const from = plannerOk ? "planner-1" : "human";
  if (!plannerOk && onCall) {
    info("handing off to impl-1 as the user instead of planner-1");
    await api("/api/send", { team, to: "impl-1", kind: "handoff", body: "Create a file named hello.txt in the repo root containing exactly the word gang, " +
      "then use the gang send tool to tell human (kind answer) the single word: done." });
  }
  const handoff = (await api(`/api/state?team=${team}`)).messages?.find?.((m: any) => m.from_agent === from && m.to_agent === "impl-1");
  if (onCall) {
    const file = await until("hello.txt", 300_000, async () => existsSync(join(DIR, "hello.txt")) && readFileSync(join(DIR, "hello.txt"), "utf8"));
    if (file && file.trim() === "gang") pass("the handoff woke Codex while on call, and it did the work (hello.txt)");
    else if (file) fail(`Codex wrote hello.txt but with ${JSON.stringify(file.slice(0, 40))}`);
    else fail(`Codex never acted on the handoff${handoff ? "" : " (the handoff message wasn't found either)"}`);
    const answer = await until("answer", 120_000, async () => ((await api(`/api/state?team=${team}`)).messages ?? [])
      .find((m: any) => m.from_agent === "impl-1" && m.to_agent === from));
    if (answer) pass(`Codex reported back to ${from} through gang`);
    else fail(`Codex didn't report back to ${from}`);
    const back = await until("on call again", 120_000, async () => (await agent(team, "impl-1"))?.status === "on_call");
    if (back) pass("Codex went back on call after the woken turn");
    else fail("Codex didn't go back on call after the woken turn");
  }
  // 5. Codex's reply wakes the idle Claude session, which acts on it and goes back on call
  if (plannerOk && onCall) {
    const got = await until("claude woken", 240_000, async () => ((await api(`/api/state?team=${team}`)).messages ?? [])
      .find((m: any) => m.from_agent === "planner-1" && m.to_agent === "human"));
    if (got) pass("Codex's reply woke the idle Claude session and it acted on it (Stop hook wake)");
    else fail("Codex's reply never woke Claude: the wake didn't come back through its Stop hook" + (claude.stuck() ? ` (stuck at: ${claude.stuck()})` : ""));
    if (got) {
      const back = await until("claude on call again", 180_000, async () => (await agent(team, "planner-1"))?.status === "on_call");
      if (back) pass("Claude went back on call after the woken turn");
      else fail("Claude didn't go back on call after the woken turn");
    }
  }
  if (plannerOk) await api("/api/agent/release", { team, name: "planner-1" });
  claude.close();

  // 6. Let the Codex one-shot go
  if (!codex.exitedAt()) {
    const r = await api("/api/agent/release", { team, name: "impl-1" });
    const exitedFast = await Promise.race([codex.done.then(() => true), sleep(90_000).then(() => false)]);
    if (exitedFast) pass("releasing impl-1 ended its wait and codex exec exited");
    else fail(`codex exec didn't exit after release (release said ${JSON.stringify(r)}) — a joined one-shot run stays held for up to an hour`);
    info("note: a `codex exec` run that joins a team stays open, on call, until it's released or its on-call window ends");
  }

  // 7. gang's own health checks, as seen by this hub
  const h = await api("/api/health?refresh=1");
  for (const i of h.issues ?? []) fail(`health: ${i.text}`);
  if (!(h.issues ?? []).length) pass("gang's health checks are clean");
  for (const x of [codex, hub]) x.save();
  reached = true;
}

function cleanup() { for (const k of killers) k(); for (const p of procs) try { p.kill("SIGTERM"); } catch {} }
process.on("SIGINT", () => { cleanup(); process.exit(130); });
const hardStop = setTimeout(() => { fail("smoke test hit its 20-minute limit"); finish(); }, 20 * 60_000);
function finish() {
  clearTimeout(hardStop);
  cleanup();
  const failed = results.filter((r) => r.level === "FAIL").length;
  if (!failed && reached) {
    // remember what passed, so the Health tab can say when Claude Code or Codex updates past it
    try {
      const v = recordSmokePass(versionsInDb(join(env.GANG_HOME, "gang.db"), 1), versionsInDb(DB_PATH));
      console.log(`\nrecorded in ${smokePassPath()}: Claude Code ${v.claude.join(", ") || "?"}, Codex ${v.codex.join(", ") || "?"}`);
    } catch (e: any) { console.log(`\ncouldn't record the passing versions: ${e?.message ?? e}`); }
  }
  console.log(`\n${failed ? `${failed} FAILED` : "ALL PASSED"} — logs and the test repo are in ${ROOT}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { fail(`smoke crashed: ${e?.stack ?? e}`); }).finally(finish);
