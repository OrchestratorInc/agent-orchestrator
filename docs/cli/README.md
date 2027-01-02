# Orchestrator CLI

The `ao` CLI is a thin Go/Cobra client for the local Orchestrator daemon.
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

## Drive Orchestrator from a script or another agent

A script, a CI job or an agent you run yourself can do what the app does to
sessions: start work, message agents, wait for them and read what they did. It
calls the Orchestrator on the same machine, which must be running. The steps:

1. The person makes a token for it.
2. The caller checks what the token allows.
3. The caller acts, and reads the result from the exit code or `--json`.

Example output below comes from a test machine with a made-up project,
`notes-app`. Request ids are shortened to `[request ...]`.

### Who is calling

| Caller | How the daemon knows | Limit |
| --- | --- | --- |
| You, at a terminal with no `AO_TOKEN` | No token is sent | None |
| A script or agent with `AO_TOKEN=aoa_...` | The CLI sends the token | The token's grant |
| An agent inside an Orchestrator session | The session runs the command | None. `AO_TOKEN` is not used |

`ao whoami` prints the caller:

```console
$ ao whoami
user
  grant: none, no limit
```

### Make a token

Make tokens at a terminal on the machine they are for. A caller with a token
cannot make, list or revoke tokens, and remote access does not serve these
commands.

```console
$ ao token create notes-bot --level operate --project notes-app --expires 7d
Made token notes-bot (tok_...): operate on notes-app, expires 2026-12-12 04:58.

  AO_TOKEN=aoa_...

This is the only time the secret is shown. Revoke it with `ao token revoke notes-bot`.
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--level` | `read` | `read`, `operate` or `manage`. Each level allows everything the one before it does. |
| `--project`, `-p` | every project | Limit the token to this project id. Repeat for more. |
| `--expires` | `30d` | A span such as `12h` or `30d`, or `never`. |
| `--json` | off | Print the token and its secret as JSON. |

| Level | What it allows |
| --- | --- |
| `read` | Look: sessions, their history, PRs and reviews, projects, automations, agents, accounts, settings and reports. |
| `operate` | Also run work: start, message, steer, interrupt, restore, rename, fork, switch and kill sessions; answer their questions and approvals; claim and merge PRs and resolve review threads; start and cancel reviews; add a project; create and edit automations and run one now. |
| `manage` | Also change setup and delete: project settings (including the orchestrator agent that `ensure-chat` would save when it replaces an orchestrator that cannot run in Chat; an `operate` token gets `ORCHESTRATOR_REPLACE_NEEDS_MANAGE` instead), removing a project, deleting sessions, deleting automations, machine settings, the default account and moving a session to another account. |

A token limited to projects is refused for any call that names another
project, and for calls that reach every project at once: listing all projects,
orchestrators or notifications, `ao search`, adding a project, automations,
`ao pr merge`, `ao pr resolve-comments`, changing machine settings and the
default account. Such a token must name its project, for example
`ao session ls -p notes-app`; without `-p` it gets
`session.list needs a project, and this grant is limited to: notes-app`.

Only `read` is a hard limit. A token that can start or message a session can
have that session's agent run any command as you. Give `operate` or `manage`
only to a caller you trust with this machine. A grant limits calls to the
daemon. It does not confine a process that runs as your OS user, and it does
not change the agent's own permission mode.

A session has no limit, whoever started it. It keeps running when the token
that started it is revoked.

`ao token ls` lists the tokens. `ao token revoke <id-or-name>` ends one; it
then leaves the list.

```console
$ ao token ls
ID       NAME       GRANT    PROJECTS   EXPIRES           LAST USED
tok_...  notes-bot  operate  notes-app  2026-12-12 04:58  2026-12-05 04:58
```

### Orchestrator Cloud API keys

