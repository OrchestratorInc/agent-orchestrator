# Orchestrator file (orchestrator.yaml)

An orchestrator file describes a repository's AO Cloud setup as code: its
projects (repository, branch, agent defaults, Setup and Cleanup commands,
environment variable names), its automations (prompts that run on a
schedule), and its recipes (a task run once per item, in parallel). You keep
it in the repository, review changes to it like code, and apply it with the
`ao` CLI.

It follows familiar tools rather than inventing new rules:

| Like | What it means here |
| --- | --- |
| docker compose | One file per repository, found by walking up from the working directory to the repository root; `ao up` applies it. |
| Terraform | `ao plan` shows the changes before `ao up` makes them; `ao up` only touches what the file names; deleting needs `--prune`. |
| GitHub Actions | A recipe's `for_each` is a matrix and `max_parallel` its `max-parallel`; secrets are named, never written into the file. |
| Kubernetes Jobs | A run has parallelism, a status per item, and resumes the items that failed or never started. |

The commands are behind AO Cloud's `runs` feature where they reach the cloud:
`ao run` on AO Cloud needs the organization's offering to list `runs`; `ao init`,
`ao validate`, `ao plan`, `ao up` and `ao export` work against any AO Cloud
that offers projects and automations.

## Quick start

```bash
ao cloud login                 # once (docs/cli-cloud.md); or AO_API_KEY, a service key, in CI
ao init                        # writes orchestrator.yaml at the repository root
ao validate                    # checks it (exit 2 when invalid)
ao plan                        # shows what ao up would change
ao up                          # applies it; asks first (--yes in scripts)
ao run tidy-docs               # runs a recipe once per item
ao run status <run-id> --watch # follows the run
```

Already set things up in the app? `ao export --out orchestrator.yaml` writes the
organization's projects and automations as a file; `ao plan` on it then shows
no changes, only the resources it would adopt.

## The file

The file is `orchestrator.yaml` (also `orchestrator.yml` or
`orchestrator.json`). Every command looks for it in the working directory and
its parents, stopping at the repository root; `-f <path>` names another file.

Editors and agents can check it against the published JSON Schema,
[`schemas/orchestrator.v1.schema.json`](../schemas/orchestrator.v1.schema.json).
The first line `ao init` writes points YAML editors at it:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/schemas/orchestrator.v1.schema.json
```

A JSON file names it with a top-level `"$schema"` key instead.

```yaml
version: 1
org: acme                         # optional: organization id or slug
projects:
  api:                            # the name this file uses for the project
    repo: github.com/acme/api     # a cloud project from a GitHub repository, or standalone: true
    branch: main
    harness: claude-code          # defaults for sessions in this project
    model: sonnet
    effort: medium
    setup: ["npm ci"]             # Setup (postCreate) commands
    cleanup: []                   # Cleanup (preRemove) commands
    env: [NPM_TOKEN, DATABASE_URL]  # names only; values are set with ao cloud project env set
automations:
  nightly-deps:
    project: api
    schedule: "0 2 * * 1-5"       # cron, or an RRULE
    timezone: Europe/Stockholm
    kind: worker
    prompt: "Update dependencies and open one PR"
recipes:
  upgrade-lib:
    project: api
    task: "Upgrade lib in {{item}}, run the checks, open a PR"
    for_each: { glob: "services/*" }   # or a list: ["services/a", "services/b"]
    on: cloud                     # cloud | local
    max_parallel: 6
    budget: 8h                    # total session time across the run
    kind: worker
    harness: claude-code
    model: sonnet
    checks: ["npm test"]          # must pass before the PR is opened
    open_pr: true
```

### Top level

| Key | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Always `1`. |
| `org` | no | Organization id or slug. Default: `--org`, then the active organization (`ao cloud org use`), or a service key's organization. When both the file and `--org` name one, they must agree. |
| `projects` | no | Projects by the name this file uses. |
| `automations` | no | Automations by name. |
| `recipes` | no | Recipes by name. |

Names (the keys under `projects`, `automations` and `recipes`) use lowercase
letters, digits, `-` and `_`, and are at most 63 characters.

### projects

| Key | Meaning |
| --- | --- |
| `repo` | The GitHub repository, such as `github.com/acme/api` (`https://` and `.git` are accepted). AO's GitHub App must reach it. |
| `standalone` | `true` for a project with no repository. Set `repo` or `standalone`, not both. |
| `name` | The cloud project's display name. Default: the key. Standalone projects are matched by it. |
| `id` | Pins the entry to one cloud project, by its id. Only needed when several cloud projects share the repository (standalone: the name) and the name; `ao export` writes it then. |
| `branch` | The branch sessions start from. Default: the repository's default branch. |
| `harness` | `claude-code`, `codex`, `cursor` or `opencode`: the worker agent. |
| `model`, `effort` | The worker's model and reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`). |
| `setup` | Setup commands, run in order before the agent starts, at most 20. `[]` clears them. |
| `cleanup` | Cleanup commands, run before a session's workspace is deleted. |
| `env` | The names of the environment variables sessions need. Never values. |

