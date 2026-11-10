// A hub restart (update, crash, login) must not strand agents that are on call.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../src/cli.ts");
const HOME = mkdtempSync(join(tmpdir(), "gang-reconnect-"));
const PORT = "7797";
const URL = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, GANG_HOME: HOME, GANG_PORT: PORT, GANG_NO_NOTIFY: "1" } as Record<string, string>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let daemon: ChildProcess | null = null;

async function startHub() {
  daemon = spawn(process.execPath, ["--no-warnings", CLI, "daemon"], { env, stdio: "ignore" });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${URL}/health`)).ok) return; } catch {} await sleep(100); }
  throw new Error("hub did not start");
}
async function stopHub() {
  const d = daemon; daemon = null;
  if (!d) return;
  const exited = new Promise((r) => d.on("exit", r));
  d.kill("SIGKILL");
  await exited;
}
const post = async (p: string, b: object) => (await fetch(`${URL}${p}`, { method: "POST", body: JSON.stringify(b) })).json();
function stopHook(sid: string) {
  const p = spawn(process.execPath, ["--no-warnings", CLI, "hook", "codex", "Stop"], { env });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stdin.end(JSON.stringify({ session_id: sid, cwd: HOME }));
  return { done: new Promise<{ code: number; out: string; ms: number }>((res) => { const t = Date.now(); p.on("exit", (code) => res({ code: code ?? -1, out, ms: Date.now() - t })); }), kill: () => p.kill() };
}
after(async () => { await stopHub(); });

test("an on-call agent survives a hub restart and can still be woken", async () => {
  await startHub();
  const t = await post("/api/teams/create", { name: "R", folders: [HOME] });
  await post("/rpc", { tool: "register", args: { team: "R", name: "impl", role: "implementer" }, ctx: { runtime: "codex", cwd: HOME, session_id: "sess-r" } });
  const h = stopHook("sess-r");
  await sleep(2000); // long enough that the hook knows it was connected
  const status = async () => (await (await fetch(`${URL}/api/state?team=${t.id}`)).json()).agents[0].status;
  assert.equal(await status(), "on_call");

  await stopHub();            // the hub dies under the waiting hook…
  await sleep(1500);
  await startHub();           // …and comes back
  let s = "";
  for (let i = 0; i < 40 && s !== "on_call"; i++) { await sleep(200); s = await status(); }
  assert.equal(s, "on_call", "the hook reconnected and the agent is on call again");

  const w = await post("/api/wake", { team: t.id, to: "impl", reason: "go" });
  assert.equal(w.method, "on_call");
  const r = await h.done;
  assert.equal(JSON.parse(r.out).decision, "block");
});

test("if the hub was never reachable, the Stop hook gives up immediately (fail open)", async () => {
  await stopHub();
  const r = await stopHook("sess-r").done;
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  assert.ok(r.ms < 3000, `took ${r.ms}ms`);
});
