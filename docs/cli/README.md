# AO CLI

The `ao` CLI is a thin Go/Cobra client for the local Agent Orchestrator daemon.
It opens the desktop app and discovers, inspects, or stops its daemon through the
loopback HTTP surface and the `running.json` handshake. It must not open SQLite
directly or call runtime, workspace, tracker, or agent adapters in-process.
Two offline exceptions work without the daemon: `ao triage` resolves agent
executables and launches a local agent, and `ao import` reads a legacy install
into the database while the daemon is stopped. Both are described below.

When using the CLI directly from a shell, make sure the daemon is running first
by opening the desktop app, running `ao serve`, or running `ao service install`. Product commands such as
`ao agent ls` and `ao spawn` call the loopback daemon and will fail with a
"daemon is not running" error if no `running.json` points at a live process. From
a source checkout, build and run the local binary explicitly, for example:

```bash
cd backend
go build -o ./bin/ao ./cmd/ao
./bin/ao agent ls
```

## Current commands

Product commands use daemon HTTP routes. The offline `ao triage` and `ao import` commands are the exceptions. Run `ao <command>
--help` for the authoritative flag shape.

### Daemon control

| Command                       | Purpose                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ao start`                    | Open the desktop application, downloading a release if necessary; the app supervises its daemon.                                                                        |
| `ao stop`                     | Gracefully stop the daemon via loopback `POST /shutdown` after verifying daemon identity.                                         |
| `ao serve` / `--json`         | Reuse the daemon serving this data dir, or start the hidden `ao daemon` detached (headless, no `AO_OWNER`) and wait for `/readyz`; `--foreground` runs or watches it in process. |
| `ao service install/status/uninstall` | Keep `ao serve --foreground` running as a launchd user agent (macOS) or systemd user unit (Linux); never needs sudo. |
| `ao setup` / `--json` | One-command setup: the `ao serve` start path, `POST /api/v1/agents/readiness/ensure` + `POST /api/v1/agents/{id}/probe` (fix from `GET /api/v1/agents/auth-plans`), `GET /api/v1/system/github-auth`, `POST /api/v1/projects` (or reuse; `PUT /api/v1/projects/{id}/config` for a no-remote default branch), and `ao task start` with `--start`. Exit 0 ready, 10 needs a person, 1 failed, 2 usage, 3 task waiting on the user, 4 task submitted but the wait ended first (queued or interrupted; do not resend). `--check`/`--dry-run` write nothing. |
| `ao status` / `--json`        | Report daemon state from `running.json`, process liveness, `/healthz`, and `/readyz`.                                             |
| `ao doctor` / `--json`        | Check config, data directory, DB-file presence, daemon state, `git`, and (on Darwin/Linux) `tmux`; on Windows conpty is built in. |
| `ao completion <shell>`       | Generate completions for `bash`, `zsh`, `fish`, or `powershell`.                                                                  |
| `ao version` / `ao --version` | Print build metadata.                                                                                                             |
| `ao daemon`                   | Run the daemon in the foreground (normally supervised by the desktop app or an OS service manager).                               |
| `ao login` / `ao logout` | Sign in to your Orchestrator account from this machine, or forget that sign-in. |
| `ao hosts` | List your account's machines and whether each is online; `--host NAME` runs `task`, `session`, `project`, `send`, `orchestrator`, `pr`, `review`, `automation` or `search` on one of them. |
| `ao remote`, `ao remote on\|off` | Show, turn on, or turn off this machine's authenticated remote access through the local daemon. |
| `ao mcp` | Serve Orchestrator's tools over stdio MCP to an agent you start outside the app. The agent's MCP client starts it. |
| `ao skills install` | Install the `using-ao` skill, the guide to these commands, for an agent you start outside the app. |

For a self-hosted machine, use the [host setup command](../self-hosted-remote.md)
to install the daemon with its Claude Chat runtime and start the OS user
service. With `cloudflared` installed, setup `--tunnel` turns on tunnel-only
access: its authenticated listener binds only to loopback. At a terminal it
then runs `ao remote on`; otherwise, or when the sign-in does not finish, it
prints the host ID, address, and a one-time pairing code for
**Settings → Remote hosts** on another desktop. Until the machine is linked to
an account, it uses a quick tunnel whose address changes on restart.

`ao remote on` serves this machine through a Cloudflare tunnel and adds it to
your account, signing in first when needed. Once linked, it moves to a fixed
address, and every device signed in to the account lists it within about 30
seconds. `--lan` keeps the LAN listener too; `--lan-only` serves only the LAN
and needs no account. `--label` sets the name devices show (default: the name
the account already has for the machine, else the hostname). Running it again
prints the current details and a new pairing code without rotating the
password. `ao remote pair` prints another code, and `ao remote devices` lists
and revokes paired devices. The LAN listener uses plain HTTP; do not publish
its port directly to the internet. Cloudflare terminates tunnel TLS and can see
its traffic.

`ao login` prints a sign-in link and a QR code, then waits up to 5
minutes. Open the link on any device, check that it shows the same code, and
sign in. The CLI keeps the sign-in in `cli-login.json` in the data directory
(mode 0600), so `ao hosts` and `--host` can reach the account's machines; `ao
logout` deletes it. `login` does not add this machine to the account; `ao
remote on` does. To move the machine to another account, sign in to that one
with `ao login`, then run `ao remote on`. `--no-qr` prints only the link. An
agent without a terminal runs these in the background and reads their output;
see [Set up a VM as an agent](../self-hosted-remote.md#set-up-a-vm-as-an-agent).

Releases before these commands name them `ao remote-host status`, `enable`,
`disable`, `link`, `pair`, `devices` and `require-device-credentials`, and have
no `ao login` or `ao hosts`. Newer releases still accept `ao remote-host` for
now and print the new name.

### Orchestrator Cloud

`ao cloud` works with AO Cloud directly, without the desktop app or the local
daemon, so it also runs on a VM or over SSH.

| Command | What it does |
| --- | --- |
| `ao cloud login [--qr] [--org <org>]` | Sign in with a code you approve on any device. |
| `ao cloud logout` | Forget this CLI's sign-in. |
| `ao cloud whoami` | Show the user, active organization and AO Cloud URL. |
| `ao cloud org ls` / `org use <org>` | List organizations; set the active one by id or slug. |
| `ao cloud agent spawn --harness <h> <prompt>` | Start a standalone agent (no project or repository). `--model`, `--effort`, `--name`, `--approval-mode`, `--provider`, `--wait`. |
| `ao cloud session ls [--project <id>] [--limit N]` | List cloud sessions, newest first. |
| `ao cloud session get/kill <sessionId>` | Show or stop a cloud session. |
| `ao cloud session send <sessionId> <message>` | Send a message to a cloud session. |
| `ao cloud session create --project <p> --prompt <task>` | Start a cloud worker or orchestrator on a project; also `wait`, `interrupt`, `transcript`, `resume`, `rename`, `open`. |
| `ao cloud project`, `automation`, `github`, `account`, `key`, `limits`, `usage`, `artifact`, `cli-sessions` | Everything else the app does with AO Cloud. |

The full reference, service keys (`AO_API_KEY`) for scripts and CI, limits and exit
codes are in [cli-cloud.md](../cli-cloud.md).

Every command takes `--json`, `--org <org>` (for one call) and `--cloud-url`.
`ao cloud login` signs in to `--cloud-url`, else `AO_CLOUD_URL`, else the
daemon's AO Cloud setting, else `https://api.aoagents.dev`. The sign-in is kept
in `cloud-cli-auth.json` (mode 0600) under the AO state dir, apart from the
sign-ins of `ao login` and the desktop app, and is renewed automatically. Every
other command uses the URL saved at sign-in, even if the daemon's setting
changes later; a `--cloud-url` or `AO_CLOUD_URL` naming another AO Cloud is
refused until you sign in there.