Setup, Cleanup and environment variables are owner and admin settings in AO
Cloud; `ao up` sends a field only when it changes, so a member can apply a file
whose Setup already matches. Signed in as a member, or with a service key (which acts
as a member), `ao plan` marks a change to Setup or Cleanup as needing an
owner or admin, and `ao up` refuses before writing anything (exit 3).

### automations

| Key | Meaning |
| --- | --- |
| `project` | The project it runs in (a key under `projects`). Required. |
| `schedule` | Required. Cron in AO Cloud's subset, `minute hour * * weekdays` (for example `0 2 * * 1-5`, or `30 9 * * *` for every day), or an RFC 5545 rule such as `FREQ=HOURLY;INTERVAL=4;BYMINUTE=0` (hourly or slower, no `COUNT` or `UNTIL`). |
| `timezone` | IANA timezone. Default: `UTC`, so the file means the same on every machine. |
| `prompt` | Required. The prompt each run sends. No placeholders. |
| `kind` | `worker`. AO Cloud automations run workers today; `orchestrator` is refused. |
| `harness`, `model`, `effort` | Default: the project's. Automations run `claude-code`, `codex` or `cursor`. The project's model and effort apply only when the automation runs the project's harness: a new automation takes them; after that `ao up` keeps only the automation's own `model` and `effort` in step. |
| `enabled` | `false` turns it off. Unset, `ao up` leaves it as it is. |
| `max_runtime` | Longest a run may take, `5m` to `8h`. Default: `1h`. |
| `name` | The cloud automation's display name. Default: the key. Automations are matched by it. |

### recipes

| Key | Meaning |
| --- | --- |
| `project` | The project its sessions run in. Required. |
| `task` | Required. The prompt for each item. `{{item}}` is the item and `{{item.name}}` its last path segment. Nothing else is replaced: no shell, no environment expansion, so secrets never enter a prompt from the file. |
| `for_each` | Required. A list of items, or `{ glob: "pattern" }` matched in the repository's checkout (`*`, `?` and `[...]`; no `**`). Up to 500 items. |
| `on` | `cloud` (default) queues a run in AO Cloud; `local` runs the queue on this machine's AO. |
| `overflow` | Only with `on: local`: `cloud` sends the items that find every local slot taken to a cloud run. |
| `max_parallel` | Items running at once, 1 to 100. Default: 4. |
| `budget` | Total session time across the run, such as `90m`, `8h` or `1h30m`. Nothing new starts once it is used. |
| `kind` | `worker` (default) or `orchestrator`. |
| `harness`, `model`, `effort` | Default: the project's. A cloud run needs a harness with Chat: `claude-code`, `codex` or `cursor`. The project's model and effort apply only when the recipe runs the project's harness. |
| `checks` | Commands that must pass before a pull request is opened. |
| `open_pr` | Ask each item for a pull request. Default: `true`. With `false`, an item is done when its first turn finishes. |

A glob resolves against the checkout `ao run` runs in when its origin is the
recipe's repository. Anywhere else, pass the items with `--item` (repeat it).

## Commands

Every command takes `--json`, and those that read AO Cloud take `--org` and
`--cloud-url`. Exit codes follow the rest of `ao`: 0 done, 1 failed, 2 wrong
usage or an invalid file (also a confirmation refused for lack of a terminal),
3 a person must act (a project the cloud does not have yet, a conflict between
files).

### ao init

`ao init [--template basic] [--force] [-f path]` writes the basic starter file
at the repository root, with a project for the checkout's GitHub origin (a
standalone project outside a GitHub checkout), its default branch, a commented
automation and a small recipe. It never overwrites a file without `--force`.
What it writes passes `ao validate` and the JSON Schema as is.

### ao validate

