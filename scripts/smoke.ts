// Smoke test against the REAL apps: a real `codex exec` and a real `claude -p` join a throwaway team on a separate
// hub, hand work across, and report back. The unit tests fake the apps; this catches an app update that changed
// how hooks, MCP or on-call behave. It uses a little real usage (a few short turns), so run it after app updates:
//
//   npm run smoke            (about 2–5 minutes)
//
// Isolation: its own hub on another port with its own ~/.gang copy in a temp folder, and a temp git repo as the
// team folder. Your real hub, teams and agents are untouched. The apps use your installed gang hooks, which follow
// GANG_PORT to this hub.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
const PORT = Number(process.env.SMOKE_PORT ?? 7798);
const HUB = `http://127.0.0.1:${PORT}`;
const ROOT = mkdtempSync(join(tmpdir(), "gang-smoke-"));
const DIR = join(ROOT, "repo");
const env = { ...process.env, GANG_PORT: String(PORT), GANG_HOME: join(ROOT, "gang"), GANG_NO_NOTIFY: "1" };
const procs: ChildProcess[] = [];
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

  // 3. Claude joins and hands Codex work
  const claudePrompt = "You are planner-1 on a gang team. 1) Call the gang `register` tool with name \"planner-1\" and role \"planner\". " +
    "2) Call the gang `send` tool to impl-1 with kind \"handoff\" and body: \"Create a file named hello.txt in the repo root containing " +
    "exactly the word gang, then use the gang send tool to tell planner-1 (kind answer) the single word: done.\" 3) End your turn.";
  const started = Date.now();
  // run from inside a Claude session (e.g. the desktop app's Code tab), the environment points a child `claude` at
  // that session's own login and marks it as nested: drop that so it uses the CLI's own sign-in, as in a terminal
  const hostEnv = Object.fromEntries(Object.keys(process.env).filter((k) => /^CLAUDE|^ANTHROPIC_BASE_URL$/.test(k)).map((k) => [k, undefined]));
  const claude = run("claude", "claude", ["-p", claudePrompt, "--allowedTools", "mcp__gang", "--output-format", "text"], hostEnv);
  const cl = await Promise.race([claude.done, sleep(240_000).then(() => null)]);
  if (cl === null) fail("claude -p didn't finish within 4 minutes (is gang's async Stop hook holding a one-shot run open?)");
  else info(`claude -p finished in ${Math.round((Date.now() - started) / 1000)} s (exit ${cl})`);
  const planner = await agent(team, "planner-1");
  if (planner) pass(`Claude registered through gang's MCP tools${planner.session_id ? " and its session was bound by the PostToolUse hook" : ""}`);
  else {
    claude.save();
    const text = claude.out.join("");
    if (/Failed to authenticate|OAuth session expired|not logged in|Please run \/login|Invalid API key/i.test(text))
      fail(`not a gang problem: the Claude CLI isn't signed in (${text.trim().split("\n")[0].slice(0, 120)}). In a terminal run \`claude\`, type /login and finish signing in, then run this again`);
    else fail(`Claude (claude -p) never registered as planner-1: ${text.trim().slice(-200)}`);
  }
  if (planner && !planner.session_id) fail("Claude's session was never bound (its PostToolUse hook didn't reach the hub)");

  // 4. Codex is woken on call and does the work
  // without a working Claude, hand off as the user instead, so the Codex half is still tested end to end
  const from = planner ? "planner-1" : "human";
  if (!planner && onCall) {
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
  const pl = await agent(team, "planner-1");
  if (pl) info(`planner-1 (claude -p, exited) is shown as "${pl.status}" for now; gang marks it asleep within ~2 min once it sees the turn ended (one-shot runs can't be woken afterwards)`);

  // 5. Let the Codex one-shot go
  if (!codex.exitedAt()) {
    const r = await api("/api/agent/release", { team, name: "impl-1" });
    const exitedFast = await Promise.race([codex.done.then(() => true), sleep(90_000).then(() => false)]);
    if (exitedFast) pass("releasing impl-1 ended its wait and codex exec exited");
    else fail(`codex exec didn't exit after release (release said ${JSON.stringify(r)}) — a joined one-shot run stays held for up to an hour`);
    info("note: a `codex exec` run that joins a team stays open, on call, until it's released or its on-call window ends");
  }

  // 6. gang's own health checks, as seen by this hub
  const h = await api("/api/health?refresh=1");
  for (const i of h.issues ?? []) fail(`health: ${i.text}`);
  if (!(h.issues ?? []).length) pass("gang's health checks are clean");
  for (const x of [codex, claude, hub]) x.save();
}

function cleanup() { for (const p of procs) try { p.kill("SIGTERM"); } catch {} }
process.on("SIGINT", () => { cleanup(); process.exit(130); });
const hardStop = setTimeout(() => { fail("smoke test hit its 20-minute limit"); finish(); }, 20 * 60_000);
function finish() {
  clearTimeout(hardStop);
  cleanup();
  const failed = results.filter((r) => r.level === "FAIL").length;
  console.log(`\n${failed ? `${failed} FAILED` : "ALL PASSED"} — logs and the test repo are in ${ROOT}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { fail(`smoke crashed: ${e?.stack ?? e}`); }).finally(finish);
