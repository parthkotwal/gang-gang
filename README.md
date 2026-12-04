# gang-gang 🤙

**GANG GANG!** A small local hub that lets 3–5 coding agents, in the **Codex desktop app**, the **Claude desktop Code tab**, or either CLI,
see each other's work, message and wake each other, split up tasks, agree on decisions, avoid editing the same files, and
run long jobs. Agents keep running in the apps you already use. gang only observes, routes messages, and nudges.

It's a personal tool: one person, one Mac (macOS only), everything local (the hub listens on 127.0.0.1:7787 and keeps
its state in `~/.gang`). It never writes into your repos, never takes over your screen, and never answers a permission
prompt for you.

## Concepts
- **Team**: one project's worth of agents. A team has a name and **one or more folders** (a repo, data dirs, a second
  checkout). You can create one from a Codex project, which brings in all of that project's folders. Agents from Claude and
  Codex join a team by name, so it doesn't matter how each app groups its sessions.
- **Agent**: a session you've added to a team, with a name and a role (planner, implementer, reviewer, researcher, or your
  own). The dashboard shows each agent's session title from its app, plus app, model, effort, branch and folders, so you
  can tell which window it is.
- **Squad** (optional): a named group inside a team, with a responsibility, optional working agreements and an
  optional **captain**. You or your lead set squads up, change them and dissolve them (dashboard **＋ Squad**, or ask the
  lead). An agent can be in several squads or none. Squads are context, not walls: members still message anyone, and
  routine messages don't go through the captain. The captain coordinates the squad's work (who does what, unblocking),
  not technical calls for others. Each agent sees its squads, members and captain at session start and in `team`, framed
  as set up by you; changes reach the affected agents as a quiet note (nothing wakes). The dashboard groups agent cards
  by squad, marks captains and agents in several squads, lists agents in no squad, and flags squad members that are
  offline with work waiting. The lead's `squads` action is a short briefing built from existing state.
