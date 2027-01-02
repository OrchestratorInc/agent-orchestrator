# ao project

Manage projects: register repos, inspect, configure per-project settings, and remove.

To set Orchestrator up or add the user's first project, read [setup.md](setup.md)
first. To bring in a repository's Conductor settings, read
[conductor.md](conductor.md) first.

In Orchestrator V2, sessions cannot add, clone, remove or move projects, or add,
change or remove their repos: the daemon refuses with `PROJECT_ADMIN_USER_ONLY`.
Ask the user to do it in the app. `set-config` still saves rules, routines and
other settings, but a change to a permission mode, `--env` or a hook command is
refused with `ORCHESTRATOR_ACCESS_USER_ONLY`. App-wide permission defaults, the
orchestrator mode, computer and browser access, and agent tokens are the user's
too (`SETTINGS_USER_ONLY`).

## Syntax

```
ao project <subcommand> [args] [flags]
```

## Subcommands

---

### ao project add

Register a local git repo as a project so sessions can be spawned in it. The path must be an existing git repository on disk. With `--as-workspace`, the path may be a parent folder containing direct child git repositories; Orchestrator initializes/adopts the parent as the root repo and gitignores children.

A repository with no remote needs `--default-branch`: Orchestrator does not take a default from the checked-out branch. Without it the command still registers the project and prints a warning, and sessions fail to start until `ao project set-config <id> --default-branch <branch>` sets one.

**Syntax:**
```
ao project add [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--as-workspace` | Register a parent folder as a workspace project (root-as-repo plus direct child repos) | - |
| `--default-branch string` | Base branch for new worktrees; needed when the repository has no remote. With `--as-workspace` it applies to the workspace's root repository; child repositories resolve their own | Resolved from the remote |
| `--id string` | Project id | Derived by the daemon from the path |
| `--name string` | Display name | - |
| `--orchestrator-agent string` | Default orchestrator session agent | - |
| `--path string` | Path to the local git repo, relative to the current directory; with `--host`, a path on that machine | Required |
| `--worker-agent string` | Default worker session agent | - |

**Examples:**

```bash
# Register a repo as a project
ao project add --path /path/to/agent-orchestrator --name "agent-orchestrator"
```

```bash
# Register a local-only repo that has no remote
ao project add --path /path/to/prototype --default-branch main
```

```bash
# Register a workspace (parent folder containing multiple repos)
ao project add --path /path/to/side-quests --as-workspace --name "side-quests"
```

---

### ao project repo

List, add and remove a project's repos. A repo can come from anywhere on disk. It must be a git repo with at least one commit and an `origin` remote. Adding a repo to a project whose folder is your own repo moves the project onto a root Orchestrator owns (`~/.ao/data/projects/<id>/`), with your repo as one of its folders; new sessions then start in that root and each repo is a folder inside it. `REPOS.md` in the root lists the repos.

**Syntax:**
```
ao project repo ls <project-id> [--json]
ao project repo add <project-id> --path <path> [--name <folder>]
ao project repo rm <project-id> <repo-name>
```

**Flags (add):**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--path string` | Path to the git repo; with `--host`, a path on that machine | Required |
| `--name string` | Folder name for the repo in each session | The repo folder's own name |

`rm` only removes repos added this way. Repos found in a workspace folder follow that folder. Live sessions keep their checkout of a removed repo until they end.

**Examples:**

```bash
# Add a second repo to a project
ao project repo add agent-orchestrator --path ~/code/landing