`agent spawn` and `session send` send a new `Idempotency-Key` each run unless
you pass `--idempotency-key`. To be able to retry safely, choose a key yourself
on the first attempt and keep it. If that attempt fails unclearly, for example
with a timeout, rerun the same command (same target and content) with the same
key: AO Cloud returns the first result instead of starting a second agent or
sending the message twice.

### Orchestrator file

An `orchestrator.yaml` in the repository describes its AO Cloud projects,
automations and recipes as code. Reference:
[../orchestrator-file.md](../orchestrator-file.md).

| Command | What it does |
| --- | --- |
| `ao init [--template basic] [--force]` | Write a commented starter file at the repository root. |
| `ao validate [--offline]` | Check the file; problems carry line and column; exit 2 when invalid. |
| `ao export [--out <file>]` | Write the organization's projects and automations as a file. |
| `ao plan [--prune]` | Show what `ao up` would create, update, adopt or delete. |
| `ao up [--yes] [--prune]` | Apply it; only what the file names, deletion only with `--prune`. |
| `ao run <recipe> [--yes] [--dry-run] [--item <item>]` | Run a recipe once per item, in AO Cloud or on this machine. |
| `ao run ls` / `status <id> [--watch]` / `resume <id> [--budget]` / `cancel <id> [--yes]` / `usage [--from] [--to]` | Follow and steer cloud runs; minutes per run. |

Each takes `-f <file>` and `--json`; those that read AO Cloud take `--org` and
`--cloud-url` like `ao cloud`.

### Report a problem

`ao triage` collects bounded, redacted diagnostics and opens Claude Code
or Codex to draft a report. It works with the daemon down and never starts it.
Files go under `$AO_DATA_DIR/triage` when set, otherwise `~/.ao/triage`.
After the agent exits, review the text and answer `[y/N]` before posting.
See the [command reference](../../backend/internal/skillassets/using-ao/commands/triage.md).

### Import from a legacy install

