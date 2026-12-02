import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { BACKUP_DIR, CLI_PATH, REPO_DIR } from "./paths.ts";
import { apps } from "./doctor.ts";
import { lstatSync, readlinkSync, symlinkSync } from "node:fs";

const CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");
const CODEX_HOOKS = join(homedir(), ".codex", "hooks.json");
const CODEX_CONFIG = join(homedir(), ".codex", "config.toml");
const MARK = "gang-gang";
/** Codex Stop hook timeout. Waiting costs nothing, so it's long: the app (quit, restart) ends a wait, not this. */
export const CODEX_STOP_TIMEOUT_S = 7 * 24 * 3600; // every installed command contains the repo path, which contains this

// Prefer a stable symlink (e.g. Homebrew's) over the versioned Cellar path, so upgrades don't break hooks
// or invalidate Codex's hook trust (which is pinned to the command string).
export const node = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
  .find((p) => { try { return realpathSync(p) === realpathSync(process.execPath); } catch { return false; } }) ?? process.execPath;
const hookCmd = (runtime: string, event: string) => `"${node}" --no-warnings "${CLI_PATH}" hook ${runtime} ${event}`;
const isOurs = (h: any) => typeof h?.command === "string" && h.command.includes(CLI_PATH);

function backup() {
  const dir = join(BACKUP_DIR, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  for (const f of [CLAUDE_SETTINGS, CODEX_HOOKS, CODEX_CONFIG]) if (existsSync(f)) copyFileSync(f, join(dir, f.replace(homedir(), "").replace(/\//g, "_")));
  return dir;
}

function mergeHooks(existing: any, ours: Record<string, any[]>) {
  const hooks = { ...(existing ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    hooks[event] = (groups as any[]).map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) }))
      .filter((g) => g.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  for (const [event, groups] of Object.entries(ours)) hooks[event] = [...(hooks[event] ?? []), ...groups];
  return hooks;
}

const readJson = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {});
const writeJson = (p: string, d: unknown) => writeFileSync(p, JSON.stringify(d, null, 2) + "\n");

const has = (p: string) => { try { return readFileSync(p, "utf8").includes(CLI_PATH); } catch { return false; } };
/** Installed for every app on this Mac that gang can hook into. */
export function isInstalled() {
  const a = apps();
  return (a.claude || a.codex) && (!a.claude || has(CLAUDE_SETTINGS)) && (!a.codex || has(CODEX_CONFIG));
}

/** Claude Stop hook timeout. Waiting costs nothing, so it's long (Claude Code's default would end it after 10 min). */
export const CLAUDE_STOP_TIMEOUT_S = 7 * 24 * 3600;
export function claudeHooks() {
  const c = (event: string, extra: object = {}) => [{ hooks: [{ type: "command", command: hookCmd("claude", event), ...extra }] }];
  return {
    SessionStart: c("SessionStart", { timeout: 10 }),
    UserPromptSubmit: c("UserPromptSubmit", { timeout: 10 }),
    PostToolUse: c("PostToolUse", { timeout: 10 }),
    Notification: c("Notification", { timeout: 10 }),
    PreToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: hookCmd("claude", "PreToolUse"), timeout: 10 }] }],
    PermissionRequest: c("PermissionRequest", { timeout: 10 }),
    // the listening wait after each turn (async, so it never blocks the chat; exit 2 wakes the session)
    Stop: c("Stop", { async: true, asyncRewake: true, timeout: CLAUDE_STOP_TIMEOUT_S }),
    // fires instead of Stop when a turn dies on an API error, e.g. the plan's usage limit
    StopFailure: c("StopFailure", { timeout: 10 }),
  };
}

/** Hook into the apps present on this Mac (see doctor.ts apps()). Returns the backup folder and what was set up. */
export function install(only = apps()) {
  const dir = backup();
  if (only.claude) installClaude();
  if (only.codex) installCodex();
  linkSkills();
  return { dir, claude: only.claude, codex: only.codex };
}

function installClaude() {
  // Claude Code (CLI + desktop share ~/.claude/settings.json)
  mkdirSync(join(CLAUDE_SETTINGS, ".."), { recursive: true });
  const cs = readJson(CLAUDE_SETTINGS);
  cs.hooks = mergeHooks(cs.hooks, claudeHooks());
  writeJson(CLAUDE_SETTINGS, cs);
  try {
    execFileSync("claude", ["mcp", "remove", "-s", "user", "gang"], { stdio: "ignore" });
  } catch {}
  execFileSync("claude", ["mcp", "add", "-s", "user", "gang", "--", node, "--no-warnings", CLI_PATH, "mcp"], { stdio: "ignore" });
}

