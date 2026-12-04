# Getting started with gang

This walks you from nothing to a small team of agents that hand work to each other, with you (and optionally your
lead) on top. It takes about 15 minutes. The README is the reference; this is the tour.

## 1. What you need

| | |
|---|---|
| **A Mac** | gang is macOS only (it uses login items and Mac notifications). |
| **Node 24 or newer** | `node -v` to check. `brew install node` if you need it. Homebrew's Node is best: gang's hooks point at the Node path, and Homebrew's `/opt/homebrew/bin/node` doesn't move when Node updates. With nvm/volta/fnm, run `gang init` again after each Node upgrade. |
| **Claude Code and/or Codex** | Either or both. Claude: the desktop app's Code tab or the CLI, but you need the `claude` command installed once so gang can register its tools ([setup](https://docs.claude.com/en/docs/claude-code/setup)). Codex: the desktop app or CLI, opened at least once. |
| **git** | Optional. Teams can cover any folders. |

Gang never writes into your repos. Everything it changes is in your home folder (listed in step 2), backed up first,
and removed by `gang uninstall`.

## 2. Install

```bash
git clone <this repo> ~/gang-gang
cd ~/gang-gang
npm install
./bin/gang init
```

`gang init` checks this Mac for the things above and stops, changing nothing, if something's missing. Then it:

- adds gang's **hooks** to `~/.claude/settings.json` and `~/.codex/hooks.json` (next section explains what those are)
- registers gang's **tools** (an MCP server) with Claude Code and in `~/.codex/config.toml`
- links the `gang-lead` skill into `~/.claude/skills` and `~/.codex/skills`
- puts `gang` on your PATH (`~/.local/bin`) and starts the hub at login (`gang autostart off` to stop that)

Then two things only you can do:

1. **Codex: trust the hooks.** Open Codex → Settings → Hooks and trust the gang hooks. Codex skips hooks you haven't
   trusted *without telling anyone*, and then Codex agents look connected but can't be woken. Do this again if gang
   ever adds or changes hooks (the dashboard's Health tab tells you).
2. **Reopen chats that were already open.** A chat loads its tools and hooks when it starts.

Check it all with:

```bash
gang doctor
```

Every line should be a ✓. Anything else comes with what to do about it.

## 3. The weird part: hooks, "ready", and why gang works this way

Claude and Codex don't let another program type into a chat. Gang works around that with **hooks**, which are
commands the apps run at fixed moments in a turn. Those moments are the only times gang can speak to an agent:

| Moment | What gang does there |
|---|---|
| A chat starts | tells the agent its team, open tasks and decisions |
| You send a message | notes that you stepped in; in your lead's chat, adds what's new since you last talked |
| After each tool call | slips in a short `[gang] …` line if a teammate messaged it |
| Before an edit | blocks edits to files another agent has claimed |
| A permission prompt appears | shows it on the dashboard and notifies you if it waits |
| **The turn ends** | **keeps the agent listening ("ready")** |

**Ready** is the key idea. When an agent finishes a turn, gang's end-of-turn hook doesn't return right away. It
listens, costing no tokens. If a teammate (or your lead) messages that agent, the hook returns with the message and the
agent picks it up immediately, as if you'd typed it. That's how agents wake each other.

- **Claude** agents wait in the background. The chat looks idle and you can type to it normally.
- **Codex** agents wait inside the turn, so the thread shows as busy ("gang: ready"). You can still type; gang
  notices your message and steps aside within about a second.
- An agent listens until a message arrives or its app ends the wait. No model turns are spent keeping it ready.
- **Offline** means the agent isn't listening anymore: its app quit or updated, the Mac restarted, or you closed the
  chat. Messages wait in its inbox. Send any message in its chat to reconnect it. When several agents with work
  waiting are offline, your lead lists them together, once.

## 4. Your first team

In a project folder:

```bash
gang up
```

This creates a team for the folder and opens the dashboard on **Add agent**. For each agent:

1. Pick a role (planner, implementer, reviewer, researcher, or your own). A name like `impl-1` is suggested.
2. Choose **New session**, or **Already working** for a chat that already has work in it.
3. **Copy prompt** and paste it into a new Claude Code or Codex chat in that folder.

The agent registers itself and appears on the dashboard. Two agents is plenty to start: a planner and an implementer.

Once you have several agents, you can group them into **squads** (Agents → **＋ Squad**, or ask your lead): a name,
what the squad owns, optional working agreements, and optionally a captain who coordinates its work. It's context, not
a wall: agents still talk to anyone. Each member hears about it quietly at its next turn.

## 5. Your lead (optional, recommended)

The lead is one more chat, in any folder, for one team. You talk to it instead of the dashboard:
"what are my agents doing?", "tell impl-1 to rerun with 8192", "anything need me?". Each project's team can have its
own lead, and a lead only sees and acts on its own team.

```bash
gang lead prompt --team <team>
```

That copies a prompt. Paste it into the chat you want as that team's lead. The prompt carries a one-time setup code, so
the chat becomes the team's lead as soon as it reads it, with nothing to approve. Each copy works once, within a day (and until the hub restarts).

When the lead hands an agent work, it keeps listening too, and gang wakes it with the result. It also hears everything
agents tell you, so you shouldn't have to relay "impl-1 finished" yourself.

When you ask your lead how it would tackle something bigger, it proposes steps with owners. Say go and it records the
plan: you'll see it as a strip of steps on the Overview and in the **Plans** tab, updating as agents work. The lead
still hands off each step and checks in when one finishes.

## 6. A first run

Tell your lead (or the planner directly):

> Have the planner break "add a --dry-run flag to the CLI" into tasks and hand the implementation to impl-1.

What you should see on the dashboard:

1. The planner turns green (**working**), adds tasks, sends impl-1 a handoff, then turns blue (**ready**).
2. impl-1 wakes on its own, claims the files it'll edit, works, and moves its task to review.
3. Your lead gets the result and tells you what came back.

You didn't type into impl-1 at all. That's the whole point.

## 7. When you need to step in

Gang can't do everything. The **N need you** button (top bar) lists every case where it's stuck on you:

| It says | Why gang can't do it | What you do |
|---|---|---|
| **Waiting for your approval** | Gang never answers permission prompts. | Open that chat and approve or deny. |
| **Out of usage** | The turn just stopped; no hook runs after a usage limit. | When it resets, send "continue" in that chat. Gang reminds you. |
| **Offline with work waiting** | A teammate or the lead messaged an agent that's offline. | Open its chat and send any message; it picks up what's waiting. |
| **Problems with gang** | An app update changed something gang relies on, or a hook is missing or untrusted. | Follow the fix shown (often `gang init` or trusting hooks in Codex). |

Rule of thumb: **if you find yourself typing "continue", "check your inbox", "are you done?", or telling one agent
that another finished, and none of the rows above explains it, that's a gang bug.** The Health tab counts these
step-ins per day, and each one saves a snapshot of what gang knew at that moment, with its guess at why. Run
`gang incidents` to see them, or ask Claude in the gang-gang repo to "look at my recent gang incidents and find the
bugs". That's how gang gets better without you having to remember what happened.

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| An agent has no gang tools | The chat was open before install, or it's a cloud chat (ChatGPT, claude.ai) | Reopen it as a Claude Code / Codex chat on this Mac |
| A Codex agent never shows "ready" | Its hooks aren't trusted (or the trust went stale after gang changed them) | `gang doctor`; Codex → Settings → Hooks. The Health tab flags a Codex agent that's busy while gang hears nothing from it |
| Something broke right after a Claude or Codex update | The app changed behavior gang relies on | `npm run smoke` in the gang-gang folder runs the real apps through a handoff and a wake, and says which step failed. After one pass, the Health tab tells you when Claude Code or Codex updates past the tested version |
| A Codex chat sits at "Thinking" after you type | Gang didn't notice your message (Codex's log format may have changed) | Stop it and send again; check the Health tab |
| A Claude agent stops listening 10 minutes after each turn | The chat started before gang set its hook timeout | Close and reopen that chat |
| An agent shows **working** but isn't | The app closed mid-turn | Fixes itself within a few minutes |
| Everything stopped after a Node upgrade | Hooks point at the old Node | `gang init` |
| Nothing works at all | The hub isn't running | `gang doctor`, then `gang start` |

Logs are in `~/.gang/daemon.log`.

## 9. Turning it off

- `gang pause`: agents finish their current turn and stop waking each other. `gang resume` to undo.
- `gang autostart off`: the hub no longer starts at login.
- `gang uninstall`: removes gang's hooks, tools, skill links, login item and PATH link, and leaves your own settings
  exactly as they were (the install tests check this). Gang's data stays in `~/.gang`; delete it to remove that too.