`ao import` reads the old flat-file store (`~/.agent-orchestrator`, or `--from`)
read-only and copies its projects and per-project settings into the current
database. Stop the daemon first; it refuses to run while one is live. `--dry-run`
reports the plan without writing, `--yes` skips the prompt, and `--json` prints
the report. Re-running skips rows that already exist.

### Product commands

| Command                             | Daemon route                                   |
| ----------------------------------- | ---------------------------------------------- |
| `ao project add`                    | `POST /api/v1/projects`                        |
| `ao project ls`                     | `GET /api/v1/projects`                         |
| `ao project get <id>`               | `GET /api/v1/projects/{id}`                    |
| `ao project set-config <id>`        | `PUT /api/v1/projects/{id}/config`             |
| `ao project rm <id>`                | `DELETE /api/v1/projects/{id}`                 |
| `ao agent ls`                       | `POST /api/v1/agents/readiness/ensure` (`display`) |
| `ao agent ls --refresh`             | `POST /api/v1/agents/refresh` (forced checks) |
| `ao account ls`                     | `GET /api/v1/agents/accounts`                  |
| `ao account default <account-id>`   | `POST /api/v1/agents/accounts/{id}/default`    |
| `ao account show [<session-id>]`    | `GET /api/v1/agents/accounts/sessions/{id}`    |
| `ao account switch <session-id> <account-id>` | `PUT /api/v1/agents/accounts/sessions/{id}`; `--wait` polls `GET /api/v1/sessions/{id}/interface-transition` |
| `ao automation create/list/get/update/delete/runs` | `POST/GET/PATCH/DELETE /api/v1/automations` |
| `ao bot ls` / `ao bot show <bot>`   | `GET /api/v1/bots`; `show` takes an id or a name |
| `ao bot create <name> --agent <a> [--color <c>] [--worker-agent <a>] [--repo <path>]... [--objective <text>]` | `POST /api/v1/bots`; starts the bot's home session. Every bot works as an orchestrator |
| `ao bot delete <bot> [--yes]`       | `DELETE /api/v1/bots/{id}`; the bot disappears at once, then its sessions are stopped and its folder removed in the background, keeping session folders with uncommitted changes (bots are never archived) |
| `ao connector add/list/remove/enable/disable` | `POST/GET/PATCH/DELETE /api/v1/connectors` |
| `ao connector connect/test/disconnect` | `POST /api/v1/connectors/{id}/connect`, `/connect/finish`, `/test`, `/disconnect` |
| `ao connector import`               | `GET/POST /api/v1/connectors/import`          |
| `ao whoami`                         | `GET /api/v1/access/whoami`                    |
| `ao token create/ls/revoke`         | `POST/GET/DELETE /api/v1/access/tokens` (loopback only) |
| `ao actions ls` / `ao actions show <action>` | `GET /api/v1/access/actions[/{id}]`   |
| `ao call <action> [--input <json>]` | The catalog action's own route, after `GET /api/v1/access/actions/{id}` |
| `--dry-run` on a `--host` command   | `POST /api/v1/access/check` in place of the command's first changing call |
| `ao session wait <id>...`           | Polls `GET /api/v1/sessions/{id}` until a session stops working |
| `ao spawn`                          | Targeted launch ensure, then `POST /api/v1/sessions` |
| `ao spawn --repo <name>...`         | Inside a bot's session: `POST /api/v1/sessions` with `repos` and the calling session as parent; no project |
| `ao spawn` (no `--repo`)            | Inside a bot's session (`AO_BOT_ID` set, no `--project`/`--standalone`): the bot's only repo, a refusal naming its repos when it has several, or a scratch worker when it has none; `POST /api/v1/sessions` with the calling session as parent and no repos or project |
| `ao session ls`                     | `GET /api/v1/sessions` plus per-session PR summaries; shows branch, PR, CI, review, unresolved threads, activity, and age. `--mine` (inside a bot's session) adds `parentSessionId=$AO_SESSION_ID`. |
| `ao session get <id>`               | `GET /api/v1/sessions/{id}`. `--transcript N` also reads `GET /api/v1/sessions/{id}/conversation` for chat sessions on the local daemon. |
| `ao session interrupt <id>`         | `POST /api/v1/sessions/{id}/conversation/interrupt` |
| `ao session kill <id>`              | `POST /api/v1/sessions/{id}/kill`              |
| `ao session restore <id>`           | `POST /api/v1/sessions/{id}/restore`           |
| `ao session exit-agent <id>`        | `POST /api/v1/sessions/{id}/exit-agent`        |
| `ao session resume-agent <id>`      | `POST /api/v1/sessions/{id}/resume-agent`      |
| `ao session rename <id> <name>`     | `PATCH /api/v1/sessions/{id}`                  |
| `ao session cleanup`                | `POST /api/v1/sessions/cleanup`                |
| `ao session delete <id>`            | `DELETE /api/v1/sessions/{id}?keepArtifacts=true`; artifact files stay, view only, on the Artifacts page. `--delete-artifacts` drops `keepArtifacts` so they are deleted too. |
| `ao session history [<id>]`        | `GET /api/v1/sessions/{id}/history`; turns newest first, defaulting to the current session. |
| `ao session top`                    | `GET /api/v1/sessions` and `GET /api/v1/usage/sessions/memory`; memory per live session. |
| `ao session claim-pr [<id>] <pr-ref>` | `POST /api/v1/sessions/{id}/pr/claim`        |
| `ao session fork <id> [--check]` | `POST /api/v1/sessions/{id}/fork`             |
| `ao session switch <id> [agent]` / `--from <agent> [agent]` `[--model <m>] [--effort <e>] [--permission <p>] [--force] [-m <text>]` | `--from` lists via `GET /api/v1/sessions?active=true`; each switch is `POST /api/v1/sessions/{id}/provider-switch`, then `POST /api/v1/sessions/{id}/send` for `-m` |
| `ao orchestrator ls`                | `GET /api/v1/orchestrators`                    |
| `ao send`                           | `POST /api/v1/sessions/{id}/send`; `--wait` then polls `GET /api/v1/sessions/{id}`. `--json` prints one object; with `--wait` it also holds the wait outcome and the agent's reply from `GET /api/v1/sessions/{id}/history?limit=1`. |
| `ao task start "<brief>"`           | `POST /api/v1/agents/{id}/probe`, then `POST /api/v1/orchestrators` and `POST /api/v1/sessions/{id}/conversation/messages` (or `/send` for a TUI orchestrator); `--worker` uses `POST /api/v1/orchestrators/delegate`. The text output's agent, model and effort lines come from `GET /api/v1/sessions/{id}`. Exit 0 started, 1 failed or timed out, 2 usage error, 3 waiting on the user, 4 `--wait` ran out while still queued (do not resend). |
| `ao task status/wait <task-id>`     | `GET /api/v1/sessions/{id}` and `GET /api/v1/sessions/{id}/conversation` (paged with `beforeSequence`); a sign-in fix comes from `GET /api/v1/agents/auth-plans`. |
| `ao report ...`                     | `POST /api/v1/reports`                         |
| `ao preview [url]`                  | `POST /api/v1/sessions/{id}/preview`           |
| `ao preview clear`                  | `DELETE /api/v1/sessions/{id}/preview`         |
| `ao preview start/status/stop`      | `POST/GET/DELETE /api/v1/sessions/{id}/preview/server` |
| `ao artifact add <path>...`         | `POST /api/v1/sessions/{id}/artifact-registrations` |
| `ao render <file.html>`             | `POST /api/v1/sessions/{id}/renders` (`/renders/check` validates first) |
| `ao pane ls/split/run/read/send/close/interrupt/remove/ungroup/focus` | `/api/v1/sessions/{id}/panes`, `/panes/input`, `/panes/output` |
| `ao device setup/status`            | `POST /api/v1/devices/setup`, `GET /api/v1/devices` |
| `ao device open/install/launch/close` | `/api/v1/sessions/{id}/device` and `/device/{action}`; Developer mode only |
| `ao search [query]`                 | `GET /api/v1/search/sessions`; `--index-status` and `--reindex` use `/search/index-status` and `/search/reindex` |
| `ao dev import-projects`            | `POST /api/v1/dev/import-projects`             |
| `ao browser ...`                    | `GET /api/v1/browser/status`, `POST /api/v1/browser/commands` |
| `ao browser chrome status\|setup\|remove` | `GET`, `POST`, `DELETE /api/v1/browser/chrome` |
| `ao hooks <agent> <event>`          | `POST /api/v1/sessions/{id}/activity` (hidden) |

`ao agent ls` asks the daemon to ensure display readiness, then prints the
existing table or legacy JSON projection. The daemon alone decides whether a
native check is needed. `--refresh` is a deprecated compatibility flag that
forces fresh installation and authentication checks before printing.

`ao spawn` resolves project context in this order: explicit `--project`,
`AO_PROJECT_ID`, `AO_SESSION_ID` (by fetching the current session from the
daemon), then the current working directory matched against registered project
paths. If `AO_SESSION_ID` is set but the session cannot be fetched, pass
`--project` explicitly. Use `ao spawn --standalone --agent <agent> --name
<name>` to launch a worker in an AO-managed plain directory without resolving
or registering a project. Standalone sessions do not support orchestrator,
branch, issue, or PR-claim options.

A spawned session's permission mode is `--permission` when given, otherwise
the project's setting for the role (`<role>.agentConfig.permissions`, then
`agentConfig.permissions`). A spawn from another session in the same project
may request an equal or stricter mode, but cannot exceed the project setting.
When the project sets none, an orchestrator's own approval mode is its worker's
ceiling and default.
Other spawns without a permission setting default to `auto`. An Unreal Agent
spawn with no permission set at any level defaults to `bypass-permissions`;
an implicit Unreal spawn is refused if the project or parent ceiling is stricter.
A Chat spawn whose harness offers only the `default` mode defaults to `default`
when neither the spawn nor project sets a permission.