function installCodex() {
  // Codex (CLI + desktop share ~/.codex)
  mkdirSync(join(CODEX_HOOKS, ".."), { recursive: true });
  const ch = readJson(CODEX_HOOKS);
  const x = (event: string, timeout: number, extra: object = {}) => [{ hooks: [{ type: "command", command: hookCmd("codex", event), timeout, ...extra }] }];
  ch.hooks = mergeHooks(ch.hooks, {
    SessionStart: x("SessionStart", 10),
    UserPromptSubmit: x("UserPromptSubmit", 10),
    PostToolUse: x("PostToolUse", 10),
    PreToolUse: [{ matcher: "apply_patch|Edit|Write", hooks: [{ type: "command", command: hookCmd("codex", "PreToolUse"), timeout: 10 }] }],
    PermissionRequest: x("PermissionRequest", 10),
    Stop: x("Stop", CODEX_STOP_TIMEOUT_S, { statusMessage: "gang: ready (listening for teammates)" }),
  });
  writeJson(CODEX_HOOKS, ch);
  let toml = existsSync(CODEX_CONFIG) ? readFileSync(CODEX_CONFIG, "utf8") : "";
  toml = stripCodexMcp(toml);
  toml = toml.replace(/\s*$/, "\n") + `\n# ${MARK} hub (managed by \`gang init\`)\n[mcp_servers.gang]\ncommand = ${JSON.stringify(node)}\n` +
    `args = ${JSON.stringify(["--no-warnings", CLI_PATH, "mcp"])}\n`;
  writeFileSync(CODEX_CONFIG, toml);
}

/** Link the gang-lead skill into Claude's and Codex's user skill folders (only our own links are ever touched). */
const SKILL_SRC = join(REPO_DIR, "skills", "gang-lead");
const SKILL_LINKS = [join(homedir(), ".claude", "skills", "gang-lead"), join(homedir(), ".codex", "skills", "gang-lead")];
function linkSkills() {
  for (const link of SKILL_LINKS) {
    if (!existsSync(join(link, "..", ".."))) continue; // that app isn't set up here
    try {
      // replace only our own link (or a dangling one, e.g. from a moved checkout); leave anything else alone
      if (!lstatSync(link).isSymbolicLink()) continue;
      if (readlinkSync(link) !== SKILL_SRC && existsSync(link)) continue;
      unlinkSync(link);
    } catch {}
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(SKILL_SRC, link);
  }
}
function unlinkSkills() {
  for (const link of SKILL_LINKS) try { if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === SKILL_SRC) unlinkSync(link); } catch {}
}

function stripCodexMcp(toml: string) {
  return toml.replace(/\n*# gang-gang hub \(managed by `gang init`\)\n\[mcp_servers\.gang\]\n(?:[^\[\n][^\n]*\n?)*/g, "\n");
}

export function uninstall() {
  const dir = backup();
  const cs = readJson(CLAUDE_SETTINGS);
  if (cs.hooks) { cs.hooks = mergeHooks(cs.hooks, {}); if (!Object.keys(cs.hooks).length) delete cs.hooks; writeJson(CLAUDE_SETTINGS, cs); }
  try { execFileSync("claude", ["mcp", "remove", "-s", "user", "gang"], { stdio: "ignore" }); } catch {}
  if (existsSync(CODEX_HOOKS)) {
    const ch = readJson(CODEX_HOOKS);
    ch.hooks = mergeHooks(ch.hooks, {});
    const onlyOurs = !Object.keys(ch.hooks).length && Object.keys(ch).every((k) => k === "hooks" || k === "description");
    if (onlyOurs) unlinkSync(CODEX_HOOKS); else writeJson(CODEX_HOOKS, ch);
  }
  if (existsSync(CODEX_CONFIG)) writeFileSync(CODEX_CONFIG, stripCodexMcp(readFileSync(CODEX_CONFIG, "utf8")).replace(/\s*$/, "\n"));
  unlinkSkills();
  return dir;
}