# See where each repo lives
ao project repo ls agent-orchestrator
```

---

### ao project ls

List registered projects. Aliases: `ls`, `list`.

**Syntax:**
```
ao project ls [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output projects as JSON | - |

**Examples:**

```bash
# List all registered projects
ao project ls
```

---

### ao project get

Fetch one registered project.

**Syntax:**
```
ao project get <id> [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output project as JSON | - |

**Examples:**

```bash
# Get details for the agent-orchestrator project
ao project get agent-orchestrator
```

---

### ao project move

Move every live session of a project to another machine on your Orchestrator
account, the orchestrator first, and hand its issue intake over. `--to` takes
a name or ID from `ao hosts` (needs `ao login`). This machine runs the move,
so it finishes even if the command stops. It stops at the first session that
does not move, and issue intake runs here again. A `warning:` line names what a
session could not take along, such as a message to send again.

Run from one of the project's own sessions, that session moves when its turn
ends and the command returns at once: end your turn after it.

**Syntax:**
```
ao project move <project> --to <machine> [flags]
```

**Flags:**

| Flag | Description | Default |
|---|---|---|
| `--to string` | Machine to move to, by name or ID from `ao hosts` | - |
| `--to-project string` | Project on that machine, when several have this repository | - |
| `--no-wait` | Return once the move starts | - |
| `--status` | Show where the last move of this project stands | - |
| `--json` | Output as JSON | - |

---

### ao project rm

Remove a registered project. Aliases: `rm`, `remove`, `delete`.

**Syntax:**
```
ao project rm <id> [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output removal result as JSON | - |
| `-y, --yes` | Skip confirmation prompt | - |

**Examples:**

```bash
# Remove a project (with confirmation)
ao project rm agent-orchestrator
```

```bash
# Remove without prompt
ao project rm agent-orchestrator -y
```

---

### ao project set-config

Update a project's saved configuration. Orchestrator reads these settings when it spawns a session. Flags change only the fields they name and keep the rest of the saved config; a repeatable flag replaces that whole list or map. `--config-json` replaces the full object, and `--clear` removes all configuration.

**Warning:** `--config-json` replaces the whole config. The CLI silently ignores unknown keys in it, so a typo can leave the replacement empty. See the [full-config warning](https://docs.orchestrator.inc/configuration/projects/#update-from-the-cli) before updating project settings from the CLI.

**Syntax:**
```
ao project set-config <id> [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--agent-rules string` | Project-specific standing instructions appended to worker session prompts. Replaces the full text; an empty string clears it | - |
| `--agent-rules-file string` | Repo-relative file containing project-specific worker standing instructions | - |
| `--canonical-repo-url string` | Explicit upstream HTTPS repository URL used for PR claims (same provider, host, and port as `origin`) | - |
| `--clear` | Clear all config | - |
| `--config-json string` | Full config as a JSON object (overrides field flags) | - |
| `--default-branch string` | Base branch new session worktrees are created from | - |
| `--env stringArray` | Env var `KEY=VALUE` forwarded into sessions (repeatable) | - |
| `--json` | Output the updated project as JSON | - |
| `--model string` | Agent model override (e.g. `claude-opus-4-5`) | - |
| `--orchestrator-agent string` | Harness override for orchestrator sessions. Another agent drops the role's model and effort; an effort set for the whole project still applies | - |
| `--orchestrator-rules string` | Project-specific standing instructions appended to orchestrator session prompts. Replaces the full text; an empty string clears it | - |
| `--permission string` | Permission mode: `default`, `accept-edits`, `auto`, `bypass-permissions` | - |
| `--post-create stringArray` | Command to run after workspace creation (repeatable) | - |
| `--pre-remove stringArray` | Command to run before workspace removal (repeatable) | - |
| `--session-prefix string` | Displayed session-id prefix | - |
| `--symlink stringArray` | Repo-relative path to symlink into workspaces (repeatable) | - |
| `--tracker-assignee string` | Issue assignee required for tracker intake eligibility | - |
| `--tracker-label string` | Issue label also required for tracker intake eligibility; empty means any label | - |
| `--tracker-intake` | Opt this project into GitHub or GitLab issue intake; inert unless the daemon also has `AO_TRACKER_INTAKE=on` | Disabled |
| `--tracker-repo string` | Provider-native issue repository (`owner/repo` or `group/subgroup/repo`); defaults to the Git origin | - |
| `--reviewer stringArray` | Reviewer harness for worker PRs; only the first one given runs. Replaces the whole reviewer, with its model and effort | - |
| `--reviewer-agent string` | Agent that reviews worker PRs. Another agent starts on its own default model and effort; an empty string follows a `claude-code`, `codex`, `opencode`, `muse` or `kimchi` worker and uses `claude-code` for any other | Worker agent |
| `--reviewer-model string` | Model reviews run on; an empty string is the agent's default. Clears the reviewer's saved mode | - |
| `--reviewer-effort string` | Reasoning effort reviews run at; an empty string is the model's default | - |
| `--paused true\|false` | Orchestrator V2: hold every wake of the project's orchestrator except the user's messages; `false` sends one message with everything held. Takes effect at once, without a restart | `false` |
| `--worker-agent string` | Harness override for worker sessions. Another agent drops the role's model and effort; an effort set for the whole project still applies | - |
| `--worker-model string` | Model new worker sessions start on; an empty string returns to the inherited one. Clears the worker's saved mode | - |
| `--worker-effort string` | Reasoning effort new worker sessions start at; an empty string returns to the inherited one | - |

Use `--config-json` for fields without a dedicated flag, including
`trackerIntake.provider`, `autoReview`, `containerReap.disabled`,
`agentConfig.mode`, `worker.agentConfig.mode`,
`orchestrator.agentConfig.mode`, `reviewQuestionOff`, and the orchestrator's own
model and effort. `reviewQuestionOff: true` stops Orchestrator V2 from asking
whether to review a ready pull request; a review the user asks for still runs.
The full-config replacement warning above still applies.

With no reviewer saved, `--reviewer-model` and `--reviewer-effort` save the one
that would run now, so it no longer follows the worker's agent or model. A
project that names no worker agent either needs `--reviewer-agent` with them.

A model or effort the agent is known not to take is refused
(`INVALID_PROJECT_CONFIG`) and nothing is saved. Inside a session, only the
project's own orchestrator changes the default agents, models and efforts;
anyone else gets `DEFAULT_AGENTS_ORCHESTRATOR_ONLY` and asks the user.

**Examples:**

```bash
# Set default branch and model for a project
ao project set-config agent-orchestrator --default-branch main --model claude-opus-4-5
```

```bash
# Replace the complete config; include every setting you want to keep
ao project set-config agent-orchestrator --config-json \
  '{"defaultBranch":"main","agentConfig":{"model":"claude-opus-4-5"}}'
```

```bash
# Set an env var and a post-create command
ao project set-config agent-orchestrator --env "NODE_ENV=development" --post-create "npm install"
```

```bash
# Set cleanup commands that run before a worktree is removed
ao project set-config agent-orchestrator --pre-remove "docker compose down -v" --pre-remove "rm -rf .cache"
```

```bash
# Set worker and orchestrator standing rules
ao project set-config agent-orchestrator --agent-rules "Run focused tests before reporting done." --orchestrator-rules "Delegate implementation work to worker sessions."
```

```bash
# Load worker rules from a repo-relative file
ao project set-config agent-orchestrator --agent-rules-file docs/ao-worker-rules.md
```

```bash
# Enable assignee-scoped issue intake (requires AO_TRACKER_INTAKE=on)
ao project set-config agent-orchestrator --tracker-intake \
  --tracker-repo owner/repo --tracker-assignee alice

# Take only assigned open issues that carry one label
ao project set-config agent-orchestrator --tracker-intake \
  --tracker-assignee '*' --tracker-label self-merge-candidate
```