`ao session claim-pr <pr-ref>` attaches a PR to the current worker by reading
`AO_SESSION_ID`. From an orchestrator or external shell, pass the target
explicitly with `ao session claim-pr <session-id> <pr-ref>`. The explicit form
remains supported for backward compatibility and cross-session coordination.

To review someone else's PR, claim it as a review:
`ao session claim-pr <pr-ref> --no-takeover --review`, or
`ao spawn --claim-pr <pr-ref> --no-takeover --review`. Before the claim, the CLI
turns off the session's automatic CI and review-comment fixing
(`PATCH /api/v1/sessions/{id}/auto-inject-ci` and `.../auto-inject-review`) and
its native auto-review (`PUT /api/v1/sessions/{id}/auto-review`), so the session
gets none of the PR's CI failures, merge conflicts, or review comments. These
switches cover every PR the session owns; if the claim is refused, the CLI puts
them back. `--review` implies `--no-takeover`, so it never takes the PR from a
session that is working on it. To take the PR over, run `ao session claim-pr <pr-ref> --review=false`,
which turns CI and review-comment fixing back on.

Both `ao session claim-pr` and `ao spawn --claim-pr` claim ownership metadata
only. The claim step does not check out a branch or change HEAD, so
`branchChanged: false` renders as `checkout: not performed; workspace unchanged`
without asserting that HEAD matches the provider PR. `ao session claim-pr --json`
preserves that field; `spawn` has no JSON mode. Verify the branch and HEAD before
editing or pushing. Automatic checkout is deferred until exact-head verification,
takeover, concurrent provider changes, and worktree preservation can be handled
together.

