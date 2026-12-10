# ao spawn

Spawn a worker or orchestrator agent session in a registered project, or a standalone worker session that is not tied to a project.
Standalone sessions run in an Orchestrator-managed directory. Register a project first with `ao project add` for project-scoped sessions.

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
| `--claim-pr string` | Claim an existing PR. For review-only work, add `--no-takeover --review` | - |
| `--kind string` | Session role: `worker`, `orchestrator`, or `subagent` (a helper that works in this session's folder; see below) | `worker` |
| `--isolation string` | With `--kind subagent`: `shared` (this session's folder) or `worktree` (its own checkout at this session's commit, without uncommitted changes) | `shared` |
| `--harness string` | Agent harness to use (see list below) | Project `worker.agent`; required if the project has none |
| `--issue string` | Issue id to associate with the session | - |
| `--model string` | Agent model override for this session only; overrides project/role config | - |
| `--effort string` | Reasoning effort override for this session only (for example `low`, `medium`, `high`); overrides project/role config | - |
| `--permission string` | Permission mode for this session only: `default`, `accept-edits`, `auto`, or `bypass-permissions`; a spawn from a session in the same project cannot exceed the project's role setting, and an orchestrator cannot exceed its own mode when the project sets none | The project's role setting; when the project sets none, a worker spawned from an orchestrator takes the orchestrator's mode |
| `--account string` | Claude Code, Codex or Antigravity (agy) account id to start on (from `ao account ls`); the account must be signed in | The agent's default account |
| `--name string` | Display name shown in the sidebar (max 100 characters) | Required |
| `--mode chat\|tui` | Initial session interface; Chat requires harness support (including Grok Build via native ACP) | Daemon default, otherwise Terminal UI |
| `--output artifact` | Ask the worker for a file in its artifact directory instead of a PR | Ordinary task |
| `--review` | Claim the PR to review it, not work on it: turn off automatic CI and review-comment fixing and native auto-review before the claim. Implies `--no-takeover` | Requires `--claim-pr` |
| `--no-takeover` | Refuse if another active session owns the claimed PR (requires `--claim-pr`) | - |
| `-p, --project string` | Project id to spawn the session in | Optional when `--standalone` is used; defaults to `AO_PROJECT_ID` or the current repo's registered project |
| `--standalone` | Spawn a projectless worker session in an Orchestrator-managed directory | Disabled when `--project` is set |
| `--prompt string` | Initial prompt for the agent | - |
| `--skip-agent-check` | Skip CLI readiness warnings; the daemon still validates launch readiness | - |
| `--tracker-provider string` | Issue tracker provider: `github` or `gitlab` | `github` |

`--agent` is an alias for `--harness`.

Available harnesses: `claude-code`, `codex`, `aider`, `opencode`, `opencode-v2`, `grok`, `droid`, `amp`, `agy`, `crush`, `cursor`, `qwen`, `gemini`, `copilot`, `goose`, `auggie`, `continue`, `devin`, `cline`, `kimi`, `muse`, `kiro`, `kilocode`, `vibe`, `pi`, `kimchi`, `prime-agent`, `autohand`, `omp`, `fx`, `unreal-agent`, `mimo-code`, `minimax-code`, `deepseek-harness`, `openhands`, `command-code`. Check `ao agent ls --refresh` for readiness on the installed build. `unreal-agent` is Chat-only; Gemini, MiMo Code, MiniMax Code, and OpenHands are Terminal UI-only.

`fx` is experimental and Terminal UI only: spawn it with `--agent fx --mode tui`.

`command-code` is Terminal UI only: spawn it with `--agent command-code --mode tui`.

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

## Subagents

```bash
ao spawn --kind subagent --agent codex --name "review-auth" \
  --prompt "Review the uncommitted changes in auth/ for security bugs. Reply with a list of findings."
```

Run it inside a session. The subagent can be any agent with Chat support. It works in this session's folder, sees uncommitted changes, and does not appear in the sidebar: the user follows it in this session's Subagents tab. Its final message arrives in this session on its own, so finish other work and end your turn instead of waiting. It is held to this session's permission mode, ends with this session, and can start subagents of its own up to 3 deep.

Only `--agent`, `--model`, `--effort`, `--permission`, `--name`, `--prompt` and `--isolation` apply. Follow up with `ao send --session <id> --message "<text>"`.
