// What gang needs from this Mac, checked before `gang init` touches anything and again by `gang doctor`.
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO_DIR } from "./paths.ts";

export type Check = { level: "ok" | "warn" | "fail"; what: string; fix?: string };

const MIN_NODE = 24;

/** Where a command lives on PATH, or null. */
export function which(cmd: string): string | null {
  try { return execFileSync("/usr/bin/which", [cmd], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || null; } catch { return null; }
}

/** Which apps gang can hook into here. Claude needs its CLI once (to register gang's tools); Codex only needs ~/.codex. */
export function apps() {
  const home = homedir();
  const claudeCli = which("claude");
  const codexHome = process.env.CODEX_HOME ?? join(home, ".codex");
  return {
    claude: !!claudeCli,
    claudeCli,
    claudeDir: existsSync(join(home, ".claude")),
    codex: existsSync(codexHome) || !!which("codex"),
    codexHome,
  };
}

export function requirements(nodePath = process.execPath): Check[] {
  const out: Check[] = [];
  const ok = (what: string) => out.push({ level: "ok", what });
  const warn = (what: string, fix?: string) => out.push({ level: "warn", what, fix });
  const fail = (what: string, fix?: string) => out.push({ level: "fail", what, fix });

  if (process.platform === "darwin") ok("macOS");
  else fail(`gang only runs on macOS (this is ${process.platform}).`);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= MIN_NODE) ok(`Node ${process.versions.node}`);
  else fail(`Node ${process.versions.node} is too old; gang needs Node ${MIN_NODE} or newer (it runs TypeScript directly).`,
    "Install a newer Node, e.g. `brew install node`, then run this again.");
  // hooks are pinned to this Node's path; a version manager's path changes on every upgrade
  if (/\/(\.nvm|\.volta|\.fnm|fnm|\.asdf|Cellar)\//.test(nodePath))
    warn(`Gang's hooks will run ${nodePath}, which moves when you upgrade Node, and then the hooks break.`,
      "Run `gang init` again after upgrading Node (or install Node with Homebrew, whose /opt/homebrew/bin/node stays put).");

  if (existsSync(join(REPO_DIR, "node_modules", "@modelcontextprotocol", "sdk"))) ok("dependencies installed");
  else fail("Gang's dependencies aren't installed.", `Run \`npm install\` in ${REPO_DIR}.`);

  const a = apps();
  if (a.claude) ok(`Claude Code (${a.claudeCli})`);
  else if (a.claudeDir) warn("Claude Code is here but its `claude` command isn't on your PATH, so gang can't register its tools for Claude.",
    "Install the Claude Code CLI (https://docs.claude.com/en/docs/claude-code/setup), open a new terminal, and run `gang init` again. Until then gang sets up Codex only.");
  if (a.codex) ok(`Codex (${a.codexHome})`);
  if (!a.claude && !a.codex) fail("Neither Claude Code nor Codex is set up for this user.",
    "Install the Claude Code CLI or the Codex app/CLI and open it once, then run this again.");
  return out;
}

const SNAKE: Record<string, string> = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", PostToolUse: "post_tool_use",
  PreToolUse: "pre_tool_use", PermissionRequest: "permission_request", Stop: "stop" };

/** Gang's Codex hooks that Codex hasn't been told to trust yet (Codex skips untrusted hooks without saying so). */
export function untrustedCodexHooks(codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex")): string[] | null {
  const hooksPath = join(codexHome, "hooks.json");
  let hooks: any, toml = "";
  try { hooks = JSON.parse(readFileSync(hooksPath, "utf8")); } catch { return null; }
  try { toml = readFileSync(join(codexHome, "config.toml"), "utf8"); } catch {}
  const out: string[] = [];
  for (const [event, groups] of Object.entries(hooks?.hooks ?? {}) as [string, any[]][]) {
    groups.forEach((g, gi) => (g.hooks ?? []).forEach((h: any, hi: number) => {
      if (typeof h?.command !== "string" || !h.command.includes("gang-gang")) return;
      const key = `[hooks.state.${JSON.stringify(`${hooksPath}:${SNAKE[event] ?? event.toLowerCase()}:${gi}:${hi}`)}]`;
      const at = toml.indexOf(key);
      const trusted = at >= 0 && /^\s*trusted_hash\s*=/m.test(toml.slice(at + key.length).split(/\n\[/)[0]);
      if (!trusted) out.push(event);
    }));
  }
  return out;
}

export function fmtChecks(checks: Check[]): string {
  const mark = { ok: "✓", warn: "!", fail: "✗" };
  return checks.map((c) => `  ${mark[c.level]} ${c.what}${c.fix ? `\n      → ${c.fix}` : ""}`).join("\n");
}