`ao report` persists a worker-originated coordination claim before reporting
success. `--note` and free-form text are each limited to 1000 characters.
Checkpoints, free-form messages, and output-only reports batch until
another flush or the first report's one-hour fallback. The first `--done`
report opens a five-minute settlement window. AO tries to deliver the batch about 15
seconds after no other worker of the project is still working, and at the
latest when the window closes. `--needs-input` delivers
immediately without interrupting current orchestrator work. `--stuck` requests
an interrupt at most once per worker every three minutes and coalesces equal
repeats. Reports route to the active project orchestrator at each attempt and
remain pending when none is active. AO never spawns an orchestrator to deliver
a report.

Scheduled delivery and exact same-turn user-message piggyback use Chat's
durable semantic message boundary. Supported TUIs acknowledge delivery only
after their native prompt hook reports acceptance of the exact durable batch
identity. A successful terminal write is never acknowledgement. Reports remain
pending for TUI adapters that cannot expose this semantic boundary.

`GET /api/v1/reports?projectId=<id>` is the read-only persisted report
projection. Consumers such as Project Summary can read ordered report facts
and outputs through it without claiming, acknowledging, waking, or interrupting
delivery.

If `--agent` / `--harness` is omitted, `ao spawn` uses the resolved project's
`worker.agent` config. Before spawning, the CLI performs one targeted launch
ensure. It fails early for unsupported or definitely missing harnesses and
warns-but-continues for unauthorized or unknown observations; daemon session
creation repeats launch validation and native launch remains authoritative.
`--skip-agent-check` suppresses only the CLI warnings and early check, never the
daemon validation.

Standalone spawns require `--agent` because there is no project configuration
from which to resolve a default harness.

`ao spawn --output artifact` marks a worker whose deliverable is a file rather
than a pull request. The daemon persists the kind with the session and adds an
artifact-delivery section to the worker's system prompt, including after
restore and agent switching. It does not change derived status or the Kanban
column: the session shows artifact output once a file exists in its artifact
directory. Any other value exits 2; the API rejects unknown `requestedOutput` values
with `400 INVALID_REQUESTED_OUTPUT`.

`ao preview` resolves its session from the `AO_SESSION_ID` environment variable
(it is meant to run inside a session), not a flag. With no argument it
autodetects an `index.html` in the session workspace. Relative file targets are
resolved from the session workspace root, regardless of the shell's current
directory, and served through AO's confined loopback preview origin. Absolute
paths and `file://` URLs must resolve inside that workspace; explicit HTTP and
HTTPS targets remain regular browser URLs.

`ao preview start [configuration]` loads `.ao/launch.json` from the session
workspace, starts that exact command under a session-owned supervisor, selects
or records its loopback port, waits for readiness, and opens application
targets in the Browser panel. `status` reports bounded recent logs and `stop`
terminates the managed process tree. Multiple configurations must be selected
by name; AO does not assign confidence scores to arbitrary localhost servers.
This is an optional, reusable project configuration, not a prerequisite for
preview. Agents must not create it automatically. Static HTML and Markdown use
the direct file preview and must not cause package-manager scaffolding,
dependency installation, or a development server to be introduced.

