// `gang init` / `gang uninstall` against a throwaway home folder: what a new Mac sees. Each run is a subprocess with
// its own HOME, a fake `claude` command, and nothing else on PATH, so the real ~/.claude and ~/.codex are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const REPO = resolve(import.meta.dirname, "..");

function home(opts: { claude?: boolean; claudeDir?: boolean; codex?: boolean }) {
  const h = mkdtempSync(join(tmpdir(), "gang-home-"));
  const bin = join(h, "fakebin");
  mkdirSync(bin);
  if (opts.claude) {
    // records `claude mcp …` calls instead of touching a real Claude config
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$@" >> "${h}/claude-calls.log"\n`);
    chmodSync(join(bin, "claude"), 0o755);
  }
  if (opts.claude || opts.claudeDir) {
    mkdirSync(join(h, ".claude"));
    writeFileSync(join(h, ".claude", "settings.json"), JSON.stringify({
      model: "opus", permissions: { allow: ["Bash(ls:*)"] },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }] },
    }, null, 2) + "\n");
  }
  if (opts.codex) {
    mkdirSync(join(h, ".codex"));
    writeFileSync(join(h, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "my-codex-stop", timeout: 5 }] }] } }, null, 2) + "\n");
    writeFileSync(join(h, ".codex", "config.toml"), `model = "gpt-5"\n\n[projects."/Users/me/repo"]\ntrust_level = "trusted"\n`);
  }
  const run = (code: string) => execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], {
    cwd: REPO, env: { HOME: h, PATH: `${bin}:/usr/bin:/bin`, GANG_HOME: join(h, ".gang") }, encoding: "utf8",
  });
  const read = (p: string) => (existsSync(join(h, p)) ? readFileSync(join(h, p), "utf8") : null);
  return { h, run, read };
}

const INSTALL = `const m = await import("./src/install.ts"); console.log(JSON.stringify(m.install()));`;
const UNINSTALL = `const m = await import("./src/install.ts"); m.uninstall();`;

test("install on a Mac with both apps keeps your own settings and hooks, and uninstall puts every file back", () => {
  const { h, run, read } = home({ claude: true, codex: true });
  const before = { claude: read(".claude/settings.json"), hooks: read(".codex/hooks.json"), toml: read(".codex/config.toml") };
  const r = JSON.parse(run(INSTALL));
  assert.equal(r.claude, true); assert.equal(r.codex, true);
  run(INSTALL); // running init twice doesn't double anything up

  const cs = JSON.parse(read(".claude/settings.json")!);
  assert.equal(cs.model, "opus");
  assert.deepEqual(cs.permissions, { allow: ["Bash(ls:*)"] });
  const stops = cs.hooks.Stop.flatMap((g: any) => g.hooks.map((x: any) => x.command));
  assert.ok(stops.includes("say done"), "your own Stop hook stays");
  assert.equal(stops.filter((c: string) => c.includes("gang-gang")).length, 1, "gang's Stop hook once, even after two installs");
  assert.ok(cs.hooks.PreToolUse.some((g: any) => g.hooks.some((x: any) => x.command === "my-guard")));
  assert.match(read("claude-calls.log")!, /mcp add -s user gang/);
  const ch = JSON.parse(read(".codex/hooks.json")!);
  assert.ok(ch.hooks.Stop.some((g: any) => g.hooks.some((x: any) => x.command === "my-codex-stop")));
  const toml = read(".codex/config.toml")!;
  assert.equal(toml.match(/\[mcp_servers\.gang\]/g)?.length, 1);
  assert.match(toml, /trust_level = "trusted"/);
  assert.ok(lstatSync(join(h, ".claude/skills/gang-lead")).isSymbolicLink());
  assert.ok(lstatSync(join(h, ".codex/skills/gang-lead")).isSymbolicLink());

  run(UNINSTALL);
  assert.deepEqual(JSON.parse(read(".claude/settings.json")!), JSON.parse(before.claude!));
  assert.deepEqual(JSON.parse(read(".codex/hooks.json")!), JSON.parse(before.hooks!));
  assert.equal(read(".codex/config.toml")!.trim(), before.toml!.trim());
  assert.ok(!existsSync(join(h, ".claude/skills/gang-lead")) && !existsSync(join(h, ".codex/skills/gang-lead")));
  assert.match(read("claude-calls.log")!, /mcp remove -s user gang\s*$/);
  // the backups gang made hold what was there before
  assert.ok(existsSync(join(h, ".gang", "backups")));
});

test("a Mac without Codex: only Claude is set up, and no ~/.codex appears", () => {
  const { h, run } = home({ claude: true });
  const r = JSON.parse(run(INSTALL));
  assert.deepEqual([r.claude, r.codex], [true, false]);
  assert.ok(!existsSync(join(h, ".codex")));
  run(UNINSTALL);
});

test("Claude desktop without the claude command: Codex is set up, Claude is skipped with a clear note instead of crashing", () => {
  const { h, run, read } = home({ claudeDir: true, codex: true });
  const before = read(".claude/settings.json");
  const r = JSON.parse(run(INSTALL));
  assert.deepEqual([r.claude, r.codex], [false, true]);
  assert.equal(read(".claude/settings.json"), before, "Claude settings untouched");
  const checks = JSON.parse(run(`const d = await import("./src/doctor.ts"); console.log(JSON.stringify(d.requirements()));`));
  const claude = checks.find((c: any) => /claude/i.test(c.what));
  assert.equal(claude.level, "warn");
  assert.match(claude.fix, /Install the Claude Code CLI/);
  run(UNINSTALL);
  assert.ok(existsSync(h));
});

test("neither app: the requirement check fails before anything is written", () => {
  const { run } = home({});
  const checks = JSON.parse(run(`const d = await import("./src/doctor.ts"); console.log(JSON.stringify(d.requirements()));`));
  assert.ok(checks.some((c: any) => c.level === "fail" && /Neither Claude Code nor Codex/.test(c.what)));
});

test("doctor spots gang's Codex hooks that Codex hasn't been told to trust", () => {
  const { h, run } = home({ claude: true, codex: true });
  run(INSTALL);
  const check = `const d = await import("./src/doctor.ts"); console.log(JSON.stringify(d.untrustedCodexHooks()));`;
  const untrusted = JSON.parse(run(check));
  assert.ok(untrusted.includes("Stop") && untrusted.includes("UserPromptSubmit"), untrusted.join());
  // trusting them in Codex writes a trusted_hash per hook into config.toml
  const hooks = JSON.parse(readFileSync(join(h, ".codex/hooks.json"), "utf8")).hooks;
  const snake: Record<string, string> = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", PostToolUse: "post_tool_use",
    PreToolUse: "pre_tool_use", PermissionRequest: "permission_request", Stop: "stop" };
  let toml = readFileSync(join(h, ".codex/config.toml"), "utf8");
  for (const [ev, groups] of Object.entries(hooks) as [string, any[]][]) groups.forEach((g, gi) => g.hooks.forEach((x: any, hi: number) => {
    if (x.command.includes("gang-gang")) toml += `\n[hooks.state."${join(h, ".codex/hooks.json")}:${snake[ev]}:${gi}:${hi}"]\ntrusted_hash = "sha256:abc"\n`;
  }));
  writeFileSync(join(h, ".codex/config.toml"), toml);
  assert.deepEqual(JSON.parse(run(check)), []);
});
