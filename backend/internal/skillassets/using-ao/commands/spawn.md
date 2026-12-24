# ao spawn

Spawn a worker or orchestrator agent session in a registered project, or a standalone worker session that is not tied to a project.
Standalone sessions run in an Orchestrator-managed directory. Register a project first with `ao project add` for project-scoped sessions.

For a helper that works in this session's folder and stays out of the sidebar,
use [`ao subagent`](subagent.md).

To wait for a session you spawned, run `ao session wait <id>` once, not a loop of
`ao session get`. In a chat whose shell cannot reach the daemon, use the
`session_wait` tool.

## Syntax

```
ao spawn [flags]
```

## Flags

| Flag | Meaning | Default / Required |
|---|---|---|
| `--branch string` | Branch for the session worktree | `orchestrator/<session-id>/root` |
| `--base string` | Start the session's branch from this branch, to stack on its PR; with `--branch`, that branch must be new. Single-repository projects only: a workspace or Scratch project refuses it | The project's default branch |
| `--claim-pr string` | Claim an existing PR. For review-only work, add `--no-takeover --review` | - |
| `--kind string` | Session role: `worker` or `orchestrator` | `worker` |
| `--harness string` | Agent harness to use (see list below) | Project `worker.agent`; required if the project has none |
| `--issue string` | Issue id to associate with the session | - |
| `--model string` | Agent model override for this session only; overrides project/role config | - |
| `--effort string` | Reasoning effort override for this session only (for example `low`, `medium`, `high`); overrides project/role config | - |
| `--permission string` | Permission mode for this session only: `default`, `accept-edits`, `auto`, or `bypass-permissions`; a spawn from a session in the same project cannot exceed the project's role setting, and an orchestrator cannot exceed its own mode when the project sets none | The project's role setting; when the project sets none, a worker spawned from an orchestrator takes the orchestrator's mode |
| `--account string` | Claude Code, Codex or Antigravity (agy) account id to start on (from `ao account ls`); the account must be signed in | The agent's default account |
| `--name string` | Display name shown in the sidebar (max 100 characters) | Required |
| `--mode chat\|tui` | Initial session interface; Chat requires harness support (including Grok Build via native ACP) | Daemon default, otherwise Terminal UI |
| `--output artifact` | Request finished user-facing files in the worker’s artifact directory instead of a PR or MR. Omit this flag for mixed requests. | Ordinary task |
| `--review` | Claim the PR to review it, not work on it: turn off automatic CI and review-comment fixing and native auto-review before the claim. Implies `--no-takeover` | Requires `--claim-pr` |
| `--no-takeover` | Refuse if another active session owns the claimed PR (requires `--claim-pr`) | - |
| `-p, --project string` | Project id to spawn the session in | Optional when `--standalone` is used; defaults to `AO_PROJECT_ID` or the current repo's registered project |
| `--standalone` | Spawn a projectless worker session in an Orchestrator-managed directory | Disabled when `--project` is set |
| `--prompt string` | Initial prompt for the agent | - |
| `--runs-on string` | Where a project's worker runs: `auto`, `here` (this computer), `cloud`, or the name of another of the user's computers that has the project. See [Where the worker runs](#where-the-worker-runs) | The orchestrator's setting, else `auto` |
| `--skip-agent-check` | Skip CLI readiness warnings; the daemon still validates launch readiness | - |
| `--tracker-provider string` | Issue tracker provider: `github` or `gitlab` | `github` |

`--agent` is an alias for `--harness`.

It prints `spawned session <id> "<name>" (<status>)`; with `--json`,
`{session: {id, status, displayName, url?, provisionState?}, ...}`, where
fields marked `?` are left out when empty. If the command exits with an error,
a session may or may not exist: check `ao session ls` before spawning again, and
follow the error's own retry advice. Pass the session id to `ao session wait`.

## Where the worker runs

On a computer that is connected to Orchestrator Cloud, a project's workers can
run on this computer, in Cloud, or on another of the user's computers. They
report to the project's orchestrator from every place. `ao spawn` then prints
where the worker runs, and why when nobody said it; with `--json` that is
`runsOn: {place, name, why?}`.

- Pass `--runs-on` when the user says where. Without it the orchestrator's own
  setting decides (`ao orchestrator set-config <id> --workers-run-on ...`), and
  without a setting `auto` does: this computer, or Cloud while this computer is
  busy and Cloud can take the worker. `auto` never picks another computer.
- `--runs-on cloud` makes the project's place in Cloud when it has none. It
  needs Orchestrator's GitHub App on the project's repositories, and a sign-in
  to Orchestrator Cloud: the open Orchestrator app's, or else `ao login`.
- Exit `5` with "Cloud has no room" means that nothing started: the user's plan
  is full, and either they want the worker in Cloud or this computer is busy too.
  Ask them: wait until a worker finishes, run it here anyway (`--runs-on here`),
  or upgrade the plan. Don't choose for them.
- `--branch`, `--base`, `--issue`, `--claim-pr`, `--account` and `--mode tui`
  work only on this computer.

Without that connection every worker runs on this computer.

Available harnesses: `claude-code`, `codex`, `aider`, `opencode`, `opencode-v2`, `grok`, `droid`, `amp`, `agy`, `crush`, `cursor`, `qwen`, `gemini`, `copilot`, `goose`, `auggie`, `continue`, `devin`, `cline`, `kimi`, `muse`, `kiro`, `kilocode`, `vibe`, `pi`, `kimchi`, `prime-agent`, `autohand`, `omp`, `fx`, `unreal-agent`, `codewhale`, `mimo-code`, `deepseek-harness`, `openhands`, `command-code`, `mastra-code`, `docker-agent`, `minimax-code`, `memcode`, `hermes`, `stakpak`, `open-interpreter`, `tau`, `perplexity`, `freebuff`. Check `ao agent ls --refresh` for readiness on the installed build. `unreal-agent` and `docker-agent` are Chat-only.

`fx` is experimental.

`freebuff` is Terminal UI only, and its sessions cannot start yet: Freebuff has no private channel for standing instructions, so spawn and restore fail with `STANDING_INSTRUCTIONS_UNSUPPORTED`.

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