Agents do not open artifacts with `ao preview`. A deliverable registered with
`ao artifact add` appears in the session's Artifacts tab whatever its file type.
The tab previews supported formats; an unsupported binary file shows that it
can't be previewed. When it is registered while you are viewing a running
session, the desktop also opens that tab on it, unless you are watching a live
page in Browser or reviewing Files, where it badges the Artifacts tab and shows
a notice with an Open button instead; an artifact registered before you opened
the session, or in a terminated session, waits in the Artifacts tab. `ao
preview` is for workspace pages and running apps, or an artifact the user
explicitly asks to see in the Browser panel. Supporting assets must not replace
an active application preview.

`ao browser` also resolves its target from `AO_SESSION_ID`, but controls the
session-owned live Electron browser rather than only setting its preview URL.
The target-isolated command set includes `status`, `open`, `snapshot`, `click`,
`dblclick`, `focus`, `fill`, `type`, `press`, `hover`, `scroll`,
`scrollintoview`, `drag`, `select`, `check`, `uncheck`, `get`, `highlight`,
`unhighlight`, `tabs`, `tab new`, `tab select`, `tab close`, `frame`, `dialog`,
`wait`, `screenshot`, `network start/status/list/stop/clear`, `console`, and
`errors`. The native engine is bound internally; there is no second command or
connection setup. Logical tab IDs remain stable for the session, and allowed popups
become AO browser tabs rather than separate OS-browser windows. The AO desktop
app must be open because Electron owns the `WebContentsView`.
References from a snapshot are invalidated after navigation or DOM replacement;
they are also invalidated when changing tabs. Take another snapshot when a
command reports `STALE_REFERENCE`.
Browser waits cover load completion, text or selector appearance and
disappearance, URL matching, fixed delays, and a configurable DOM-stability
window for HMR-driven verification.
Temporary browser profiles are isolated per worker. Named profiles persist and
can be reused across sessions, intentionally sharing cookies and storage.
Profile selection does not broaden the session authorization on browser commands.
Network capture is disabled by default and must be started explicitly. It is
scoped to the active tab at start time, expires after 60 seconds by default
(maximum 300), retains at most 200 in-memory entries, and is cleared with the
tab/session. Captured data is metadata-only: request and response bodies are
never read, sensitive headers are omitted, and URL credentials, fragments, and
query values are redacted.

`go run .` in `backend/` remains a compatibility wrapper around the daemon.

Merge a tracked PR with its full URL and the head SHA you reviewed:

```bash
ao pr merge 42 --url https://github.com/acme/widgets/pull/42 --expected-head-sha <sha>
```

Both flags are required. The URL identifies the repository, and the daemon
rejects the request if the tracked or provider head has changed. A rejected
head must be reviewed again before retrying with a new SHA.

PR actions are available through `ao pr merge` and
`ao pr resolve-comments`. Review actions are available through `ao review ls`,
`ao review trigger` (also `execute` and `restart`), `ao review cancel` (also
`stop`), and `ao review submit`.

## Agent callers: identity, grants and the action catalog

The CLI's main caller is an agent. Three parts decide what a call does:

| Part | What it answers | Where |
| --- | --- | --- |
| Authentication | Who calls. A caller with no token on this machine is the user. `AO_TOKEN=aoa_...` makes the caller a named agent token. A session is named by `AO_SESSION_ID`, which locates it but proves nothing. | `ao whoami`, `ao token` |
| Authorization | What that caller may do. A token carries a grant: a level (`read`, `operate` or `manage`, each including the one before), optionally limited to project ids, with an expiry (30 days unless `--expires` sets another span; `--expires never` for none). The daemon checks it before the route runs. | `backend/internal/access`, `httpd/access_gate.go` |
| Execution | Which actions exist. A caller with a grant can reach only the routes in the action catalog; every other route answers `403 GRANT_REFUSED`. | `ao actions ls`, `ao call` |

```bash
ao token create ci-bot --level operate --project api --expires 30d
AO_TOKEN=aoa_... ao spawn --project api --agent claude-code --name "Fix login test" --prompt "..."
AO_TOKEN=aoa_... ao session wait api-12 --timeout 20m     # exit 0 done, 3 needs an answer, 4 still working
AO_TOKEN=aoa_... ao send --session api-12 --message "Also update the changelog." --wait
AO_TOKEN=aoa_... ao call chat.input.resolve --input '{"sessionId":"api-12","requestId":"...","action":"accept","content":{}}'
AO_TOKEN=aoa_... ao session kill api-12 --dry-run        # exit 0 allowed, 5 refused; nothing is changed
```