`ao validate [-f path] [--offline]` checks the file's shape (the same rules as
the JSON Schema) and its meaning: references between projects, automations and
recipes, cron and RRULE schedules, timezones, budgets, placeholders, recipe
names (`ls`, `status`, `resume`, `cancel` and `help` are `ao run`
subcommands), reserved variable names. Signed in, it also checks that each
model is one the harness offers and the effort one the model takes, and that
`org` is an organization you belong to; `--offline` skips that. Every problem
carries the file, line and column:

```text
orchestrator.yaml:5:14: error: projects.api.harness: must be one of claude-code, codex, cursor, opencode, not "gpt"
orchestrator.yaml: 1 error, 0 warnings.
```

It exits 2 when the file has errors. Warnings (a task without `{{item}}`, a
`max_parallel` above the organization's session limit) exit 0.

### ao export

`ao export [--out file] [--force]` writes the organization's projects and
automations as an orchestrator file: repository, branch, agent defaults, Setup
and Cleanup commands, environment variable names (never values), schedules
(as cron when they fit), timezones and prompts. It writes no recipes. Standalone
agents (one-off sessions) are left out. A model the harness does not offer (or
an effort the model does not take) is left out with a comment, so the file
always validates. `--json` prints the file as `orchestrator.json`; an `--out`
ending in `.json` writes that form. Projects it could not tell apart by repository and
name get `id:`. What another orchestrator file manages (it carries that file's
`managedBy`) is left out, with a note at the top: change it in that file.

### ao plan

`ao plan [--prune]` compares the file with AO Cloud and prints, per resource:

- `+` create: the cloud has nothing that fits;
- `~` update: the fields that change, `from -> to`;
- `=` adopt: made by hand and matching the file; `ao up` marks it as this
  file's;
- `-` delete: with `--prune`, a resource this file managed and no longer names;
- `!` kept: without `--prune`, a resource this file managed and no longer names.

and the environment variables a project needs that the cloud project does not
have yet, with the command to set each. It writes nothing.

How resources match: a project with `id:` matches that cloud project only.
Otherwise first by this file's marker (see `managedBy`), then a project made by
hand from the same repository (a standalone one by name; with several, the one
with the same name), an automation made by hand in the same project with the
same name. Only the
fields the file sets are compared; a field the file leaves out is not managed.
A resource another file manages is never taken over: the plan stops with exit 3.

### ao up

`ao up [--yes] [--prune]` prints the plan and asks to confirm, then creates,
updates and adopts in order (projects, then automations, then deletions with
`--prune`, automations first). Without a terminal it needs `--yes`, and
standard input that is not a terminal (a pipe, a file, /dev/null) counts as
none; `ao run` and `ao run cancel` ask the same way. Running it
again changes nothing. It never writes environment variable values; it lists
the missing ones as `ao cloud project env set <project> NAME -`.

`managedBy`: every resource `ao up` creates, updates or adopts carries an id
derived from the file's repository and its path in it, such as
`github.com/acme/api/orchestrator.yaml` (a file outside a GitHub checkout gets
`local/<hash>/orchestrator.yaml`). `--prune` deletes only resources carrying
this file's id. AO Cloud records the marker only where the organization's
offering lists `runs`; elsewhere `ao up` matches resources by repository and
name, adopts nothing and refuses `--prune`.

### ao run

`ao run <recipe> [--yes] [--dry-run] [--item ...]` expands the items, asks AO
Cloud for an estimate, and shows the items, the parallelism, the budget and the
estimate:

```text
Recipe tidy-docs on AO Cloud:
  3 items: docs/a.md, docs/b.md, docs/c.md
  2 at a time, budget 1h, claude-code
  Estimate: about 36 min (12 min per item, from this organization's recent sessions)
Start the run? [y/N]
```

The estimate is the median metered minutes of the organization's comparable
finished sessions in the last 30 days, or a default when there are none; with
credits on it also shows credits. Then it asks to confirm (without a terminal
it needs `--yes` and otherwise exits 2), creates the run and prints its id.
A run's prompts together must fit in AO Cloud's 4 MiB request limit, so keep a
large recipe's task short.
`--dry-run` stops before creating anything.

AO Cloud keeps at most `max_parallel` items running and starts the next when
one finishes. An item succeeds when its session reports its work done (a pull
request, or its first turn with `open_pr: false`), and fails when its session
cannot start or its turn fails. An organization or plan limit makes an item
wait, not fail. Once the run's sessions have used the budget, nothing new
starts.

- `ao run ls [--project id] [--limit n]` lists runs, newest first.
- `ao run status <run-id> [--watch]` shows the run and each item (status,
  minutes, session, pull request or error). `--watch` follows it until it
  finishes and exits 0 when every item succeeded, 1 otherwise.
- `ao run resume <run-id> [--budget 2h]` queues the failed and not-started
  items again. A run that used its budget resumes only with a new budget.
- `ao run cancel <run-id> [--yes]` ends the run's running sessions (their
  transcripts and pull requests stay) and cancels the rest.
