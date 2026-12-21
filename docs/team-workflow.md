# Project teams (mission workflow)

This guide documents the earlier mission and project team workflow. For the task-based native desktop, see [Using the AO task workspace](task-workspace.md) and the [agent task CLI](task-cli.md).

## Usage model

- **Project.** A folder plus its datashard area: the repository AO manages and
  the llmwiki namespace bound to it by `.llmwiki.json`. Every agent works under
  one project.
- **Orchestrator.** The project's primary agent and main thread. It
  coordinates the team, gives final mission sign-off, and backfills datashard
  edits agents leave behind.
- **Threads.** Loose work, started by the Principal from one ask. A thread is a
  single worker with no supervisor, roster, or sign-off that talks to the rest
  of the team through the mailbox. The Principal picks its agent.
- **Missions.** Longer-running, hardened work. A mission is defined with the
  planner as a draft, or directly with the orchestrator, and is carried out by
  a **chief**, who either implements it or delegates bounded tasks to a crew of
  workers. The mission spec names the exact staffing. The orchestrator itself
  can also supervise a mission directly.
- **Promotion** is the bridge between the two. Any open thread can become a
  mission draft without losing its ask, its starting context, or its
  conversation. See [Promote a thread](#promote-a-thread-to-a-mission).
- **Agent choice.** For every thread and every team agent (orchestrator,
  planner, chief, worker) the Principal picks a harness (Claude Code, Codex,
  Gemini CLI, or Muse), an interface, and optionally a model. See
  [Choose the agent](#choose-the-agent).
- **Datashard.** Every agent starts with project context from datashard and may
  write, commit, and push it freely. Nothing enforces it; the orchestrator only
  backfills gaps. See [llmwiki and datashard](#llmwiki-and-datashard).
- **Authority.** Only a task's supervisor (or the Principal) signs it off; see
  [team-authority.md](team-authority.md). Everything runs on one host today.

This fork adds a Python workflow service for project orchestrators, mission chiefs,
specialized workers, persistent mail, and llmwiki/datashard knowledge. AO owns
native Codex processes, conversations, worktrees, and agent recovery. The existing
daemon API serves the new Project teams page in the desktop and browser GUI.

Chiefs use AO's native worker runtime. Their team tier defines their authority in
the workflow. Each project team has one orchestrator, optionally one planner, and
any number of chiefs and workers. Custom roles have a fixed tier and their own
standing instructions.
## Choose the agent

The Principal chooses the agent for every thread and every team agent, so each
mission role (orchestrator, planner, chief, worker) can run on a different one.
A choice is three fields, stored with the agent and used on every launch and
resume:

| Field | Values |
| --- | --- |
| `provider` | `claude-code`, `codex`, `gemini`, or `muse` |
| `mode` | `chat` or `tui` (Gemini and Muse are `tui` only) |
| `model` | Optional model ID passed to the harness, such as `claude-opus-5-5` or `gpt-5.5`. Blank keeps the harness's default model. |

AO does not check the model ID against a catalog; an ID the harness does not
know fails the launch, and the error shows on the agent. A promoted thread keeps
its harness, interface, and model. The New thread box and the Spawn agent dialog
both have a Model field; the thread box remembers the last choice per project.
There is no per-agent endpoint setting: each harness uses its own login and
configuration.

Team providers are Codex (Terminal UI and Chat), Muse Code (Terminal UI),
Gemini CLI (Terminal UI), and Claude Code (Terminal UI and Chat). All receive the team mailbox hooks and
llmwiki/datashard instructions. On Windows, Muse is discovered on PATH or at
`%LOCALAPPDATA%\Programs\muse\muse.cmd`. Claude Code is discovered on PATH, at
its native install location, or via npm/Homebrew, and authenticates with a
Claude login (subscription, API key, or Bedrock/Vertex). Claude Chat runs the
`claude-agent-acp` adapter under AO-packaged Node and requires the native
`claude.exe` on Windows (npm `.cmd` shims are rejected); headless installs can
point `AO_CLAUDE_ACP_COMMAND`/`AO_ACP_RUNTIME_DIR` at a runtime. For unattended
Claude agents (fixtures, labs), use `accept-edits` permissions plus a settings
`permissions.allow` list for the shell commands the agent needs: `ao team` CLI
calls otherwise stall on approval dialogs, and `bypass-permissions` hangs
Claude TUI startup instead of skipping it (observed with Claude 2.1.330).

Gemini CLI is discovered on PATH, via npm, or at Homebrew's location, and uses
its own Google login or API key. The model field becomes `gemini --model`.
Gemini has no Chat driver in AO yet (its ACP mode has not passed AO's
conformance gate), so team Gemini agents run in the Terminal UI. Known gaps:
Gemini has no event for a turn that ends on an API error, so a turn stopped by
a quota or rate limit fires no AfterAgent and the session keeps reading Active
until its next prompt; the daemon does not wake it in that state. Gemini also
receives AO's system prompt through BeforeAgent on every prompt, so its team
instructions arrive twice per prompt (once in the system prompt, once from the
mailbox hook).

## Run the desktop app

Use Python 3.11+, Git, Node 24+, Go 1.27.4+, authenticated Codex and Claude Code
CLIs where those providers are used, and llmwiki installed in the selected
Python environment. An adjacent `llmwiki/src` checkout can also supply the
engine through `AO_LLMWIKI_SOURCE`.

Install dependencies from the repository root.

```sh
npm ci
npm ci --prefix packages/product-ui
npm ci --prefix frontend
python scripts/team-desktop.py --build
```

The first build uses AO's standard Electron Forge package pipeline, including its
native preload bridge, folder picker, bundled Go daemon, and runtime resources.
It can take several minutes. Subsequent launches open the compiled app directly,
without rebuilding Go or starting Vite.

```sh
python scripts/team-desktop.py
```

On Windows, add `--shortcut` once to create an **Agent Teams** desktop shortcut.
The shortcut uses the selected environment's `pythonw.exe`, so no PowerShell window
is needed. It keeps its data directory and memory settings in
`desktop-launch.json` under the chosen state directory. The launcher configures
Python and an adjacent llmwiki source checkout for the native daemon; Python and
llmwiki remain explicit runtime dependencies.

The team launcher opens **Project teams** directly. It opens on **Missions** and
also provides **Planning**, **Agents**, and **Org chart** views. Agents show their
supervisors, current task and mission, and session controls. The org chart shows
project-level planner/orchestrator, chiefs and their missions, and the workers
reporting to each chief. Defining missions or roles directly, sending a message,
the role definitions, and the full message log sit under **More**. Editors open as
dialogs and derive record IDs from the name you type.

In the main sidebar, an expanded team project lists **Needs you** first (tasks
to review, missions to sign off or submit, drafts ready to release, and agents
that failed to start), then the orchestrator, then each live mission with its
chief and workers, then agents not on a mission, then the planner under
**Plan**. Selecting a thread opens its conversation or terminal; selecting a
Needs you row opens Project teams on that project and tab.

Desktop and browser launchers default to the same `~/.ao/team-dev` project state.
Close the browser launcher with Ctrl+C before switching to the desktop app, so
Electron can start and supervise its bundled daemon. Use `--data-dir`, `--port`,
and `--memory-root` to select other state. Quit the app through its normal desktop
quit command; Electron owns daemon shutdown. `--build-only` builds without launch.
Local packages use this fork as their update source via `AO_RELEASE_REPO`.

## Browser development mode

`python scripts/team-dev.py` now opens the desktop app for compatibility with
existing launch commands. Use `python scripts/team-dev.py --browser` for browser development. Native
desktop actions such as the folder picker use Electron's preload bridge, so use
the desktop app for native folder browsing. The team page also accepts a typed
repository path, including in browser mode.

The browser launcher builds AO and starts the daemon and Vite on loopback. Use `--data-dir`,
`--port`, `--gui-port`, `--memory-root`, `--no-browser`, and `--skip-build` as needed.
Logs are `daemon.log` and `gui.log` under the selected development directory.
The launcher can use portable Windows tools installed under `.cache/toolchains`.

For a packaged desktop or independently launched daemon, set `AO_TEAM_PYTHON` to
the Python executable. Set `AO_LLMWIKI_SOURCE` to llmwiki's `src` directory if the
package is supplied from source. Datashard defaults to the `LLMWIKI_MEMORY_ROOT`
environment variable. On Windows, team requests also read the current user/system
environment setting when it is absent from the daemon's inherited environment.
An explicit project override takes precedence. If no variable or override is set,
llmwiki uses its existing binding or standard `~/.llmwiki-memory` location. A root
must contain the namespace identified by an existing project's binding; choosing
an empty datashard does not move or recreate existing project memory.

For example, to configure this Windows user's existing datashard:

```powershell
[Environment]::SetEnvironmentVariable('LLMWIKI_MEMORY_ROOT', 'C:\path\to\datashard', 'User')
```

## Create a team

1. In Project teams, use Add project. Browse for a folder in Electron or enter
   the repository path, then choose Add project folder. The repository needs an
   initial Git commit. Registration opens team setup without starting agents.
2. Open Project teams and select the project.
3. Enable its team. This validates llmwiki and creates a stable `.llmwiki.json`
   binding if the project needs one. Existing namespaces are preserved.
4. Spawn an orchestrator, then chiefs under it and workers under their chiefs.
   Choose a role, a provider (Codex Terminal UI/Chat, Muse Terminal UI, Gemini
   CLI Terminal UI, or Claude Code Terminal UI/Chat), and optionally a model.
5. Use Create planner to add a project planner, normally in Chat mode. Open its
   conversation through Work with planner. Request mission planning with a draft
   ID and goal, then refine the brief, acceptance criteria, constraints, and plan
   together. The planner saves revisions in the Planning tab.
6. Review the latest draft, choose a chief, and Release mission. Only the Principal
   can release it. Drafts have no execution tasks or active mission until
   release. The approved plan is copied into the mission and remains available.
   Define mission also remains available for direct creation of an active mission.
7. Chiefs assign bounded worker tasks,
   inspect verification evidence, and accept or return worker submissions.
8. A chief submits a mission after all its tasks are accepted. The assigned
   orchestrator approves it or requests changes. Reviews require the current
   revision and feedback. Final prose alone does not change workflow state.

The GUI shows launch errors, pending mail, submission evidence, feedback, and
revision numbers. Pause dispatch suspends launches and idle wakeups. Stop agent
also stops the native agent. Resume retries failed launches or resumes a stopped
native conversation. Open session uses AO's existing conversation or terminal UI.

## Threads

Threads are the default way to start work. On the **Threads** tab (or **New
thread** in a team project's sidebar), type what you want to work on and choose
a provider, interface, and optional model. The first line becomes the thread's title. On a
project without a team, starting the first thread enables the team, which
connects the project to its datashard memory.

A thread is one agent of the `thread` tier: no supervisor, roster, or sign-off.
At creation, the team layer snapshots the project's datashard context (the
namespace's `index.md` and llmwiki `memory-context` matches for the ask, about
12,000 characters at most) and stores it with the thread. The agent receives it
in its system prompt and at SessionStart, and starts with the ask as its first
prompt. If memory is unavailable the thread still starts and the snapshot says
so. **Started with** on each row shows the ask and the snapshot.

Thread agents write and push datashard themselves, like every other agent.
**Close** stops dispatch for the thread and backfills: it commits and pushes
any tracked memory edits the thread left behind. **Reopen** resumes it. In the
sidebar, open threads list first under **Threads**, then the mission team under
**Team**.

### Promote a thread to a mission

When loose work turns out to need a hardened mission, promote the thread
instead of starting over. **Promote to mission** (`thread-promote`):

1. Creates a mission draft whose plan carries the thread's original ask and the
   datashard context it started with. The draft records the thread it came from
   (`thread`), and Planning shows "Promoted from thread …".
2. Makes the thread's agent the draft's author, so it can keep refining the
   objective, criteria, and plan with you through `draft-update`. Its harness,
   interface, model, and conversation are unchanged.
3. Optionally, with a `supervisor`, moves the agent into the mission team as a
   worker under that chief or the orchestrator and staffs it on the draft. It
   keeps its conversation and now gets mission instructions.
4. Marks the thread `promoted`. It stays visible with a link to its draft.

Nothing executes until you release the draft from Planning, exactly as for a
planner's draft. Only the Principal promotes.

| Operation | Arguments |
| --- | --- |
| `thread-create` | `thread`, `prompt`, optional `title`, `provider`, `mode` (default `chat`), `model` |
| `thread-close` | `thread` |
| `thread-reopen` | `thread` |
| `thread-promote` | `thread`, `draft`, optional `objective`, `criteria`, `supervisor` |

Only the Principal starts, closes, reopens, or promotes threads.

## Configure the project organization

The project Board also reflects the saved organization: worker session cards are
nested beneath their chief's card. The group stays in the chief's board column;
each worker keeps its own status badge, and the column count includes nested
workers. If the supervisor has no visible board card, its workers remain visible
on their own. Each registered agent card lists its current mission IDs from
explicit mission staffing (including blocked or submitted missions awaiting
review); approved missions are excluded. A staffed chief sees its missions and
each worker sees only the missions naming that worker. Team assignments refresh
with the project state. Ordinary, remote and cloud boards keep their existing
presentation when local team metadata is unavailable.

Mission specs explicitly record `chief` and `workers` (a list of agent IDs).
In Planning, choose the responsible chief and check the named workers under
Mission staffing. A draft can stay incomplete while you discuss the goal, but
release requires a chief and at least one worker reporting to it. The released
mission preserves that roster. Direct mission creation requires the same staffing.

Chiefs can assign execution tasks only to that mission's listed workers. Project
membership alone does not grant task eligibility. A worker can be staffed on
several missions under the same chief, but can have only one unfinished task.
Missions display their staffing even before tasks exist, and the org chart lists
the roster beside each mission. Use Edit staffing on a current active or blocked
mission to change the roster; existing unfinished tasks prevent removing their
worker. Staffing edits require the Principal or assigned orchestrator and the
current mission revision. CLI/API: `mission-staff(mission,revision,workers)`.

Transferring a mission moves the entire roster, including workers with no task
yet, when explicitly selected. A worker staffed on another open mission cannot
move until its other staffing is revised. Workers staffed on open missions cannot
be moved individually. Existing task assignments are retained during migration and
used to populate legacy mission rosters. Legacy drafts with no roster require
staffing before release; legacy missions with no tasks require staffing before
new task assignment. No workers are inferred from the org chart.

The Org chart tab is the project's saved organization. It shows the planner and
orchestrator at project level, each chief under its orchestrator, the chief's
missions, and the workers reporting to that chief with their unfinished tasks.
Use Spawn agent to choose custom roles and supervisors when adding team members.
The planner collaborates with you and has no execution authority.

Move worker changes an idle worker's chief with a revision check. A worker with
unfinished work stays with its mission. Transfer mission can move an active or
blocked mission to another chief. When tasks remain unfinished, explicitly select
the option to move those workers too. The transaction changes the chief, worker
supervisors, and unfinished task revisions together, then notifies the affected
agents. The previous chief loses review authority; stale reviews fail. The final
orchestrator remains unchanged. Missions under final review or already approved
cannot be transferred. Accepted tasks and their historical evidence are retained.

Each project has its own planner conversation, drafts, roles, reporting lines,
missions, and mailbox. Switching the project selector selects that project's
organization. Existing team databases upgrade additively on first use.

## Authority and the Principal

The Principal is the human who owns the project. The desktop GUI and any
`ao team` call made outside a managed agent session act as the Principal, and
the runtime records those actions under the Principal's own identity
(`principal`), never as an agent. Every permission lives in one table; see
[team-authority.md](team-authority.md). The Principal can approve, return, or
submit in place of the role that normally owns the step. The event records
`in_place_of`, and that agent is notified. `principal-set(name)` sets the name
the GUI and agent instructions show.

## Agent and CLI operations

`ao team` resolves its project through `--project`, `AO_PROJECT_ID`, the current
`AO_SESSION_ID`, or the working repository. Inside managed sessions, the daemon
derives the team identity from the native session ID. Cross-project requests and
role-invalid transitions fail. Local AO callers operate within the existing
single-user loopback trust model.

```sh
ao team --project my-project enable
ao team --project my-project status
ao team inbox
ao team act agent-add --file agent.json
ao team act mission-create --file mission.json
ao team act task-assign --file task.json
ao team act submit --file submission.json
ao team act review --file review.json
ao team export
```

Each argument file is one JSON object. These are the operation arguments.

| Operation | Arguments |
| --- | --- |
| `enable` | Optional `memory_root` |
| `principal-set` | `name` (Principal only) |
| `role-add` | `role`, `tier`, `instructions` |
| `agent-add` | `agent`, `role`, optional `parent`, `provider` (`codex`, `muse`, `gemini`, or `claude-code`), `mode` (`tui` or `chat`; `muse` and `gemini` only support `tui`), `model` |
| `agent-control` | `agent`, `action` (`pause`, `resume`, `cancel`) |
| `mission-create` | `mission`, `chief`, `objective`, `criteria` |
| `draft-create` | `draft`, `objective`, optional `criteria`, `plan`, `chief` |
| `draft-update` | `draft`, `revision`, `objective`, `criteria`, `plan`, optional `chief` |
| `draft-release` | `draft`, `revision` (Principal only) |
| `agent-reparent` | `agent`, `parent`, `revision` (worker's current org revision) |
| `mission-reassign` | `mission`, `chief`, `revision`, optional boolean `move_workers` |
| `task-assign` | `task`, `mission`, `worker`, `objective` |
| `submit` | `kind` (`task` or `mission`), `record`, `revision`, `result`, `evidence` |
| `review` | `kind`, `record`, `revision`, `approve` (boolean), `feedback` |
| `block` | `kind`, `record`, `revision`, `reason` |
| `unblock` | `kind`, `record`, `revision` |
| `send` | `recipient`, `subject`, `body`, optional stable retry `key` |
| `ack` | `message` |

A role definition might contain the following object.

```json
{"role":"test-engineer","tier":"worker","instructions":"Verify assigned behavior and report reproducible test evidence to the chief."}
```

A submission contains evidence the reviewer can check.

```json
{"kind":"task","record":"verify-parser","revision":1,"result":"Parser handles the requested inputs.","evidence":"Targeted parser tests passed. See the task's recorded command output."}
```

## Durable mail

Python owns `AO_DATA_DIR/teams/<project-id>/team.sqlite3`. Role definitions, native
session mappings, missions, tasks, messages, receipts, operation journals, and
audit events are transactional local records. Mail send retries can use stable
deduplication keys. Workflow changes and their notifications commit together.

SessionStart, UserPromptSubmit, PostToolUse, and Stop mailbox hooks surface mail
on every managed provider: Codex carries them as session flags (Chat launches
also inspect the thread's hook list and trust only the four exact mailbox
commands), Muse loads them from a managed hooks file, and Claude Code installs
them into the worktree `.claude/settings.local.json` for both Terminal UI and
Chat (SDK sessions execute settings hooks). Gemini CLI installs them into the
worktree `.gemini/settings.json` under its own events: `ao team hook` maps
BeforeAgent to UserPromptSubmit, AfterTool to PostToolUse, and AfterAgent to
Stop, and answers under the Gemini event name. A blocked AfterAgent makes Gemini
retry the turn with the pending mail as its next prompt. User hook settings
remain untouched.
An explicit recipient acknowledgement records handled or durably delegated mail.
Reading an inbox records delivery. A Stop hook continues a turn while mail remains
pending; it never holds a turn for memory. The daemon also wakes idle sessions from
durable state, covering mail that arrives after Stop or during daemon downtime.
Paused and unavailable agents retain their pending mail. Failed launches retry
with backoff and pause after three attempts, with the error shown in the GUI.

Mail is delivered at least once. Agents should make side effects idempotent and
acknowledge by message ID. A handled receipt and task acceptance are separate
records. Use `ao team export` for all communication and audit events.

## llmwiki and datashard

Datashard follows one rule for every tier: agents are bootstrapped from it, may
write, commit, and push it freely, and nothing enforces either. The
orchestrator only backfills gaps.

- **Bootstrap.** Every agent starts with the project's datashard context (below).
- **Write and push freely.** Agents commit and push their own edits with
  `memory-commit` and `push: true`, or with git in the datashard checkout. The
  team protocol grants this as standing authorization. No hook blocks a turn on
  uncommitted memory.
- **Backfill.** When work is signed off, the orchestration runtime commits and
  pushes any tracked memory edits the agent left behind: an accepted task
  backfills its worker, an approved mission backfills its supervisor, and a
  closed thread backfills the thread. The event log records `memory.backfilled`
  or `memory.backfill-failed`; a failed backfill or push never blocks the
  sign-off. Returned work is not backfilled. Edits made outside the team bridge
  (plain git) are not tracked, so the agent commits those itself.

Every managed agent receives its role, the team protocol, and its selected
project's memory policy in the system prompt. Every agent also starts with
project context from datashard: the memory index plus llmwiki `memory-context`
matches for the objectives of its open missions, tasks, and drafts (threads use
their ask). Mission agents get it refreshed at each SessionStart, so it follows
their current work; it is not repeated on every prompt. Restore and lifecycle hooks refresh
those instructions. The Python bridge calls the existing llmwiki storage engine,
preserving namespaces, provenance, revisions, lifecycle states, and evidence.

Use an existing Git-backed datashard when available. For a new memory directory,
enable the team first to create its policy and namespace, then initialize Git,
configure the commit identity, and commit that initial skeleton before assigning
memory-writing work. The memory bridge requires Git and deliberately leaves
repository identity and initial policy review to its owner.

| Operation | Arguments |
| --- | --- |
| `memory-policy` | None |
| `memory-search` | llmwiki search arguments, including `query` and optional `scope` |
| `memory-read` | `record_id`, optional `offset`, `max_chars` |
| `memory-context` | `query`, optional context arguments |
| `memory-related` | `memory_id`, optional `limit` |
| `memory-write` | `record`, optional `memory_id`, `expected_revision` |
| `memory-capture` | `relative_path`, `origin`, `title` |
| `memory-lint` | None |
| `memory-commit` | `message`, optional boolean `push` (any agent may push) |
| `memory-recover` | None |

Worker memory operations create or verify the worktree binding against the
original project identity. Source capture uses that worker's working tree.
Search before writing, verify stale knowledge, preserve evidence, and use revision
checks for updates. Durable decisions belong in datashard alongside their sources.

Memory mutations are journaled before crossing into the memory repository.
`memory-commit` stages attributable page, source, and event paths and uses Git's
path-limited commit behavior to preserve unrelated staged edits. Intervening or
preexisting edits require reconciliation. After an interruption, `memory-recover`
reconstructs attributable operations. If attribution is incomplete, review the
memory diff, commit the operation's changes manually, then retry recovery.
Read-only turns need no commit. Any agent may push.

## Context updates for running agents

Agents keep the instructions and datashard context they started with. To make
agents that are already running pick up a change without restarting them,
post a context-update notice to every running agent's mailbox:

```sh
ao team broadcast --reason "Datashard policy revised"
```

The daemon also broadcasts once per team project each time it starts, so a
deploy or daemon restart reaches agents that stayed up through it. Code changes
to the daemon, tools, or hooks still need that restart.

Each agent with a native session that is not cancelled gets one notice. The
next SessionStart, UserPromptSubmit, or PostToolUse hook injects a freshly
built role, memory policy, and datashard context (threads get a fresh snapshot
for their ask; the stored **Started with** snapshot is unchanged) and
acknowledges the notice. Notices never wake an agent, never count toward its
wake, and never block Stop, so idle, paused, or capped agents are not
reawakened in a loop. They see the update on their next prompt or tool call. A
newer broadcast supersedes notices an agent has not received yet. The
Principal and the orchestrator may broadcast (`context-broadcast(reason)`).
The event log records `context.broadcast` and each `context.delivered`.

## Portability and module boundaries

The Go service embeds the Python package and extracts a versioned runtime under
AO's data directory. It invokes an argument array through AO's process helpers,
including hidden windows and child-tree cancellation on Windows. Python uses its
standard library for SQLite, filesystem access, JSON, and platform-specific locks.
Python and llmwiki are explicit runtime prerequisites on each machine.

The Python database is independent of AO's native database. Use the daemon API
for native session changes. Preserve `.llmwiki.json` project IDs when moving or
cloning projects, select the memory repository on the new machine, and reconfigure
machine-specific executable paths. Keep live databases local. Stop the daemon
before copying runtime databases and logs for backup.

## Verification

```sh
python -B -m unittest discover -s backend/internal/service/team/python -p test_team.py
cd backend
go test ./internal/service/team ./internal/httpd/controllers -run 'TestTeam|TestEmbedded'
go test ./internal/adapters/chatdriver/codexappserver -run TestAppServerTeam
go test ./internal/adapters/agent/muse ./internal/adapters/agent/claudecode ./internal/adapters/agent/gemini
go test ./internal/cli -run TestTeamHook
go test ./internal/session_manager -run 'TestChatSpawnInstallsClaudeTeamHooks|TestChatSpawnInstallsNoTeamHooks|TestTeamEnvironment'
AO_LIVE_CLAUDE_ACP=1 go test ./internal/adapters/chatdriver/claudeacp -run 'TestLiveClaudeChat'
```

Run frontend typechecking and the TeamView tests through the existing frontend
scripts. Regenerate OpenAPI and TypeScript API definitions with `npm run api`
after changing the Go contract.
