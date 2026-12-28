# ao spawn

Spawn a worker or orchestrator agent session in a registered project, or a standalone worker session that is not tied to a project.
Standalone sessions run in an Orchestrator-managed directory. Register a project first with `ao project add` for project-scoped sessions.

For a helper that works in this session's folder and stays out of the sidebar,
use [`ao subagent`](subagent.md).

To wait for a session you spawned, run `ao session wait <id>` once, not a loop of
`ao session get`. In a chat whose shell cannot reach the daemon, use the
`session_wait` tool.

Use `ao spawn --name Check --prompt "Check these" --attach screen.png --attach notes.txt`.
To forward a file from this chat, give its `.ao/attachments/…` path.
Repeat `--attach` for up to eight files. Retry the same files and text with
the same `--client-message-id` if delivery is uncertain.

If the daemon returns `WORKER_LIMIT_REACHED`, it started no new worker and
queued no request. Keep the task and retry after a worker is archived.
The daemon's `AO_MAX_CONCURRENT_SESSIONS` setting applies across local projects
and standalone workers. Zero or unset allows unlimited workers.

## Syntax

```
ao spawn [flags]
```

## Flags

| Flag | Meaning | Default / Required |
|---|---|---|
| `--branch string` | Branch for the session worktree. In a single-repository project, a branch not known on this computer is looked up on `origin`; if that lookup gets no answer, the start fails instead of creating the branch from the default. With `--base`, or in a workspace project, the branch is created without that check | `orchestrator/<session-id>/root` |
| `--base string` | Start the session's branch from this branch, to stack on its PR; with `--branch`, that branch must be new. Single-repository projects only: a workspace or Scratch project refuses it | The project's default branch |
| `--claim-pr string` | Claim an existing PR. For review-only work, add `--no-takeover --review` | - |
| `--kind string` | Session role: `worker` or `orchestrator` | `worker` |
| `--harness string` | Agent harness to use (see list below) | Project `worker.agent`; required if the project has none |
| `--issue string` | Issue id to associate with the session | - |
| `--model string` | Agent model override for this session only; overrides project/role config | - |
| `--effort string` | Reasoning effort override for this session only (for example `low`, `medium`, `high`); overrides project/role config | - |
| `--permission string` | Permission mode for this session only: `default`, `accept-edits`, `auto`, or `bypass-permissions`; a spawn from a session in the same project cannot exceed the project's role setting, and an orchestrator cannot exceed its own mode when the project sets none | The project's role setting; when the project sets none, a worker spawned from an orchestrator takes the orchestrator's mode |
| `--account string` | Claude Code, Codex, Antigravity (agy) or OpenCode account id to start on (from `ao account ls`); the account must be signed in | The agent's default account |
| `--name string` | Display name shown in the sidebar (max 100 characters) | Required |
| `--folder string` | Sidebar folder to file the worker in as it starts, by name or id from `ao folder list`. As an orchestrator, a folder of your own list, even for a worker in another project. A new name makes the folder. See [folder.md](folder.md) | No folder |
| `--mode chat\|tui` | Initial session interface; Chat requires harness support (including Grok Build via native ACP) | Daemon default, otherwise Terminal UI |
| `--output artifact` | Request finished user-facing files in the worker’s artifact directory instead of a PR or MR. Omit this flag for mixed requests. Ask for before/after pictures on the PR or MR, not as an artifact. | Ordinary task |
| `--review` | Claim the PR to review it, not work on it: turn off automatic CI and review-comment fixing and native auto-review before the claim. Implies `--no-takeover` | Requires `--claim-pr` |
| `--no-takeover` | Refuse if another active session owns the claimed PR (requires `--claim-pr`) | - |
| `-p, --project string` | Project id to spawn the session in | Optional when `--standalone` is used; defaults to `AO_PROJECT_ID` or the current repo's registered project. With `--host`, give it or `AO_PROJECT_ID`: the current folder names no project on that machine |
| `--host NAME` | Start the session on another machine signed in to your account. Takes `--dry-run` to check the spawn without starting it. Refuses `--review`. `--org` works only with `--host cloud`; see [On Orchestrator Cloud](#on-orchestrator-cloud) for what differs there | This machine |
| `--standalone` | Spawn a projectless worker session in an Orchestrator-managed directory | Disabled when `--project` is set |
| `--prompt string` | Initial prompt for the agent | - |
| `--temporary-browser` | Start the session's browser signed out and separate from every other session; its data is cleared when the session ends. See [Which browser a worker gets](#which-browser-a-worker-gets) | The project's browser setting, otherwise the user's shared, signed-in profile |
| `--skip-agent-check` | Skip CLI readiness warnings; the daemon still validates launch readiness | - |
| `--tracker-provider string` | Issue tracker provider: `github` or `gitlab` | `github` |

`--agent` is an alias for `--harness`.

It prints `spawned session <id> "<name>" (<status>)`, with `in folder "<folder>"` after it for `--folder` (`, folder "<folder>" requested` with `--host`, whose daemon may be older); with `--json`,
`{session: {id, status, displayName, url?, provisionState?, harness?, model?, modelPending?, effort?}, ...}`, where
fields marked `?` are left out when empty. The session reports the settings
returned by the daemon. A true `modelPending` means the model is still being
determined. Check the account with `ao account show <id>`.
If the command exits with an error,
a session may or may not exist: check `ao session ls` before spawning again, and
follow the error's own retry advice. Pass the session id to `ao session wait`.

Available harnesses: `claude-code`, `codex`, `aider`, `opencode`, `opencode-v2`, `grok`, `droid`, `amp`, `agy`, `crush`, `cursor`, `qwen`, `gemini`, `copilot`, `goose`, `auggie`, `continue`, `devin`, `cline`, `kimi`, `muse`, `kiro`, `kilocode`, `vibe`, `pi`, `kimchi`, `prime-agent`, `autohand`, `omp`, `fx`, `unreal-agent`, `codewhale`, `mimo-code`, `deepseek-harness`, `openhands`, `command-code`, `mastra-code`, `docker-agent`, `minimax-code`, `memcode`, `hermes`, `stakpak`, `open-interpreter`, `tau`, `perplexity`, `freebuff`. Check `ao agent ls --refresh` for readiness on the installed build. `unreal-agent` and `docker-agent` are Chat-only.

`opencode` is OpenCode 1 and `opencode-v2` is OpenCode 2. When only the other version is installed, spawn uses that one, and the session's harness shows which. When both are installed, a spawn without `--harness` uses OpenCode 2, also where the project or Settings names `opencode`.

`fx` is experimental.

`freebuff` is Terminal UI only, and its sessions cannot start yet: Freebuff has no private channel for standing instructions, so spawn and restore fail with `STANDING_INSTRUCTIONS_UNSUPPORTED`.

## On Orchestrator Cloud

`ao spawn --host cloud` starts a worker in a Cloud project. Give `--project` with
an id from `ao project ls --host cloud`.

- Not available: `--dry-run`, `--kind orchestrator`, `--standalone`, `--base`,
  `--account`, `--issue`, `--claim-pr`, `--attach` and `--temporary-browser`.
- `--permission auto` needs `--mode chat`, the default there.
- `--folder` files the worker in the project's folders, which everyone in the
  project sees. An agent on a computer cannot use it: only that Cloud project's
  own orchestrator, or a person, changes its folders.

## Which browser a worker gets

By default every session's browser uses the user's one signed-in profile, so
workers share logins: signing in or out in one changes the others. If the
project's "Sessions start in" setting is Temporary, every worker gets a temporary
browser without the option. The desktop does not read that setting for a session
on another computer, so pass the option there.

- Pass `--temporary-browser` (`browserTemporary: true` on the `session_spawn`
  tool) when a worker needs a clean or separate login, for example to test as a
  second customer or to test a signed-out page. Pass it for each such worker: two
  temporary browsers are also separate from each other.
- Leave it out when the worker needs the user's sign-ins. A temporary browser has
  none. In a project set to Temporary, ask the user to pick their profile for that
  session in the Browser panel.
- It cannot be added to a running session. The user can still pick another
  profile for that session, and their choice wins.
- Tell the worker to run `ao browser status` before it relies on a separate
  login. If that names a persistent profile, for example because an older
  desktop app shows the browser, it must stop and say so.
- It has no effect in Chrome mode, which is the user's own Chrome. A computer
  whose sessions all share one remote browser refuses the option.

## Examples

```bash
# Spawn a worker for issue 142 in the agent-orchestrator project
ao spawn --project agent-orchestrator --issue 142 --name "fix-session-leak" --prompt "Fix the session leak described in issue 142. Branch off upstream/main."
```

```bash
# Spawn a worker to continue implementation on an existing PR
ao spawn --project agent-orchestrator --name "continue-pr-88" --claim-pr 88 --prompt "Continue implementation on PR 88."
```

```bash
# Spawn a worker to review someone else's PR: it claims the PR with automatic
# fixing and native auto-review off, so it gets none of the PR's CI failures or
# review comments
ao spawn --project agent-orchestrator --name "review-pr-88" --claim-pr 88 --no-takeover --review --prompt "Review PR 88 and submit only the requested provider review. The PR is not the user's; do not change it."
```

```bash
# Spawn an orchestrator using the project's orchestrator configuration
ao spawn --project agent-orchestrator --kind orchestrator --name "coordinate-fix" \
  --prompt "Coordinate the fix and report the worker PR."
```

```bash
# Spawn a standalone worker whose deliverable is an artifact file, not a PR
ao spawn --standalone --agent claude-code --output artifact --name "q3-report" \
  --prompt "Write a one-page summary of Q3 incidents."
```

```bash
# Associate a GitLab issue with a worker
ao spawn --project my-gitlab-app --issue 42 --tracker-provider gitlab \
  --name "fix-issue-42" --prompt "Fix GitLab issue 42."
```

```bash
# Spawn two workers that must not share a login
ao spawn --project shop --name "test-as-buyer" --temporary-browser --prompt "Sign up as a new buyer and place an order."
ao spawn --project shop --name "test-as-seller" --temporary-browser --prompt "Sign up as a new seller and list an item."
```