`ao token create|ls|revoke --host cloud` makes, lists and revokes your API
keys for Orchestrator Cloud, in the organization `--org` names (default: the
desktop app's). A key lets a script, CI job or bot run `--host cloud` commands
without `ao login`: set `AO_API_KEY` to it.

```console
$ ao token create ci-deploy --host cloud
Made API key ci-deploy (...): operate on Orchestrator Cloud, expires 2027-01-05 02:30.

  AO_API_KEY=aok_...

This is the only time the secret is shown. Use it with --host cloud. Revoke it with `ao token revoke <id> --host cloud --org <org>`.

$ AO_API_KEY=aok_... ao session ls --host cloud
```

- `--level` defaults to `operate` on Cloud. The levels mean what they mean
  locally, and the key never does more than you may.
- `--expires` takes `1d` to `365d`, or `never`. It defaults to `30d`.
- `--project` is refused: a key works in its whole organization.
- A key stops working when it is revoked, when it expires, and when you leave
  the organization.
- An `AO_API_KEY` that is set but empty is refused (exit `2`); it never falls
  back to your `ao login`.
- A call the key's level does not allow exits `5` with `SERVICE_KEY_FORBIDDEN`,
  and `ao task` commands also print it as a failed task.
- What a key sends is marked `[via <key name>]`.
- With Developer mode on, Settings › API keys in the desktop app does the same.

### Pass the token

Set `AO_TOKEN` in the caller's environment. The CLI sends it to the daemon on
this machine.

- A value that does not start with `aoa_` is refused with exit `5` and
  `AO_TOKEN is not an agent token`. It is never treated as no token.
- A revoked or expired token is refused with exit `5` and `AGENT_TOKEN_INVALID`.
- The `ao task` commands exit `5` too, and print the task as `failed` with the
  error in `reason`, except a refused `--dry-run`, which prints its `Refused.`
  verdict; see [Exit codes](#exit-codes-and---json).
- Inside an Orchestrator session the CLI does not send `AO_TOKEN`, so a token
  in a shell profile cannot limit the app's own sessions. `ao whoami` warns
  when it is set there.
- With remote access on, the same token also works as
  `Authorization: Bearer aoa_...` on this machine's remote address, held to the
  same grant.

### See what you can do

```console
$ export AO_TOKEN=aoa_...
$ ao whoami
token notes-bot tok_...
  grant: operate
  projects: notes-app
  expires: 2026-12-12 04:58
```

`ao actions ls` lists every action a token can reach, the level it needs, and
whether this token may run it. A token can reach only these actions; every
other daemon route answers `GRANT_REFUSED`.

```console
$ ao actions ls
ACTION                        LEVEL    ALLOWED  WHAT IT DOES
session.list                  read     yes      List sessions
session.get                   read     yes      Fetch one session
...
session.spawn                 operate  yes      Spawn a new agent session
...
session.delete                manage   no       Permanently delete a terminated session whose workspace is released
...
project.list                  read     no       List all registered projects (active + degraded)
project.get                   read     yes      Fetch one project; discriminates ok vs degraded
project.add                   operate  no       Register a new project from a git repository path
...
```

Most actions have a typed command (`ao session get`, `ao send`). For the rest,
`ao actions show <action>` prints the input as JSON (path and query parameters
and the body schema), and `ao call <action> --input '<json>'` runs it. Keys that
name a path or query parameter go there; the rest form the body. `--input -`
reads the JSON from stdin. `ao call` prints the daemon's JSON answer. When the
action answers with no body, such as `automation.delete`, it prints nothing.

```console
$ ao call session.get --input '{"sessionId":"notes-app-1"}'
{"session":{"needsResume":false,"id":"notes-app-1","projectId":"notes-app","kind":"worker","harness":"pi", ...}}
```

### Act

| To | Run |
| --- | --- |
| Hand a task to the project's orchestrator, which plans it and starts workers | `ao task start "<brief>" --project P --wait` |
| Hand a task to one worker | `ao task start "<brief>" --project P --worker --wait` |
| Follow a task | `ao task status <task-id>` once, or `ao task wait <task-id> --until done` for its result |
| Start a session and choose its agent, model, branch and name | `ao spawn --project P --name "<name>" --prompt "<text>"` |
| Wait until a session stops working | `ao session wait <id>...` |
| Message a session and wait for its reply | `ao send --session <id> --message "<text>" --wait --json` |
| List sessions | `ao session ls -p P` |
| Read a session | `ao session get <id>`, `ao session history <id>` |
| Read or answer what a session asks | `ao session answer <id>` |
| Read a chat session's transcript | `ao session get <id> --transcript N` |

`ao task start` prints a task id. It is the session id, or `<session-id>:<turn-id>`
when the task went to a session that already had turns. `--wait` (and
`ao task wait`) waits up to `--timeout` (default 2 minutes) until the task has
started, failed, or needs the person. `ao task wait <task-id> --until done`
waits (default 30 minutes) until the task finished and prints the orchestrator's
final reply. `ao task status` reads the state once; the task is `done` when the
agent's turn and every worker it started have finished, their reports have reached
the orchestrator, and the turns those reports started have finished too. A terminal orchestrator does not
report the workers it started, so its `done` covers only its own turn. Before
dependent work, check its workers with `ao session ls -p P --include-terminated`.

`status` is one of `starting`, `queued`, `running`, `done`, `failed` or
`needs_input`. `fix` says what to do next when there is something to do. The
[worked example](#worked-example-from-token-to-finished-task) shows each of
these commands with its output.

`ao session wait` returns when the first of the named sessions stops working,
and prints which one and why. A new session reads as idle until its agent
starts, so the command waits until it has seen the session work, or for two
minutes. An agent that never reports its activity cannot be waited on:

```console
$ ao session wait notes-app-1
notes-app-1: no_signal after 0s
the agent in notes-app-1 has reported no activity since it started, so the daemon cannot tell when it finishes
```

`ao send --wait` waits for the turn that answers the message. If the session is
in the middle of a turn, it sends nothing and exits `1`: run
`ao session wait <id>`, then send again. A Chat session also takes `--steer`,
which steers the running turn; a terminal session does not.

### Start a subagent from a script

A subagent is a helper for one session, on any installed agent. It works in
that session's folder and within its permissions, and shows in its Subagents
tab. Name the session; the result comes back to the script, not to the
session's agent:

```sh
ao subagent start "Review the last commit for bugs" --agent codex --session notes-app-1 --wait
```

Standard output holds only the result, so it can be piped; `--json` prints
`{sessionId, parentSessionId, name, agent, state, result}`. The exit codes are
those of `ao session wait`. To run several at once, start each without
`--wait` and collect them by id:

```sh
a=$(ao subagent start "Review src/ for bugs" --agent codex --session notes-app-1 --json | jq -r .sessionId)
b=$(ao subagent start "Which tests are missing?" --agent claude-code --session notes-app-1 --json | jq -r .sessionId)
ao subagent wait "$a" "$b"
```

With no session to name, start one first. It needs no task of its own:

```sh
session=$(ao spawn --project notes-app --name "Nightly checks" --agent claude-code --mode chat --json | jq -r .session.id)
```

Over the API, with a token of level `operate`:

```sh
curl -X POST http://127.0.0.1:3001/api/v1/sessions \
  -H "Authorization: Bearer $AO_TOKEN" -H 'Content-Type: application/json' \
  -d '{"kind":"subagent","parentSessionId":"notes-app-1","projectId":"notes-app","harness":"codex","prompt":"Review the last commit for bugs"}'

curl http://127.0.0.1:3001/api/v1/sessions/notes-app-2/subagent-result -H "Authorization: Bearer $AO_TOKEN"
```

The second call answers `working` until the subagent finishes, then `done`
with its `result`; also `needs_input`, `failed` or `stopped`.

### Check before you act: `--dry-run`

`--dry-run` asks whether this caller may run a command and changes nothing. It
works on the commands that take `--host`: `task`, `spawn`, `session`, `subagent`, `project`, `send`,
`orchestrator`, `pr`, `review`, `automation` and `search`. `ao call`
and `ao token` do not take it.

```console
$ ao task start "Add a subtract(a, b) function to calc.py" --project notes-app --worker --dry-run
Would run orchestrator.delegate
  project  notes-app
  needs    operate
  you have operate
Allowed. Nothing was changed.
```

With a `read` token:

```console
$ ao send --session notes-app-1 --message "Also add a test" --dry-run
Would run session.send on notes-app-1
  needs    operate
  you have read
Refused. Nothing was sent.
this grant is read, and session.send needs operate
```

- The command stops at its first changing call and prints that call's action,
  the level it needs and the level the caller has. Exit `0` allowed, `5` refused.
- Reads still run. A command that only reads prints its usual output, and a
  read the grant refuses fails as it would without `--dry-run`.
- It checks permission only, not the message or the agent's state. A session
  that does not exist is not reported as missing.
- A command that asks for confirmation still asks first.
- `ao task start` does not run its agent sign-in check. It reports the call
  that starts the work, or the refusal of the sign-in check.
- `ao session cleanup`, `ao import` and `ao setup` have their own `--dry-run`
  with another meaning.

### Exit codes and `--json`

| Exit | Meaning |
| --- | --- |
| `0` | The command succeeded. A task can still be `queued` or `running`: read its `status` before going on. |
| `1` | Failed. Also: `ao session wait` and `ao send --wait` when the agent's turn failed, or on a session that was terminated, failed to start or reports no activity. |
| `2` | Wrong usage, including an unknown catalog action. |
| `3` | A person must act: the session waits for an answer or an approval. |
| `4` | Still going when the wait ended. Do not start it again. |
| `5` | Refused: by the grant or the token, or by a rule of the command, such as `ao artifact share` on a link only the user may change. Do not retry; tell the person what was refused. |
| `77` | `ao verify` only: nothing could be tested, for lack of Docker or of the chosen machine, or because a pull request of `--with` comes from a fork and `--trust` does not name it. No test failed; the message says what is missing. |

A failed command prints its error on stderr. When the error is a mistyped
command, subcommand or flag, `Did you mean this?` follows with the closest
names, and when the next step is known a last `hint:` line names the command to
run: `ao start` when the daemon is down, `ao login` when not signed in,
`ao session ls` or `ao project ls` for an unknown id, `ao whoami` for a refused
grant. A mistyped subcommand (`ao session lst`) is wrong usage and exits `2`,
as `ao task strat` does, instead of printing help.

`ao task start`, `status` and `wait` print a refused call or a bad token as a
failed task, with `GRANT_REFUSED`, `AGENT_TOKEN_INVALID`,
`SERVICE_KEY_FORBIDDEN` or `AO_TOKEN is not an agent token` in `reason`, and
exit `5`. When the output has a `taskId` (always for `status` and `wait`; for
`start` when the refusal came after the task was submitted), the task was
submitted and may still be running.
A refused `ao task start --dry-run` prints the `Refused.` verdict shown in
[`--dry-run`](#check-before-you-act---dry-run) instead, also with exit `5`.

Every command takes `--json`, a flag of `ao` itself. A command that succeeds
prints one JSON value on stdout, except `ao serve --foreground`, which can run
the daemon itself and then exits with no result (use `ao serve --json` for one); a command with no data of its own prints a
small object that says what it did, such as `{"key": "github", "removed": true}`
for `ao connector remove`. Text meant for a person, such as a sign-in link or a
warning, goes to stderr. A command that fails prints one object on one line of
stderr, and the exit code stays as in the table above. `code` and `requestId`
come from the daemon's error and are left out when it sent none:

```json
{"error": {"message": "Unknown session (SESSION_NOT_FOUND) [request r-1]", "code": "SESSION_NOT_FOUND", "requestId": "r-1", "exitCode": 1, "hint": "list session ids with `ao session ls`", "suggestions": []}}
```

A few commands refuse `--json` with exit `2`: the command groups `ao task`,
`ao artifact` and `ao service` (run one of their subcommands), `ao help`,
`ao completion`, `ao mcp`, `ao update`, `ao triage`, and the internal processes
Orchestrator starts itself. `ao actions show` always prints JSON, and `ao call`
prints the action's JSON answer, or `{"action", "done"}` when it has none.

- `ao task ... --json` prints `{status, taskId, sessionIds, reason, fix}`.
  `ao task start` adds `agent`, `model` and `effort`, each `{value, source}`,
  once it has read the session.
- `ao send --wait --json` prints `{sessionId, wait, reply}`, where `reply` is
  the agent's answer. It prints the object also when the wait ends with exit
  `1`, `3` or `4`, but without `reply`: check the exit code and `wait` first.
  When the agent's turn failed, `wait.state` is `turn_failed` and the error is
  on stderr.
- `ao session delete`, `ao session cleanup`, `ao project rm` and
  `ao automation delete` ask a question, so `--json`
  needs `--yes` (or `--dry-run` for cleanup).
- `ao session delete --delete-artifacts` also unpublishes the files' links. It
  exits `5` and deletes nothing when it can't: signed out, Orchestrator Cloud out
  of reach, or a link from another account. `--json` adds `closedLinks`, and
  `liveLinks` with exit `1` for links that failed to close after the delete.
  `--dry-run` doesn't check the links.
- `--dry-run --json` prints the verdict as one object:
  `{action, level, grant, target, allowed, message}`.

### How the person sees a token's messages

The daemon puts `[via <token name>]` in front of the text a token sends: a task
brief, the prompt of a session it starts, a message and a steer. The person and
the agent both see which token sent it. In the
[worked example](#worked-example-from-token-to-finished-task), the session's
history shows the task as:

```text
User:
[via notes-bot] Add a subtract(a, b) function to calc.py next to add, then commit. Only edit files in this repository.
```

A token cannot send as a session or start a child of a session, other than a
subagent: the daemon drops those fields from its calls. Without a token, `ao send` from a terminal
labels the message `[via ao send]`, or with the name of the agent CLI it runs
in. A message sent from inside a session is labelled `[from <session-id>]`.

### Other machines

| Command | What it does |
| --- | --- |
| `ao login` | Sign this CLI in to your Orchestrator account. It prints a link and a QR code (`--no-qr` for the link only); open it on any device, check that it shows the same code, and sign in. |
| `ao logout` | Forget the sign-in and unlink this machine, so your account's other devices and Cloud agents can no longer open it. It stays listed as offline, and devices paired with a code or link stay paired. The link is left alone while the app on the machine is signed in to the same account, or when another account holds it. |
| `ao hosts` | List your account's machines: name, id, `online` or `offline`, and address. |
| `--host NAME` | Run a command on one of those machines, by name or id. Works on `task`, `spawn`, `session`, `subagent`, `project`, `send`, `orchestrator`, `pr`, `review`, `automation` and `search`. |
| `ao remote setup USER@HOST` | [Preview](#test-suite). Set up a Linux machine over SSH in one command: Docker, Orchestrator, both sign-ins, the project and your settings. See [Set up a VM](../self-hosted-remote.md#set-up-a-vm). |
| `ao config export`, `ao config import` | [Preview](#test-suite). Copy this machine's settings to another one, without any secret. See [Copy your settings](../self-hosted-remote.md#copy-your-settings). |
| `ao remote` | Show whether other devices can reach this machine. `ao remote on` turns remote access on and adds this machine to your account, signing in first when needed. `ao remote off` turns it off. See [remote access](#remote-access). |

```console
$ ao hosts
not signed in; run `ao login`
```

`ao login` keeps the sign-in in `cli-login.json` in the data directory, readable
only by you. It does not add this machine to the account; `ao remote on` does.
To move a machine to another account, sign in to that account with `ao login`,
then run `ao remote on`. An agent without a terminal runs these in the
background and reads their output; see
[Set up a VM as an agent](../self-hosted-remote.md#set-up-a-vm-as-an-agent).

A `--host` call goes with your account sign-in, not with `AO_TOKEN`. The other
machine takes it as you, with no limit. To hold a caller to a grant on another
machine, make the token on that machine and call it there.

### Agents started outside the app

`ao mcp` gives an agent Orchestrator's tools over stdio MCP. The agent's MCP
client starts it. Add it with the agent's own command, with the token in the
environment:

```sh
claude mcp add orchestrator -e AO_TOKEN=aoa_... -- ao mcp
codex mcp add orchestrator --env AO_TOKEN=aoa_... -- ao mcp
```

For an agent that reads a JSON config, such as Claude Desktop. A desktop app may
not find `ao` by name; give its full path, from `which ao`:

```json
{ "mcpServers": { "orchestrator": { "command": "ao", "args": ["mcp"], "env": { "AO_TOKEN": "aoa_..." } } } }
```

Without `AO_TOKEN` the agent can look, but the tools that start or change
sessions refuse. An agent inside an Orchestrator session acts as that session.
The tools reach the Orchestrator on this machine, which must be running. They
include `session_spawn`, `subagent_start` (which takes the `sessionId` it works
for), `session_send`, `session_wait`, `session_read`, `pending_respond`, and `actions`
and `call` for the catalog actions that have no tool of their own. Tools that
act on the calling session, such as `html_render`, `report` and
`connector_propose`, are listed only inside a session. Every tool goes through the same catalog and grant check as
`ao call`; a refusal comes back as a tool error:

```text
project.list reaches every project, and this grant is limited to: notes-app (GRANT_REFUSED)
```

This works for an agent on the same machine. A web app that connects to MCP
servers from its own cloud, such as Claude.ai, cannot reach `ao mcp`.

`ao skills install` gives the same agent the `using-ao` skill, the guide to the
`ao` commands that sessions started by the app already have. It writes
`~/.agents/skills/using-ao`, which Codex and other agents read, and
`~/.claude/skills/using-ao` when `~/.claude` exists. `--dir <folder>` installs
into that skills folder only. Run it again after an update to refresh the copy.
It never replaces a `using-ao` folder that it did not write.

```console
$ ao skills install --dir <folder>
Installed <folder>/using-ao
```

### Worked example: from token to finished task

The project's worker agent here is Claude Code. Long replies are cut at `...`.
Every step below exited `0`. A script should stop at any other exit code and
act on it as the [exit code table](#exit-codes-and---json) says, for example
hand exit `3` to the person.

1. The person makes the token:

   ```console
   $ ao token create notes-bot --level operate --project notes-app --expires 7d
   Made token notes-bot (tok_...): operate on notes-app, expires 2026-12-12 05:14.

     AO_TOKEN=aoa_...

   This is the only time the secret is shown. Revoke it with `ao token revoke notes-bot`.
   ```

2. The script or agent checks the token and the call:

   ```console
   $ export AO_TOKEN=aoa_...
   $ ao whoami
   token notes-bot tok_...
     grant: operate
     projects: notes-app
     expires: 2026-12-12 05:14
   $ brief="Add a subtract(a, b) function to calc.py next to add, then commit. Only edit files in this repository."
   $ ao task start "$brief" --project notes-app --worker --dry-run
   Would run orchestrator.delegate
     project  notes-app
     needs    operate
     you have operate
   Allowed. Nothing was changed.
   ```

3. It starts the task and waits until the agent has picked it up (exit `0`):

   ```console
   $ ao task start "$brief" --project notes-app --worker --wait --json
   {
     "status": "running",
     "taskId": "notes-app-2",
     "sessionIds": [
       "notes-app-2"
     ],
     "reason": "the agent is working on it (terminal session)",
     "fix": "",
     "agent": {
       "value": "claude-code",
       "source": "project worker agent"
     },
     "model": {
       "value": "",
       "source": "agent default"
     },
     "effort": {
       "value": "",
       "source": "agent default"
     }
   }
   ```

4. It waits until the agent stops working (exit `0`), then reads the result:

   ```console
   $ ao session wait notes-app-2 --timeout 20m
   notes-app-2: idle after 40s
   $ ao task status notes-app-2 --json
   {
     "status": "done",
     "taskId": "notes-app-2",
     "sessionIds": [
       "notes-app-2"
     ],
     "reason": "the agent finished its turn (terminal session history)",
     "fix": ""
   }
   $ ao session history notes-app-2 --limit 1
   ## Turn 1 of 1  2026-12-04T23:45:19Z  claude-code
   User:
   [via notes-bot] Add a subtract(a, b) function to calc.py next to add, then commit. Only edit files in this repository.

   Assistant:
   I added `subtract(a, b)` to `calc.py` right after `add` and committed it as `096eccb` on `orchestrator/add-a-subtract-2/root`.
   ...
   ```

5. It sends a follow-up and gets the reply in one call (exit `0`):

   ```console
   $ ao send --session notes-app-2 --message "Also add a test for subtract. Keep it short." --wait --json
   {
     "sessionId": "notes-app-2",
     "wait": {
       "sessionId": "notes-app-2",
       "state": "idle",
       "status": "idle",
       "waitedSeconds": 26
     },
     "reply": "I added `test_calc.py` and it passes. It's committed as `27783df` on `orchestrator/add-a-subtract-2/root`, but not pushed because the repo has no remote. ..."
   }
   ```

6. The person revokes the token when the work is done. A call with the revoked
   token then fails with exit `5`:

   ```console
   $ unset AO_TOKEN
   $ ao token revoke notes-bot
   Revoked notes-bot.
   $ AO_TOKEN=aoa_... ao whoami
   this agent token is unknown, revoked or expired on this machine (AGENT_TOKEN_INVALID) [request ...]
   ```

## Current commands

Product commands use daemon HTTP routes. The offline `ao triage` and `ao import` commands, and commands run with `--host cloud`, are the exceptions. Run `ao <command>
--help` for the authoritative flag shape.

### Daemon control

| Command                       | Purpose                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ao start`                    | Open the desktop application, downloading a release if necessary; the app supervises its daemon.                                                                        |
| `ao stop`                     | Gracefully stop the daemon via loopback `POST /shutdown` after verifying daemon identity.                                         |
| `ao serve` / `--json`         | Reuse the daemon serving this data dir, or start the hidden `ao daemon` detached (headless, no `AO_OWNER`) and wait for `/readyz`; `--foreground` runs or watches it in process. `--local-only` limits Orchestrator's own traffic to your AI providers, your Git host and your devices over Tailscale, saved for the data dir until `--local-only=false`. |
| `ao service install/status/uninstall` | Keep `ao serve --foreground` running as a launchd user agent (macOS), a systemd user unit (Linux) or a Task Scheduler task that starts at logon (Windows); never needs sudo or administrator rights. |
| `ao update` | Local only, no daemon route: run `scripts/install.sh` (`scripts/install.ps1` on Windows) again to move a CLI-only install under `~/.ao/host` to the newest release (the newest nightly on a nightly). With a self-hosted service installed, run `scripts/setup-self-hosted.sh --upgrade` instead, which takes the remote updater's lock and restarts the service. Fails for an `ao` the desktop app ships, which updates with the app. |
| `ao setup` / `--json` | One-command setup: the `ao serve` start path, `POST /api/v1/agents/readiness/ensure` + `POST /api/v1/agents/{id}/probe` (fix from `GET /api/v1/agents/auth-plans`), `GET /api/v1/system/github-auth`, `POST /api/v1/projects` (or reuse; `PUT /api/v1/projects/{id}/config` for a no-remote default branch), and `ao task start` with `--start`. Exit 0 ready, 10 needs a person, 1 failed, 2 usage, 3 task waiting on the user, 4 task submitted but the wait ended first (queued or interrupted; do not resend). `--check`/`--dry-run` write nothing. |
| `ao status` / `--json`        | Report daemon state from `running.json`, process liveness, `/healthz`, and `/readyz`.                                             |
| `ao doctor` / `--json`        | Check config, data directory, DB-file presence, daemon state and `git`; on Windows conpty is built in. |
| `ao completion <shell>`       | Generate completions for `bash`, `zsh`, `fish`, or `powershell`.                                                                  |
| `ao version` / `ao --version` | Print build metadata.                                                                                                             |
| `ao daemon`                   | Run the daemon in the foreground (normally supervised by the desktop app or an OS service manager).                               |
| `ao login` / `ao logout` | Sign in to your Orchestrator account from this machine, or forget that sign-in. |
| `ao hosts` | List your account's machines and whether each is online; `--host NAME` runs `task`, `spawn`, `session`, `subagent`, `project`, `send`, `orchestrator`, `pr`, `review`, `automation`, `search` or `artifact` on one of them. `--host cloud` runs some of them on Orchestrator Cloud (see below). |
| `ao remote`, `ao remote on\|off` | Show, turn on, or turn off this machine's authenticated remote access through the local daemon. |
| `ao remote setup <user@host>` / `--json` | No daemon route of its own: run the embedded `remote_setup.sh` on a Linux machine through the system `ssh`, one checked step at a time (Docker, `scripts/bootstrap-self-hosted.sh`, `ao remote on`, `gh auth login`, `git clone` and `ao project add`), then pipe `ao config export` into `ao config import` there. Exit 0 set up, 10 needs a person, 1 failed, 2 usage. |
| `ao config export [file]`, `ao config import <file\|->` | Read or save an allow list of `GET /api/v1/settings` and of each project's config through their own routes. `--dry-run` writes nothing. |
| `ao mcp` | Serve Orchestrator's tools over stdio MCP to an agent you start outside the app. The agent's MCP client starts it. |
| `ao skills install` | Install the `using-ao` skill, the guide to these commands, for an agent you start outside the app. |

### Remote access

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
and revokes paired devices. `ao remote view-only on` lets those devices, and
the account's other machines, see this machine but not send, start, stop or
type into anything; `off` gives them full access again. The LAN listener uses plain HTTP; do not publish
its port directly to the internet. Cloudflare terminates tunnel TLS and can see
its traffic.

`ao login`, `ao logout`, `ao hosts` and `--host` are described in
[Other machines](#other-machines).

`--host cloud` runs a command on Orchestrator Cloud with the account `ao
login` signed in to, in the organization the desktop app opens, or with the
API key in `AO_API_KEY` (see [Orchestrator Cloud API keys](#orchestrator-cloud-api-keys)). It covers
`ao session ls|get|history|wait|interrupt|answer|kill` (and `get --transcript`), `ao send` (not
`--steer`), `ao subagent start|ls|wait` (`start` needs `--session`), `ao task
start|status|wait`, `ao spawn` for a worker (`--project` required; no `--base`,
`--account`, `--issue`, `--claim-pr`, `--attach` or `--standalone`), `ao project
ls|get`, `ao folder` (an agent session can only `list`), and `ao artifact
ls|get|share|unshare|shares`; any other command says it is not available on Orchestrator Cloud yet.
`share`, `unshare` and `shares` need `ao login` (an API key is refused) and
Orchestrator running on this machine, which keeps the record of each link.
`--org <id, slug or name>` picks another of your organizations; with no match
it lists the ones you can use.
`ao task start --host cloud` needs `--project` (a Cloud project ID from `ao
project ls --host cloud`), does not take `--base`, and skips the agent sign-in
check. Sessions it starts open in Chat, and its messages are recorded as the
signed-in user. `--dry-run` is not available with `--host cloud`. A machine
named `cloud` is reached by its ID.

Releases before these commands name them `ao remote-host status`, `enable`,
`disable`, `link`, `pair`, `devices` and `require-device-credentials`, and have
no `ao login` or `ao hosts`. Newer releases still accept `ao remote-host` for
now and print the new name.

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
| `ao agent models <agent>`           | `GET /api/v1/agents/{agent}/models`; `--refresh` uses `POST .../models/refresh` |
| `ao account ls`                     | `GET /api/v1/agents/accounts`                  |
| `ao account default <account-id>`   | `POST /api/v1/agents/accounts/{id}/default`    |
| `ao account show [<session-id>]`    | `GET /api/v1/agents/accounts/sessions/{id}`    |
| `ao account switch <session-id> <account-id>` | `PUT /api/v1/agents/accounts/sessions/{id}`; `--wait` polls `GET /api/v1/sessions/{id}/interface-transition`; `--resume` sends `resumeUsageLimit`, so queued messages wait for the stopped request on the new account, waits too, then calls `POST /api/v1/sessions/{id}/conversation/usage-limit/resume` with the `resumeTurnId` and `resumeHarness` the move returned and the account. A later switch refuses it (`CHAT_RESUME_MOVED`), and a move with no request to resume is refused before it starts (`CHAT_USAGE_LIMIT_NOT_HELD`). If the caller gives up, the daemon tries to resume that request on that account and agent from 15 seconds after the move completes. It stops trying after about a minute, and the queue then stays behind the request, so check the chat. A restart does not lose this: the daemon resumes the request once the agent runs again, unless the session was ended or its agent stopped on purpose |
| `ao automation create/list/get/update/delete/run/runs` | `POST/GET/PATCH/DELETE /api/v1/automations`, `POST /api/v1/automations/{id}/run` |
| `ao project repo ls/add/rm <project>` | `GET/POST /api/v1/projects/{id}/repos`, `DELETE /api/v1/projects/{id}/repos/{name}`; adding to a project whose folder is the user's repo first moves it onto a root Orchestrator owns |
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
| `ao session ls`                     | `GET /api/v1/sessions` plus per-session PR summaries; shows branch, PR, CI, review, unresolved threads, activity, and age. `--mine` (inside a session) adds `parentSessionId=$AO_SESSION_ID`. |
| `ao session get <id>`               | `GET /api/v1/sessions/{id}`. `--transcript N` also reads `GET /api/v1/sessions/{id}/conversation` for chat sessions on the local daemon. |
| `ao session interrupt <id>`         | `POST /api/v1/sessions/{id}/conversation/interrupt` |
| `ao session kill <id>`              | `POST /api/v1/sessions/{id}/kill`              |
| `ao session restore <id>`           | `POST /api/v1/sessions/{id}/restore`           |
| `ao session exit-agent <id>`        | `POST /api/v1/sessions/{id}/exit-agent`        |
| `ao session resume-agent <id>`      | `POST /api/v1/sessions/{id}/resume-agent`      |
| `ao session rename <id> <name>`     | `PATCH /api/v1/sessions/{id}`                  |
| `ao session cleanup`                | `POST /api/v1/sessions/cleanup`                |
| `ao session delete <id>`            | `DELETE /api/v1/sessions/{id}?keepArtifacts=true`; artifact files stay on the Artifacts page, where they can't be edited and comments on them don't go to an agent. `--delete-artifacts` drops `keepArtifacts` so they are deleted too. |
| `ao session history [<id>]`        | `GET /api/v1/sessions/{id}/history`; turns newest first, defaulting to the current session. |
| `ao session top`                    | `GET /api/v1/sessions` and `GET /api/v1/usage/sessions/memory`; memory per live session. |
| `ao session claim-pr [<id>] <pr-ref>` | `POST /api/v1/sessions/{id}/pr/claim`        |
| `ao session fork <id> [--check]` | `POST /api/v1/sessions/{id}/fork`             |
| `ao session switch <id> [agent]` / `--from <agent> [agent]` `[--model <m>] [--effort <e>] [--permission <p>] [--force] [--resume] [-m <text>]` | `--from` lists via `GET /api/v1/sessions?active=true`; each switch is `POST /api/v1/sessions/{id}/provider-switch`, then `POST /api/v1/sessions/{id}/send` for `-m`. `--resume` sends `resumeUsageLimit` with the switch; the message always follows in a call of its own. On another agent the daemon switches, then sends the stopped request's one retry ahead of the queue; `X-AO-Provider-Switched: 1` on a failure means only the resume failed, and it is known unsent only with `CHAT_RESUME_QUEUED` or `CHAT_RETRY_BUSY`. On the same agent the daemon applies the settings and resumes in one step (`resumed`), or changes nothing; with no setting named it calls `POST .../conversation/usage-limit/resume`. In Orchestrator V2 an agent may switch only itself and its own workers (`NOT_YOUR_WORKER`) |
| `ao session answer <id> [<answer>...]` | `GET /api/v1/sessions/{id}/conversation`, then `POST .../conversation/approvals/{requestId}/resolve` or `.../inputs/{requestId}/resolve` |
| `ao subagent start "<brief>"`       | `POST /api/v1/sessions` with `kind: subagent` and the calling session, or `--session`, as parent; `--wait` then polls `GET /api/v1/sessions/{id}/subagent-result` |
| `ao subagent ls [<session-id>]`     | `GET /api/v1/sessions?kind=subagent` |
| `ao subagent wait [<id>...]`        | `GET /api/v1/sessions/{id}/subagent-result` until each has finished. Read by the session that started it, a result is not delivered to that session again. |
| `ao folder list` | `GET /api/v1/session-folders?project=<id>`; `__standalone__` is the standalone sessions' folders, and the default in a standalone session |
| `ao folder create <name> [session...]` | `POST /api/v1/projects/{id}/session-folders`; a folder that already has the name is used |
| `ao folder add <folder> <session...>`, `ao folder remove <session...>` | `POST /api/v1/projects/{id}/session-folders/assign`; all the sessions move, or none |
| `ao folder rename <folder> <new-name>` | `PATCH /api/v1/projects/{id}/session-folders/{folderId}` |
| `ao folder delete <folder>` | `DELETE /api/v1/projects/{id}/session-folders/{folderId}`; deleting keeps the sessions. An agent changes only its own project's folders (403, exit 1). `ao folder` takes `--host` only with `cloud` |
| `ao orchestrator ls`                | `GET /api/v1/orchestrators`                    |
| `ao orchestrator get/set-config/pause/unpause <id>`, `ao orchestrator routine ...` | Orchestrator V2 names for `ao project get/set-config` and `ao routine`: same `GET /api/v1/projects/{id}` and `PUT /api/v1/projects/{id}/config`. `pause`/`unpause` set `paused`. `ao routine pause/resume <id>` (and `ao orchestrator routine pause/resume`) use `POST /api/v1/projects/{id}/routines/{routineId}/pause`. `--orchestrator` is an alias of `--project` on `ao spawn` and `ao session` commands. |
| `ao send`                           | `POST /api/v1/sessions/{id}/send`; `--wait` then polls `GET /api/v1/sessions/{id}`. `--json` prints one object; with `--wait` it also holds the wait outcome and the agent's reply from `GET /api/v1/sessions/{id}/history?limit=1`. |
| `ao task start "<brief>"`           | `POST /api/v1/agents/{id}/probe`, then `POST /api/v1/orchestrators` and `POST /api/v1/sessions/{id}/conversation/messages` (or `/send` for a TUI orchestrator); `--worker` uses `POST /api/v1/orchestrators/delegate`. The agent, model and effort (text lines and `--json` fields) come from `GET /api/v1/sessions/{id}`. Exit 0 started, 1 failed or timed out, 2 usage error, 3 waiting on the user, 4 `--wait` ran out while still queued (do not resend), 5 refused by the grant or the token. |
| `ao task status/wait <task-id>`     | `GET /api/v1/sessions/{id}` and `GET /api/v1/sessions/{id}/conversation` (paged with `beforeSequence`), `GET /api/v1/reports?projectId=&sessionId=` and `GET /api/v1/sessions/{id}/background-tasks`; a sign-in fix comes from `GET /api/v1/agents/auth-plans`. |
| `ao report ...`                     | `POST /api/v1/reports`                         |
| `ao preview [url]`                  | `POST /api/v1/sessions/{id}/preview`           |
| `ao preview clear`                  | `DELETE /api/v1/sessions/{id}/preview`         |
| `ao preview start/status/stop`      | `POST/GET/DELETE /api/v1/sessions/{id}/preview/server` |
| `ao preview forward <session> [--host <name>]` | `GET /api/v1/sessions/{id}`; with `--host` then one `GET /api/v1/loopback-tunnel?port=` WebSocket on that machine for each connection to the printed address, until interrupted |
| `ao verify [--base <branch>] [--as-is] [--with <branch or pull request>] [--trust <pull request>] [--repo <name>=<folder>] [--url <address>] [--on <machine>] [--size <width>x<height>] [--with-me] [-- <test>]` | `GET /settings` for the chosen machine and, in a session, `GET /projects/{id}` for its base branch; merges the newest base branch into a copy; runs locally, or on a remote host over one `/verify-run` WebSocket; adds its report to the session's artifacts |
| `ao verify say <subtitle>` | runs locally, in the test of `ao verify`: starts a scene of its video |
| `ao verify cut` | runs locally, in the test of `ao verify`: leaves out what follows |
| `ao verify ask <step>` | runs locally, in the test of `ao verify --with-me`: hands a step to the person who takes part |
| `ao artifact add <path>...`         | `POST /api/v1/sessions/{id}/artifact-registrations` |
| `ao artifact ls <session>`          | `GET /api/v1/sessions/{id}`; lists its `artifactFiles` |
| `ao artifact get <session> <path>`  | `GET /api/v1/sessions/{id}/artifact-files/{path}?source=1`; saves the file under its own name in the current folder (refused if that file exists), `-o FILE` elsewhere, `-o -` to standard output. Up to 64 MiB. |
| `ao artifact share [<session>] <path>` | `POST /api/v1/sessions/{id}/artifact-snapshots` (copy, part hashes, uploads), then Orchestrator Cloud's `/me/artifact-shares` upload and finalize routes with the `ao login` sign-in, always with access `restricted` and `privateOnly`, then `POST .../artifact-snapshots/{snapshotId}/share-record`. With `--host cloud`, `POST /orgs/{org}/sessions/{id}/artifacts/share` and `PUT /api/v1/share-links` on this machine. Refused (exit `5`) when the file's link is public or shared with someone. Inside a session, only that session. In an Orchestrator Cloud session (the run-file says `hosted`), no sign-in: `POST /api/v1/sessions/{id}/artifact-shares` with the `path`, and `unshare` and `shares` use `DELETE` (with `?path=`) and `GET` on that route. |
| `ao artifact unshare [<session>] <path>` | `DELETE /me/artifact-shares/{shareId}` on Orchestrator Cloud, then `DELETE /api/v1/share-links/{shareId}` |
| `ao artifact shares [<session>]`    | `GET /api/v1/share-links`, then Orchestrator Cloud's `GET /me/artifact-shares` and each link's grants |
| `ao secrets [list]`                 | Orchestrator Cloud sessions only: `GET /api/v1/sessions/{id}/secrets` on the session's daemon. Names, modes, placeholders and how to use each, never a value. Elsewhere it says it works only in an Orchestrator Cloud session; so do the next three rows. |
| `ao skills list` / `fetch <folder>` / `save <dir> [--folder <name>]` | `GET /api/v1/sessions/{id}/personal-skills`, `POST .../personal-skills/{folder}/fetch` (prints the installed folder), `POST .../personal-skills` with the absolute `dir` and `folder` |
| `ao repo-request <owner/repo> [--action <a>] [--wait [--timeout <d>]]` | `POST /api/v1/sessions/{id}/repo-requests`; `--wait` polls `GET .../repo-requests/{requestId}` every 15 s while it is `pending`, and exits `4` at `--timeout`. The daemon checks an approved repository out beside the session's checkout. `declined` fails with the reason. |
| `ao worker pause <worker-session-id>` | `POST /api/v1/sessions/{id}/pause` for one of the caller's workers |
| `ao render <file.html>`             | `POST /api/v1/sessions/{id}/renders` (`/renders/check` validates first) |
| `ao pane ls/split/run/read/send/close/interrupt/remove/ungroup/focus` | `/api/v1/sessions/{id}/panes`, `/panes/input`, `/panes/output` |
| `ao cloud advise [--workers N]`     | `GET /api/v1/desktop/cloud-suggestions/sessions/{id}/advice`; needs the session capability |
| `ao cloud suggest --reason ...`     | `POST /api/v1/desktop/cloud-suggestions/sessions/{id}/requests`; the desktop app applies its gates and caps |
| `ao device setup/status`            | `POST /api/v1/devices/setup`, `GET /api/v1/devices` |
| `ao device open/install/launch/close` | `/api/v1/sessions/{id}/device` and `/device/{action}`. `install` without a path runs the project's `@expo/fingerprint` and installs the build saved for that native code; `launch --dev-server <port>` points a debug app at that port |
| `ao search [query]`                 | `GET /api/v1/search/sessions`; `--index-status` and `--reindex` use `/search/index-status` and `/search/reindex` |
| `ao dev import-projects`            | `POST /api/v1/dev/import-projects` (hidden)    |
| `ao browser ...`                    | `GET /api/v1/browser/status`, `POST /api/v1/browser/commands` |
| `ao browser chrome status\|setup\|remove` | `GET`, `POST`, `DELETE /api/v1/browser/chrome` |
| `ao hooks <agent> <event>`          | `POST /api/v1/sessions/{id}/activity` (hidden) |

`ao agent ls` asks the daemon to ensure display readiness, then prints the
existing table or legacy JSON projection. The daemon alone decides whether a
native check is needed. `--refresh` is a deprecated compatibility flag that
forces fresh installation and authentication checks before printing.

`ao agent models <agent>` prints the model catalog the app's pickers show, less
the models of providers that are not set up and those switched off in Settings. `ao spawn --model` and
`ao review trigger --model` are checked against the same catalog.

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
turns off the session's automatic CI, merge-conflict and review-comment fixing
(`PATCH /api/v1/sessions/{id}/auto-inject-ci`, which covers merge conflicts too,
and `.../auto-inject-review`) and
its native auto-review (`PUT /api/v1/sessions/{id}/auto-review`), so the session
gets none of the PR's CI failures, merge conflicts, or review comments. These
switches cover every PR the session owns; if the claim is refused, the CLI puts
them back. `--review` implies `--no-takeover`, so it never takes the PR from a
session that is working on it. To take the PR over, run `ao session claim-pr <pr-ref> --review=false`,
which turns CI, merge-conflict and review-comment fixing back on.

Both `ao session claim-pr` and `ao spawn --claim-pr` claim ownership metadata
only. The claim step does not check out a branch or change HEAD, so
`branchChanged: false` renders as `checkout: not performed; workspace unchanged`
without asserting that HEAD matches the provider PR. `ao session claim-pr --json`
keeps that field; `ao spawn --json` leaves it out when it is false. Verify the branch and HEAD before
editing or pushing. Automatic checkout is deferred until exact-head verification,
takeover, concurrent provider changes, and worktree preservation can be handled
together.

`ao report` persists a worker-originated coordination claim before reporting
success. `--note` and free-form text are each limited to 1000 characters; a routine worker's `--done` note may use up to 4000.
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
session, the desktop also opens that tab on it, if no artifact is open and the
side panel is on Summary, on a Browser with no page (open or closed on either),
or open on the artifact list. Otherwise it leaves the panel as it is, badges the
Artifacts tab and shows a notice with an Open button; an artifact registered
before you opened the session, or in a terminated session, waits in the
Artifacts tab. `ao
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

Add `--admin` only for an explicitly authorized direct squash merge. The CLI
first checks the signed-in account's merge access for that PR. If it cannot
confirm access, it stops. Otherwise it skips the readiness check and merge
queue. The head check and provider enforcement still apply.

PR actions are available through `ao pr merge` and
`ao pr resolve-comments`. Review actions are available through `ao review ls`,
`ao review trigger` (also `execute` and `restart`), `ao review cancel` (also
`stop`), and `ao review submit`. `ao review ls --unsubmitted` adds the full last
message of each Chat review that ended without submitting; it is not a review
result.

### Test suite

`ao verify`, `ao remote setup`, `ao config`, `ao preview forward` and `ao preview start`
without `.ao/launch.json` are a preview. They work only while Developer mode and
**Test suite** are on in the app (Settings > General). Until then they are hidden,
a command that is run anyway says where to switch it on and does nothing else
(exit code 77 for `ao verify`, 5 for the others), and no agent is told of them: the
installed `using-ao` guide and the workers' instructions leave them out, and the
`test-suite-setup` skill is not installed. Sessions
that are open when the switch changes keep their instructions; the commands follow
at once.

The app keeps the switch in the daemon (`PATCH /api/v1/settings/test-suite`), turns
it off with Developer mode, and sends it to the connected remote hosts and to
Orchestrator Cloud, whose sessions follow at the next start of their worker. A host
tests for another computer only while the switch is on there: otherwise that `ao verify`
says so and ends with exit code 77. An older host or control plane ignores it. `AO_TEST_SUITE=1` stands for the switch
where no app can be asked: in a Cloud session, and while `ao remote setup` sets up
a machine.

Workers write `.ao/verify.json` when their project has none. When a test lacks
something, such as Docker, they follow the `test-suite-setup` skill
(`<data dir>/skills/test-suite-setup/SKILL.md`): it installs what is missing on a remote
host, and on a person's own computer only after they agreed (`ao verify --install` on
Linux, Homebrew on macOS).

Without `.ao/launch.json`, `ao preview start` keeps the app of `.ao/verify.json`
running, for people who look at a pull request. A hidden `ao preview-host`
process holds it, with a port and a Docker Compose project apart from those of
`ao verify`. It stops the app when the daemon closes its standard input: on
`ao preview stop`, when the session ends, when the session's last open pull
request is merged or closed, and when the daemon quits or crashes. After a
restart of the machine the next daemon runs the stop command that was cut off;
neither case starts the app again. `ao preview forward` runs on the developer's
own computer and gives the app an address there.

## Configuration

The CLI and daemon share the same environment-driven config:

| Var                   | Default              | Purpose                                                                                        |
| --------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
| `AO_PORT`             | `3001`               | Loopback daemon port.                                                                          |
| `AO_RUN_FILE`         | `~/.ao/running.json` | PID/port handshake.                                                                            |
| `AO_DATA_DIR`         | `~/.ao/data`         | SQLite data directory.                                                                         |
| `AO_LOG_LEVEL`        | `debug`              | Daemon log level: `trace`, `debug`, `info`, `warn` or `error`. Unknown values fall back to `debug`. `trace` adds the desktop app's routine reads (fast, successful GET, HEAD and OPTIONS requests). The desktop app run from source (`npm run dev`) defaults to `trace` unless the shell sets it. |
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

A command a token should reach needs its route in the action catalog
(`backend/internal/access/catalog.go`), with its level and the place its project
comes from. `TestRealRouterHoldsEveryActionToItsLevel` runs every action at
every level through the real router, and `TestRealRouterGatesTokensAndServesWhoami`
fails for an action whose route is not in the API spec. A new exit code needs a
new meaning in the [exit code table](#exit-codes-and---json).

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
canonical when configured, otherwise origin. In an Orchestrator Cloud session,
a bare number run inside one of the session's other repositories resolves
against that repository instead. A full PR/MR URL may name either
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