- `read` looks. `operate` also runs work: it starts, messages and stops sessions, answers their questions and approvals, merges PRs and runs reviews, adds a project, and creates and edits automations. `manage` also changes setup and deletes: project settings, removing projects, deleting automations, settings, accounts, deleting sessions.
- Only `read` is a hard limit. A token that can start or message a session can have that session run any command as the user, so `operate` and `manage` are for an agent the user trusts with the machine; they differ in what the agent can do by mistake. A grant limits calls to the daemon. It does not confine a process that runs as the same OS user. The provider's permission mode is separate.
- A session has no limit, whoever started it, and it keeps running when the token that started it is revoked.
- What a token sends (a message, a steer, the prompt of a session it starts) is marked `[via <token name>]` by the daemon, which the app shows under that name. A token cannot name a session as its sender or as the parent of a session it starts.
- With remote access on, the same token is accepted by the authenticated listener as a bearer token, held to the same catalog and grant. Token management answers only on the loopback listener.
- The loopback listener stays open: a caller that presents no token has no limit, as before.
- Inside a session the caller is always the session: the CLI does not send `AO_TOKEN` there, so a token exported in a shell profile cannot limit or break the sessions the app starts. Outside a session, an `AO_TOKEN` that does not start with `aoa_` is refused with exit 5, never treated as no token.
- A token limited to projects cannot run an action that reaches every project, such as adding a project, machine-wide settings, the default account or automations.
- `--dry-run` asks whether this caller may run a command, and changes nothing. Reads still run, so a command that only reads prints its usual output. It works on the commands that take `--host` (and with `--host`, the machine named there answers). In place of the command's first changing call, the daemon says which action that call is, the level it needs, the level the caller has, and the session and project it targets; the command prints that and stops, with exit `0` when allowed and `5` when refused. It checks permission only: not the message text and not the agent's state. A session that does not exist is not reported as missing: a caller with no project limit is allowed, and a caller limited to projects gets the project refusal. A command that asks for confirmation still asks first. `ao task start` does not run its agent sign-in check: it reports the call that starts the work, or the refusal of that check when the caller may not run it. A machine too old to answer says so and nothing is changed. `ao call` and the commands with their own `--dry-run` (`ao session cleanup`, `ao import`, `ao setup`) are not part of this.
- Exit codes mean the same in every command: `0` done, `1` failed, `2` wrong usage (also an unknown catalog action), `3` a person must act (a session waits for an answer), `4` still going when the wait ended (do not start it again), `5` refused by the grant or the token. `ao session wait` and `ao send --wait` exit `1` for a session that was terminated. A new command uses this table, and a new number needs a new meaning.
- The commands an agent runs to act print their result as one JSON object with `--json`: `ao spawn`, `ao send`, `ao session kill|interrupt|restore|rename|delete|cleanup|fork|history`, `ao pr merge`, `ao pr resolve-comments`, `ao report`, `ao artifact add`, `ao review trigger` and `ao token revoke`. `ao send --wait --json` includes the agent's reply, and prints the object also when the wait ends with exit `3` or `4`. `ao session delete` and `ao session cleanup` ask a question, so `--json` needs `--yes` (or `--dry-run` for cleanup).

An agent that you start outside the app can use the same token over MCP. Its MCP client starts `ao mcp` with the token in the environment. Add it with the agent's own command:

```sh
claude mcp add orchestrator -e AO_TOKEN=aoa_... -- ao mcp
codex mcp add orchestrator --env AO_TOKEN=aoa_... -- ao mcp
```

For an agent that reads a JSON config, the entry is:

```json
{ "mcpServers": { "orchestrator": { "command": "ao", "args": ["mcp"], "env": { "AO_TOKEN": "aoa_..." } } } }
```

Without `AO_TOKEN` the agent acts as you, with no limit, the same as the `ao` command in your terminal. The tools reach the Orchestrator on this machine, which must be running.

`ao skills install` gives the same agent the `using-ao` skill, the guide to the `ao` commands that sessions started by the app already have. It writes `~/.agents/skills/using-ao`, which Codex and other agents read, and `~/.claude/skills/using-ao` when `~/.claude` exists. `--dir <skills folder>` installs into that folder only. Run it again after an update to refresh the copy; it never replaces a `using-ao` folder that it did not write.

The named tools (`session_spawn`, `session_wait`, `session_read` and the others) and the two generic tools, `actions` and `call`, go through the same catalog and the same grant check as `ao call`. A tool whose route is not in the catalog answers `GRANT_REFUSED` to a token.

Add an action to the catalog (`backend/internal/access/catalog.go`) only with its level and the place its project comes from. `TestRealRouterHoldsEveryActionToItsLevel` runs every action at every level through the real router, and `TestRealRouterGatesTokensAndServesWhoami` fails for an action whose route is not in the API spec.

## Configuration

The CLI and daemon share the same environment-driven config:

| Var                   | Default              | Purpose                                                                                        |
| --------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
| `AO_PORT`             | `3001`               | Loopback daemon port.                                                                          |
| `AO_RUN_FILE`         | `~/.ao/running.json` | PID/port handshake.                                                                            |
| `AO_DATA_DIR`         | `~/.ao/data`         | SQLite data directory.                                                                         |
| `AO_REQUEST_TIMEOUT`  | `60s`                | REST request timeout.                                                                          |
| `AO_SHUTDOWN_TIMEOUT` | `10s`                | Graceful shutdown cap. Also scales how long a new daemon waits for the data dir (8x + 18s, plus the installer wait). |
| `AO_INSTALLER_SHUTDOWN_TIMEOUT` | about `285s` | How long the daemon waits at shutdown for an agent CLI install or update it started to stop and clean up. Never less than `AO_SHUTDOWN_TIMEOUT`. A new daemon on the same data directory waits for this too. Tests set it low. |
| `AO_TOKEN`            | unset                | Agent token the CLI presents. The caller is then held to that token's grant.                   |
| `AO_KEEP_DAEMON`      | unset (off)          | Keep the desktop app's daemon running after the window closes; stop only via `ao stop`. (fork) |
| `AO_DISABLE_GPU`      | unset (off)          | Skip Chromium hardware acceleration; escape hatch for broken Linux GPU drivers.                |

The primary daemon always binds `127.0.0.1`. Connect Mobile is a separate,
opt-in authenticated listener; see [network boundaries](../architecture.md#multi-listener-architecture-loopback--lan).

## Manual smoke test

```bash
cd backend
go build -o /tmp/ao ./cmd/ao

tmp=$(mktemp -d)
export AO_RUN_FILE="$tmp/running.json"
export AO_DATA_DIR="$tmp/data"
export AO_PORT=3037

/tmp/ao status --json
/tmp/ao doctor
/tmp/ao daemon &
# In another shell with the same AO_* values, after /readyz succeeds:
/tmp/ao status --json
/tmp/ao stop
/tmp/ao status --json
rm -rf "$tmp"
```

## Adding new commands

Add a product command only when a daemon HTTP route owns the corresponding
mutation/read; the CLI must call that route rather than reimplementing daemon
behavior. `ao events ...` (over the CDC/SSE endpoint) is not exposed yet even
though its backend route exists.

Do not port old in-process TypeScript CLI behavior that mixed command handling
with storage and runtime implementation details.

### Claiming workspace PRs

Workspace projects can claim a PR/MR on their root origin or any registered
child repository origin. Use the child's full PR/MR URL: numbers still resolve
against the root's canonical repository or origin, and a root without a remote
cannot resolve numbers. Check registered children with `ao project get <id> --json`.
Unregistered repositories are rejected even if a checkout has an additional Git
remote for them. `canonicalRepoURL` requires a valid root origin; it is not a
workspace child allowlist. Scratch projects cannot claim PRs.

For automatic attribution, workspace sessions recorded on a bare branch such as
`orchestrator/ws-1` or `orchestrator/ws-1-2` can use hyphen siblings
(`orchestrator/ws-1-fix` or `orchestrator/ws-1-2-fix`) in registered
repositories. Sessions created before the `orchestrator/` prefix keep their
`ao/` branches, and the same rule applies to them. Keep the entire recorded branch,
including collision suffixes. Exact and stacked branches and `/root` slash
siblings remain supported. Matching prefers the most specific owner and leaves
ambiguous ownership for explicit claiming. Custom branches and single-repository
projects do not gain hyphen-sibling ownership.

### Claiming upstream PRs from a fork

The registered origin remains the checkout and push repository. An optional
`canonicalRepoURL` in project config explicitly authorizes one upstream repository
for PR claims. Git remotes, including a remote named `upstream`, never grant claim
permission automatically. Both identities must have the same provider and host;
claims match the entire namespace and repository, including GitLab subgroups.

For a project with no other config:

```bash
ao project set-config my-project \
  --canonical-repo-url https://github.com/my-org/my-repo
```

`set-config` flags change only the fields they name, so this also works for an
existing configured project. `--config-json` replaces the whole config; to use it,
read `ao project get my-project --json`, preserve its `project.config` fields, add
`canonicalRepoURL`, and submit the complete object. The same object is accepted
by `PUT /api/v1/projects/{id}/config` as `{"config": {...}}`.
Use an HTTPS repository URL, without a PR/MR suffix, credentials, query, or fragment.
Self-managed GitLab URLs and nested namespaces are supported. Explicit ports
are preserved and must match too; `gitlab.example.com:8443` is a different
authority from `gitlab.example.com`.

Both `ao session claim-pr 42` and `ao spawn --claim-pr 42` resolve numbers against
canonical when configured, otherwise origin. A full PR/MR URL may name either
identity. Unrelated repositories and different hosts/providers remain rejected.
Removing `canonicalRepoURL` restores origin-only claims. This does not unlink PRs
already claimed or move existing worktrees. Repository identity is read at claim
time, so existing sessions need no restart or duplicate project.

Migration 0126 adds an empty canonical identity to existing non-NULL config JSON
where absent, preserving all other settings and any explicit canonical value.
NULL configs retain their defaults. No Git discovery runs during migration, and
no earlier migration is modified. Downgrading preserves config data; older
versions do not support canonical claims and may drop this field when saving
project settings.