- **Plan**: a sequence of steps you agreed with your lead ("researcher-2 and reviewer-2 freeze the spec, then impl-2
  builds the task, then reviewer-1 reviews it…"). Once you OK it, the lead records it (`plan_create`). That hands
  nothing out: the lead starts each step (`plan_step`), which gives every owner of that step a task with the hand-off and
  the plan context, and wakes them. When a step's tasks reach review or done, the lead is woken with the results and
  what's next in the plan, and decides the next hand-off. It can revise the steps not started yet (`plan_update`, with
  a reason shown in the plan's trail). Agents on a step see the plan, their step and who's next. The dashboard shows
  active plans as a live strip on the Overview and in full in the **Plans** tab: each step is not started, in
  progress, needs you (an owner asked you something or is waiting on an approval or limit) or done, with its owners'
  states and status lines, and a short trail (hand-off, task notes, what owners reported). Only you and your lead
  record or change plans.
- **Agent states** (the same four everywhere: dashboard, the lead, and agents' view of teammates):
  - **Working**: running a turn.
  - **Ready**: finished its turn and listening for teammates, at no cost. A message starts it instantly.
  - **Offline**: not listening, because its app ended the wait (the app quit or updated, the Mac restarted, or the chat
    was closed). Messages wait in its inbox. Open its chat and send any message to reconnect it; it picks up what's
    waiting in that turn.
  - **Needs you**: a permission prompt, or out of usage until its plan's limit resets.

## Agent tools (one MCP server, same for every app)
- **Team:** `register`, `team`, `inspect`
- **Messaging:** `send`, `inbox`, `wake`, `post_status`, `post_finding`
- **Tasks:** `task_add`, `tasks`, `task_update`. Tasks support owners and dependencies. Finishing one notifies its creator
  and whoever it unblocks.
- **Decisions:** `decide`, `decisions`. Team-wide; every agent sees them at session start.
- **File claims:** `claim`, `release`, `claims`. Edits by other agents to claimed files are blocked with a note to
  coordinate first.
- **Jobs:** `job_start`, `jobs`, `job_logs`, `job_kill`. Jobs run in the background, and the owner is woken when one
  ends (or only messaged, or not told: `gang run --notify wake|message|none`).

Delivery and waking:
- Hooks add a short `[gang]` notice at an agent's next tool call. After each turn, gang's `Stop` hook keeps the agent
  listening for teammates (in the background for Claude; inside the open turn for Codex). Listening runs no model turns,
  so it costs nothing.
- A message to one agent wakes it so it acts on it: right away if it's ready, or as soon as its current turn ends
  (also when it was offline and you later reconnect it). Messages of kind `fyi`, findings and decisions don't wake.
- A message to everyone never wakes when you send it (each woken agent spends a turn; wake them one by one). An
  agent's or the lead's broadcast wakes the team only when it's a question, answer or handoff.
- Several messages to a busy agent become one wake. Wakes are rate-limited (12 per agent per hour) and shown on the
  dashboard.
- How long an agent listens: until a message arrives, or its app ends the wait. Gang sets both apps' Stop hook timeout
  to 7 days, so in practice the app quitting or updating ends it first (each app updates every day or two). There are
  no renewal turns. Earlier versions renewed Codex waits hourly; a Nov 29 test held a Codex desktop wait for 2.5 hours,
  through the Mac sleeping, and a message then woke it in 7 s.
- When a wait ends, the activity log says so with how long it listened, and the agent shows offline right away.
- A delivered wake should start a turn. If an agent sends no hook event for 3 minutes after a wake and hasn't read
  the messages, gang shows it offline and logs why. Nothing is re-sent, so nothing is done twice; the messages are
  still unread and reach it the next time it runs. A hook that reconnects after a hub restart doesn't repeat the
  end-of-turn checks either.
- Typing into a Codex chat that's listening works as usual. Codex slips your message into the open turn without telling
  gang, so the hub watches Codex's own log (read-only) for that and lets the turn go on within about a second. Before
  this, the chat sat at "Thinking" until you stopped it and sent again.

## Start
**New here? Read [docs/GUIDE.md](docs/GUIDE.md)**: requirements, install, what the hooks do, your first team and
lead, and when you need to step in.

Requirements: macOS, Node 24 or newer (TypeScript runs directly; no build step), and Claude Code (with its `claude`
command) and/or Codex. `gang init` checks these before changing anything, and `gang doctor` checks the whole setup
any time.

```bash
npm install
./bin/gang up        # from your project folder
```

`gang up` does everything in one step:
- installs the hooks and MCP if needed (backing up your configs first)
- puts `gang` on your PATH via `~/.local/bin`
- makes the hub start at login and restart if it crashes
- creates a team for the current folder if there isn't one
- opens the dashboard on the Add-agent wizard

Afterwards, run `gang up` in any project folder to start a team there.

- **Codex:** Settings → Hooks → trust the gang hooks. Do this again whenever gang adds hooks. Codex skips untrusted
  hooks silently; `gang doctor` and the Health tab tell you if any are untrusted.
- Sessions opened **before** gang was installed need reopening to get the gang tools.
- `gang autostart off` turns off the login item, and `gang uninstall` removes everything (the DB is kept).

## Your lead 🤙
Your **lead** is your own assistant chat (Claude or Codex, any folder) for one team. Ask it "anything need me?" or
"tell impl-1 to rerun with 8192" and it handles it, with no copying between the dashboard and the chat.
- **One per team:** each team (project) can have its own lead. A lead sees and acts on its own team only, and what
  that team's agents tell you goes to that lead. Its `team` argument defaults to its own team, and other teams are
  refused. A lead set up without a team covers every team that has no lead of its own.
- **Set up:** run `gang lead prompt --team <team>` (or, in the dashboard with that team selected, click "☆ Set up a
  lead") and paste the prompt into that chat. The prompt carries a one-time setup code, so the chat is that team's lead
  as soon as it reads it. A chat that registers without a code (an old prompt, or one used twice) waits for you to
  approve it from the purple banner or with `gang lead approve`. A new lead for a team replaces only that team's lead;
  `gang lead revoke --team <team>` removes it.
- **One `lead` tool:** for its team, it has the same powers as you in the dashboard (read everything; message, wake, tasks, decisions,
  pause, settings, jobs, join prompts). Responses are compact: `brief` returns only what changed since the last brief,
  plus anything waiting on you. The `gang-lead` skill (linked into `~/.claude/skills` and `~/.codex/skills`) teaches it
  to stay lean and confirm big actions.
- **As you, but labeled:** everything it does shows as *via lead*. Agents treat its messages as yours for coordination;
  anything destructive or out of scope still needs you directly. Its wakes count toward an agent's autonomy budget, and
  only you talking to an agent resets that budget. It never starts agents or answers permission prompts.
- **Follows through:** when it hands an agent something, it keeps listening (no renewal turns) until there's a
  real result: the task moving to review or done, or, without a task, the agent reporting something. A turn spent
  asking a teammate or waiting on a job doesn't count. An agent that stops without reporting is reminded once.
  Then the lead decides the next step and tells you. You can type to it while it waits (see below); the dashboard's
  "Let me type to the lead" button also ends the wait, and results still reach it later.
- **Hears everything agents tell you:** work it didn't hand out, and anything after an agent's first report (a
  "still running" followed by "done"). It keeps listening while any agent is mid-turn, and messages to you are passed to
  it in batches (about 20 s), so you shouldn't have to tell the lead that someone finished.
- **Team availability:** at the first message of a working session (after 30 minutes away), and whenever it changes, the
  lead gets one line per team: who is working, ready, offline or needs you. Offline agents with messages or open tasks
  waiting are listed together with how to reconnect each (a `codex://` link for Codex chats), so the lead asks you
  once. Work stays with the agent that owns it; the lead doesn't hand it to a ready agent just because the owner is
  offline.
- **Heads-ups:** when you message it, it gets what's new (including the text of anything agents told you). Optionally (in the lead dialog, or with
  its `set_wake` action), the hub wakes its chat when something needs you.

## Approvals
When an agent hits a permission prompt (Claude and Codex `PermissionRequest` hooks), its card shows **what** it wants to do,
for example "run `pip install …`", and which app and session to open. The header shows "N waiting for approval". If it
waits longer than 45 s (configurable), you get a macOS notification and an entry in your inbox. gang never answers the
prompt for you.

## Guardrails (per team: Team settings → Guardrails)
| | default |
|---|---|
| Autonomous turns: times an agent can be woken by teammates or jobs before it needs you (talking to it resets the count) | 10 |
| Wakes an agent can receive / send per hour | 12 / 20 |
| Ping-pong: two agents waking each other this many times each in 30 min holds the pair and alerts you | 3 |
| Messages an agent can send per 10 min | 40 |
| Running jobs per team; maximum job runtime | 4; off |
| **Pause** (header button or `gang pause`) and **quiet hours** | off |

While paused or in quiet hours, agents finish their current turn but don't listen for wakes, and teammates' wakes become plain
messages. Your own messages and wakes always work. When a guardrail stops something, you get a note in your inbox and a
notification (at most one per kind of guardrail per team every 10 minutes, so a busy team doesn't flood you).

## Use (dashboard)
1. **New team**: name it and choose folders with the folder picker, a pasted path, or "Start from a Codex project".
2. **Add agent**:
   1. Pick a role. A name is suggested.
   2. Choose **New session** or **Already working**. The second is for a session that already has work in it; it keeps its
      history and posts a summary of what it's doing.
   3. Click **Copy prompt** and paste it into the session. There's a button to open the team folder in Codex.
3. Watch the **Overview**:
   - agent cards
   - a readable activity feed, filterable by kind and agent
   - messaging or waking agents as yourself
4. Other tabs:
   - **Tasks**: a board with status, owner and dependencies
   - **Decisions**: record, replace, retract
   - **Jobs**: live progress and logs
   - **File claims**: see and release claims
   - **Health**: problems with gang's hookup to your apps, and how often you had to step in each day (typing
     “continue”, “check your inbox”, “are you done?”, or telling the lead someone finished), how many wakes
     actually reached their agent, and a snapshot of what gang knew each time you stepped in
5. **Inbox** (top right): messages addressed to you, plus team findings and decisions. Reply inline. Optional desktop
   notifications.
6. **N need you** (top bar): everything only you can do, in one list: permission prompts, chats to resume after a
   usage limit, agents a teammate or your lead is waiting on that aren't listening, and problems with gang.

## Keeping itself honest
- **Usage limits.** When an agent's plan runs out, its turn just stops and no hook runs, so only you can restart it.
  Gang spots it (Claude: the `StopFailure` hook; Codex: the usage-limit error in its transcript), shows the agent as
  out of usage until the reset time, tells the lead instead of leaving it waiting, and tells teammates who message it.
  You get one note when agents run out, and one when the limit resets, listing the chats to send “continue” to.
- **Status that drifted.** An agent shown as working whose turn already ended (an app closed mid-turn, an error) is
  corrected within a few minutes.
- **Health checks.** Gang relies on app behavior that isn't a public contract: hook timeouts, Codex's log and
  transcript formats. Every 30 minutes it checks its hooks are installed with the right settings and that those
  formats still look as expected, and tells you (once) if something broke after an app update. It also flags a Claude
  chat that still drops off call after 10 minutes (it needs reopening to pick up gang's hook setting), and a Codex
  agent that finishes turns while gang hears no hooks from it (Codex skipping hooks whose trust went stale).
- **App updates.** After `npm run smoke` passes, gang remembers the Claude Code and Codex versions it passed with. When
  an agent starts running a newer one (read from its transcript, so the desktop apps count too), the Health tab says
  so and suggests running it again. It's only a note: nothing runs and no agent is told.
- **Snapshots when you step in.** Each time you nudge an agent ("check your inbox", "continue", "are you done?",
  "X finished"), gang saves what it knew at that moment to `~/.gang/incidents/`, with its best guess at why: the
  agent wasn't listening and since when, wakes that never arrived, a message that never reached the lead, a recent
  hub restart. `gang incidents` and the Health tab list them; to dig in, ask Claude in this repo to look at them.

## CLI
The CLI mirrors the dashboard. Run `gang` for the full list.

| | |
|---|---|
| `gang up`, `gang open` | start everything for this folder; open the dashboard |
| `gang new <team> [folders…]`, `gang teams` | make and list teams |
| `gang join <name> [role] [--existing]` | print and copy the prompt that makes a session join |
| `gang ls`, `gang inbox` | agents in this folder's team; messages to you |
| `gang send <to> <msg…> [--no-wake]`, `gang wake <to>` | message or wake an agent as you |
| `gang run [--as <agent>] [--notify wake\|message\|none] -- <cmd…>`, `gang jobs` | long jobs tracked by the hub |
| `gang lead`, `gang lead prompt` | your lead; the one-paste prompt that sets one up |
| `gang pause`, `gang resume` | stop or allow agent-initiated wakes for a team |
| `gang doctor`, `gang incidents` | check this Mac's setup; times you had to step in, with gang's guess at why |
| `gang uninstall` | remove everything gang installed |

## Uninstall
`gang uninstall` removes gang's hooks, MCP entries, skill links, login item and PATH link, and leaves your own settings
as they were (`test/install.test.ts` checks this against a throwaway home folder). Backups are in `~/.gang/backups/`,
and the hub DB stays in `~/.gang/gang.db`.

## Layout
- `src/core.ts`: hub logic (teams, agents, messages, wakes, tasks, decisions, claims, hooks)
- `src/watch.ts`, `src/limits.ts`, `src/health.ts`: background checks (usage limits, status drift, gang's health)
- `src/lead.ts`: the lead's tool (briefings, acting as you) and its join prompt
- `skills/gang-lead/`: the lead skill
- `src/meta.ts`: session titles, models and app info from Codex's state DB and Claude transcripts
- `src/jobs.ts`: job runner
- `src/server.ts`: HTTP API, join prompts, dashboard server
- `src/mcp.ts`: stdio MCP shim
- `src/hook.ts`: hook shim
- `src/transcripts.ts`: transcript normalizer
- `src/install.ts`: `gang init` / `gang uninstall`
- `src/doctor.ts`: requirement checks, Codex hook trust, `gang doctor`
- `src/versions.ts`: which app versions agents run, and which the smoke test last passed with
- `src/incidents.ts`: step-in snapshots (`gang incidents`)
- `scripts/smoke.ts`: the real-app smoke test
- `web/index.html`: dashboard
- `docs/`: research, design, spike and live-test results

## Tests
- `npm test` (about 40 s, no real apps, no usage): unit tests, plus end-to-end runs with a real hub, MCP server and
  hook processes standing in for the apps. Each run uses its own hub on another port and its own temp `~/.gang`.
- `npm run smoke` (about a minute, a few short turns of real usage): the real `codex exec` and an interactive
  `claude` (in a hidden terminal, never on screen) join a throwaway team on a separate hub, hand work across, listen,
  and get woken by each other's replies. It catches app updates that changed hook, MCP or waiting behavior, so
  run it when the Health tab says an app updated. A pass records the versions in `~/.gang/smoke-pass.json`.