- `ao run usage [--from] [--to]` lists the metered minutes of each run created in
  the range (default: the last 30 days), for the usage report.

`on: local` runs the queue on this machine's AO instead: the CLI starts each
item as a session of the local project for the recipe's repository (add it with
`ao project add` first), at most `max_parallel` at a time, and keeps running
until every item finishes, printing each start and result. The `checks` are
added to each item's task. With `overflow: cloud`, the items beyond the local
slots go to one cloud run, started before the local items. A local run is not
saved anywhere: interrupting `ao run` stops starting items and leaves the
running sessions as they are.

## The app

Sessions a cloud run starts carry the run's id. When the organization's
offering lists `runs`, the project's session list in the sidebar shows each run
as one group: the recipe's name, its progress, the minutes used of its budget,
and Retry failed and Cancel; its sessions sit under it.

## Examples

A recipe over a list, run locally:

```yaml
recipes:
  bump-node:
    project: api
    task: "Bump Node to 24 in {{item}} and fix what breaks"
    for_each: [services/auth, services/billing, services/search]
    on: local
    max_parallel: 2
```

A recipe run in CI with a service key:

```bash
export AO_API_KEY=...            # from the CI secret store
ao validate
ao up --yes
ao run upgrade-lib --yes --json | jq -r .id
```

Two automations, one on weekdays and one every four hours:

```yaml
automations:
  nightly-deps:
    project: api
    schedule: "0 2 * * 1-5"
    timezone: Europe/Stockholm
    prompt: Update dependencies and open one pull request
  triage:
    project: api
    schedule: "FREQ=HOURLY;INTERVAL=4;BYMINUTE=0"
    prompt: Label new issues and close duplicates
    harness: codex
```

## The starter template

`ao init` in a checkout of `github.com/acme/api` writes:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/schemas/orchestrator.v1.schema.json
#
# Orchestrator file: this repository's AO Cloud projects, automations and
# recipes, as code.
#   ao validate        check this file (also runs in CI)
#   ao plan            show what ao up would change in AO Cloud
#   ao up              apply it (only touches what this file names)
#   ao run <recipe>    run a recipe once per item, in parallel
# Reference: https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/orchestrator-file.md
version: 1

projects:
  api:
    repo: github.com/acme/api
    branch: "main"
    harness: claude-code             # claude-code, codex, cursor or opencode
    # model: sonnet                  # see the models with ao validate
    # effort: medium                 # low, medium, high, xhigh or max
    setup: []                        # Setup commands, run before the agent starts, e.g. ["npm ci"]
    # cleanup: []                    # Cleanup commands, run before a session's workspace is deleted
    # env: [NPM_TOKEN]               # variable names only; set values with ao cloud project env set

# automations:
#   nightly-deps:
#     project: api
#     schedule: "0 2 * * 1-5"        # cron (minute hour * * weekdays) or an RRULE
#     timezone: UTC
#     prompt: Update dependencies and open one pull request

recipes:
  tidy-docs:
    project: api
    task: "Fix typos and broken links in {{item}}, then open a pull request"
    for_each: { glob: "docs/*.md" }   # or a list: ["docs/a.md", "docs/b.md"]
    on: cloud                        # cloud, or local to run on this machine
    max_parallel: 2
    budget: 1h                       # total session time for the whole run
    # checks: ["npm test"]           # must pass before the pull request is opened
```

## Telemetry

Each command sends one `ao.cli.oac_command` event with counts and codes only:
the command, its outcome and error code, how many projects, automations,
recipes and items, `on`, and how long it took. Never the file's contents,
names, prompts, repositories or paths. See [telemetry.md](telemetry.md).

## Limits

- Automations run workers only (AO Cloud has no orchestrator automations yet).
- A glob needs the repository checked out where `ao run` runs; AO Cloud has no
  repository listing to match it against, so elsewhere pass `--item`.
- A local run lives as long as `ao run`; it is not saved and `ao run status`
  does not show it.
- `max_parallel` is checked against the organization's session limit only when
  the limit can be read.
