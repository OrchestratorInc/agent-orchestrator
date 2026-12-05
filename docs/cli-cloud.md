# Orchestrator Cloud from the `ao` CLI

`ao cloud` does from the terminal what the desktop app does with Orchestrator
Cloud: start and follow cloud sessions, set up cloud projects, schedule
automations, connect GitHub and agent accounts, make service keys, set limits
and check usage. It needs neither the app nor the local daemon, so it runs on a
laptop, a VM, over SSH, inside an agent's session and in CI.

Every command takes `--json` (machine-readable output on stdout), `--org <id or
slug>` (for this call only) and `--cloud-url`. The exit codes are stable, as for
`ao task`:

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Failed (the error names AO Cloud's code and request id). |
| 2 | Usage error: a wrong flag or argument. |
| 3 | A person must act: sign in, confirm a sign-in, connect GitHub, choose a plan, end a session or raise a limit, answer the agent. |
| 4 | Accepted, but a `--wait` ended before it was confirmed. Do not repeat it. |

With `--json`, an error is one JSON object on stderr, `{"error": {"code", "message",
"requestId", "details", "status", "exitCode"}}`, and stdout stays empty. `code` is AO
Cloud's error code, or `USAGE_ERROR`, `NEEDS_USER`, `NOT_SIGNED_IN`, `TIMED_OUT` or
`FAILED`.

## Signing in

### People: `ao cloud login`

```
ao cloud login
```

prints a link (and, with `--qr`, a QR code). Open it on any device, sign in,
and check that the page shows the printed code. The CLI then trades the
sign-in for its own Orchestrator tokens and keeps only those, in
`cloud-cli-auth.json` (mode 0600) under the AO state dir, apart from the
desktop app's and `ao login`'s sign-ins:

- an access token (`aoc_...`) that lasts an hour, and
- a refresh token (`aor_...`) that changes every time it is used, stops
  working after 30 days unused, and after 90 days in all.

The CLI renews the access token by itself, one command at a time, under a file
lock. If a copy of an old refresh token is ever used again, Orchestrator Cloud
signs that whole sign-in out, so a stolen copy and the real one cannot both
work; the CLI then asks you to sign in again (exit 3).

Orchestrator Cloud also checks every sign-in with WorkOS as it is used. If you
leave the organization, your account is deleted, or you sign out of WorkOS
everywhere, the CLI sign-in ends for good and the CLI asks you to run `ao cloud
login` (exit 3). If WorkOS cannot be asked for a moment, the CLI says
"Orchestrator Cloud can't confirm your sign-in right now; try again shortly"
(exit 1) and keeps your sign-in.

`ao cloud logout` signs the CLI out on Orchestrator Cloud and forgets it here.
`ao cloud cli-sessions ls` lists your CLI sign-ins on every machine, and `ao cloud
cli-sessions revoke <id>` signs one out.

Where Orchestrator Cloud does not offer CLI tokens yet, `ao cloud login` keeps
the account sign-in it always used and moves to CLI tokens once they are
offered. `ao cloud whoami` says which one you have.

If the trade fails for any other reason than Orchestrator Cloud not offering
CLI tokens, `ao cloud login` saves nothing and asks you to run it again. If CLI
tokens are turned off later, the next renewal asks you to run `ao cloud login`
(exit 3), which then keeps the account sign-in.

#### Confirming your sign-in

Making a service key, changing limits, inviting people and changing roles need
a WorkOS sign-in from the last 10 minutes, as GitHub's sudo mode does (revoking a
key does not).
When Orchestrator Cloud answers 403 `REAUTH_REQUIRED`, the CLI prints why (for
example "Creating a service key needs you to confirm your sign-in."), runs the
same code sign-in as `ao cloud login`, and sends that one request again with the
fresh sign-in. It never saves that sign-in. Without a terminal, or with
`AO_API_KEY`, it exits 3 instead: a service key cannot confirm anyone.

`ao cloud login` signs in to `--cloud-url`, else `AO_CLOUD_URL`, else the
daemon's Orchestrator Cloud, else `https://api.aoagents.dev`. Other commands
use the URL you signed in to and refuse to send your tokens anywhere else.

### Scripts and CI: service keys

An organization owner or admin makes a key:

```
ao cloud key create --name github-actions --expires-in-days 90 --max-sessions 3
```

The secret (`aok_...`) is printed once, on stdout; store it in your CI's secret
store and set it as `AO_API_KEY`. With `AO_API_KEY` set, every `ao cloud`
command uses the key, whatever sign-in the machine has (as `GH_TOKEN` works for
`gh`). A key:

- works in its one organization, with a member's rights; sessions it starts
  belong to the person who made it and record the key;
- cannot manage keys, members, billing, limits or organization settings, or
  change a project's environment (AO Cloud answers 403 `SERVICE_KEY_FORBIDDEN`,
  exit 1), or a project's admin settings (Setup and Cleanup, rules, repositories,
  start and working folder, intake: 403 `ORG_ADMIN_REQUIRED`, exit 3, as for a
  member);
- expires after 1 to 365 days (90 by default), and `ao cloud key revoke <id>`
  stops it at once. It also stops when its creator leaves the organization or is
  no longer an owner or admin; automations saved with it then fail with
  `SERVICE_KEY_REVOKED` and turn off;
- can carry its own limits (`--max-sessions`, `--max-minutes-per-day`) on top
  of the organization's.

A GitHub Actions step:

```yaml
- run: ao cloud session create --project api --prompt-file .ao/nightly.md --wait
  env:
    AO_API_KEY: ${{ secrets.AO_API_KEY }}
```

## Commands

### Account and organizations

| Command | What it does |
| --- | --- |
| `ao cloud login` / `logout` / `whoami` | Sign in, sign out, show who and where. |
| `ao cloud org ls` / `org use <org>` | List organizations; pick the active one. |
| `ao cloud cli-sessions ls` / `revoke <id>` | Your CLI sign-ins. |

### Sessions

| Command | What it does |
| --- | --- |
| `ao cloud session create --project <p> --prompt <task>` | Start a worker (or `--kind orchestrator`) on a project. `--harness`, `--model`, `--effort`, `--branch`, `--interface chat\|tui`, `--mode`, `--approval-mode`, `--account`, `--output artifact`, `--prompt-file`, `--wait`. |
| `ao cloud agent spawn --harness <h> <prompt>` | Start a standalone agent, with no project. |
| `ao cloud session ls` / `get <id>` | List sessions, or show one. |
| `ao cloud session send <id> <message>` | Message a session (`-` reads stdin, `--file`, `--wait` for the answer). |
| `ao cloud session wait <id>` | Wait until it started (`--until started`) or its turn finished (`--until idle`). |
| `ao cloud session interrupt <id>` | Stop the agent's current turn. |
| `ao cloud session transcript <id>` | Print the conversation (`--json`: the raw events). |
| `ao cloud session rename <id> <title>` | Rename it. |
| `ao cloud session kill <id>` (or `end`) | End it; its history stays. `--delete-artifacts`. |
| `ao cloud session resume <id>` | Wake a paused session, or restore an ended one. |
| `ao cloud session open <id>` | Open it in the Orchestrator app (`ao://` link). |

`ao spawn --cloud` and `ao task start --cloud` do the same as `ao cloud session
create` (and, for `task start`, send the brief to the project's running
orchestrator when there is one).

### Projects

| Command | What it does |
| --- | --- |
| `ao cloud project ls` / `get <project>` | List projects, or show one (by id or name). |
| `ao cloud project create --repo OWNER/NAME` | Create a project from a repository the GitHub App reaches; `--standalone --name N` makes one with no repository. |
| `ao cloud project settings <project>` | Change agents, models, rules, additional repositories, branch prefix and more; `--config FILE` for any other setting. |
| `ao cloud project env get <project>` | List environment variable names. Values are never printed. |
| `ao cloud project env set <project> NAME -` | Set a variable, reading the value from stdin. |
| `ao cloud project env unset <project> NAME` | Remove a variable. |
| `ao cloud project setup get` / `set <project>` | Show or replace the Setup and Cleanup commands. |
| `ao cloud project delete <project> --yes` | Delete a project. |

### Automations, GitHub, agent accounts

| Command | What it does |
| --- | --- |
| `ao cloud automation ls` / `get` / `create` / `update` / `enable` / `disable` / `run` / `runs` / `delete` | Scheduled prompts (`--rrule` or `--cron`, `--timezone`). |
| `ao cloud github status` / `connect` / `repos` | The organization's GitHub App. `connect` opens your browser and waits; without a terminal it prints the link and exits 3. |
| `ao cloud account ls` / `connect <agent>` / `default` / `rename` / `remove` | Your coding-agent accounts. `connect claude-code` signs in with Anthropic in the browser; `connect codex` runs `codex login` in a private folder; any agent takes a key from stdin with `--secret -`. Nothing is saved on this machine. |

### Keys, limits, usage, artifacts

| Command | What it does |
| --- | --- |
| `ao cloud key ls` / `create` / `revoke` | Service keys (owners and admins). |
| `ao cloud limits get` / `set` | The organization's own limits: `--max-sessions`, `--max-minutes-per-day` (`none` removes one). |
| `ao cloud usage` | Plan, session minutes and plans on offer. `usage upgrade --plan P` opens checkout; `usage portal` manages billing; `usage reset` uses a manual reset. |
| `ao cloud artifact ls <session>` / `download <session> <path>` | A session's artifact files (`--all`, `-o`). |

## Limits

Owners and admins cap what the organization runs, for the app, the CLI and
keys alike:

```
ao cloud limits set --max-sessions 5 --max-minutes-per-day 600
```

A start or wake over a limit is refused with 429 `ACTIVE_SESSION_LIMIT_REACHED`
or `DAILY_MINUTES_LIMIT_REACHED` (exit 3: whose limit, how much is in use, and
when it resets); running sessions are never stopped by it. A key's own limits
apply on top.

## Security notes

- Nothing the CLI stores or sends is signed with RSA or elliptic curves: the
  Orchestrator tokens are 32 random bytes each, which a quantum computer can
  neither forge nor recover, and AO Cloud stores only their SHA-256.
- The CLI's TLS keeps Go's default key exchange, whose first choice is the
  hybrid post-quantum X25519MLKEM768.
- Secrets never go on the command line: `env set ... -`, `account connect
  --secret -` and `session send ... -` read from stdin.
- Each request names the CLI (`X-AO-Client: cli`, its version, and whether it
  ran at a terminal, in CI, inside an agent or in a script), so Orchestrator
  Cloud can count how its clients are used. It authorizes nothing. See
  [telemetry](telemetry.md) for the CLI's own usage events and how to turn them
  off.
