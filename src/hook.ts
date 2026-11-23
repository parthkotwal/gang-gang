// Hook shim installed into Claude Code and Codex. Keep this tiny and stable: Codex trust is pinned
// to the hook command, so all logic lives in the hub. Fails open (exit 0) if the hub is down.
import { request } from "node:http";

const PORT = Number(process.env.GANG_PORT ?? 7787);

function post(path: string, data: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(data));
    const req = request({ host: "127.0.0.1", port: PORT, path, method: "POST",
      headers: { "content-type": "application/json", "content-length": body.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve(null); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("error", () => resolve(null));
    req.end(body);
  });
}

export async function runHook(runtime: string, event: string) {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let payload: any = {};
  try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return 0; }

  if (event === "Stop") {
    // Claude: async+asyncRewake hook — exit 2 wakes an idle session. Codex: blocking "on call" hook.
    // Codex kills the hook at its configured timeout (3600 s); tests shrink this with GANG_CODEX_WAIT_MS
    // both stay just inside the hook timeouts gang installs (Claude: 24 h, see install.ts; Codex: 3600 s)
    const total = runtime === "claude" ? 24 * 3600_000 - 60_000 : Number(process.env.GANG_CODEX_WAIT_MS ?? 3_500_000);
    const deadline = Date.now() + total;
    let r: any = null;
    let connectedOnce = false, downSince = 0;
    // If the hub goes away mid-wait (update, crash, login restart), reconnect instead of dropping off call.
    // If it was never reachable, fail open right away so the agent's turn isn't held up.
    while (Date.now() < deadline) {
      const started = Date.now();
      r = await post("/stop-wait", { runtime, payload, timeout_ms: deadline - Date.now() }, deadline - Date.now() + 60_000);
      if (r) break;                                   // the hub answered: woken, released, or window over
      // a long-lived request that died means the hub restarted under us; start counting the outage now
      if (Date.now() - started > 1500) { connectedOnce = true; downSince = Date.now(); }
      if (!connectedOnce) return 0;
      if (Date.now() - downSince > 90_000) return 0;  // hub really gone: give up quietly
      await new Promise((res) => setTimeout(res, 2000));
    }
    if (!r?.text) return 0;
    if (runtime === "claude") { process.stderr.write(r.text + "\n"); return 2; }
    process.stdout.write(JSON.stringify({ decision: "block", reason: r.text }));
    return 0;
  }

  const r = await post("/hook", { runtime, event, payload }, 3000);
  if (r?.deny && event === "PreToolUse") {
    if (runtime === "claude") {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.deny } }));
      return 0;
    }
    process.stderr.write(r.deny + "\n");
    return 2;
  }
  if (r?.context && event !== "Notification" && event !== "PermissionRequest") {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: r.context } }));
  }
  return 0;
}
