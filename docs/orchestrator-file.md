# The orchestrator file (`orchestrator.yaml`, `apiVersion: ao/v1`)

An orchestrator file describes AO Cloud projects, computer images, cloud
computers, orchestrators and automations as code. AO Cloud is the state: there
is no state file. You review a plan, then apply exactly that plan.

```
ao validate              check the file (offline with --offline)
ao plan                  show what AO Cloud would change; saves the plan
ao apply pln_...         apply exactly that plan
ao export --all          write what AO Cloud has today as a file
ao adopt computer NAME   bring one existing resource under the file
ao schema                print the JSON Schema
```

The file is found by walking up from the working directory to the repository
root (`orchestrator.yaml`, then `orchestrator.yml`, then `orchestrator.json`);
`-f PATH` overrides. The JSON Schema is served at
`https://api.aoagents.dev/api/cloud/v1/oac/schema`, so editors check the file
when its first line names it.

Offered when an organization's `offering.features` lists
`orchestrator-as-code` (and `computers` for images and computers).

## Example

```yaml
# yaml-language-server: $schema=https://api.aoagents.dev/api/cloud/v1/oac/schema
apiVersion: ao/v1
kind: Setup
metadata:
  name: platform                 # managed set "oac:platform"
  org: acme

projects:
  api:
    repo: github.com/acme/api
    branch: main
    harness: claude-code
    model: sonnet
    setup: ["pnpm install"]
    env: [DATABASE_URL, STRIPE_TEST_KEY]      # names only, never values

images:
  api-dev:
    from: ao/base
    desktop: true
    setup:
      - pnpm install --global pnpm@9
      - run: >-
          curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
          && apt-get install -y /tmp/chrome.deb
        timeout: 20m

computers:
  pritom-box:
    image: api-dev
    owner: pritom@acme.dev
    project: api
    sleep: { after: 15m, deep_after: 24h }
  qa-box:
    image: api-dev
    shared: [pritom@acme.dev, mohak@acme.dev]
    desktop: true
    max_sessions: 3
    project: api
    sleep: { after: 30m, deep_after: 72h }

orchestrators:
  triage:
    project: api                 # the shared orchestrator of project api
    color: blue
    objective: "Triage new issues; propose setup changes to orchestrator.yaml by PR with ao plan attached"

automations:
  nightly-deps:
    project: api
    schedule: "0 2 * * 1-5"
    timezone: Europe/Stockholm
    prompt: "Update dependencies and open one PR"

x-team-notes: "kept verbatim by ao adopt and ao export --merge"
```

## Shape

- Top level: `apiVersion: ao/v1` and `kind: Setup` (both required),
  `metadata` (required), then `projects`, `images`, `computers`,
  `orchestrators`, `automations`. Each section maps a resource name to its
  settings.
- Names: lowercase letters, digits and `-`, starting with a letter, at most 63
  characters. A resource is addressed as `<type>.<name>`, such as
  `computer.qa-box`.
- Keys starting with `x-` are allowed on every object. AO ignores them, and
  `ao adopt` and `ao export --merge` keep them as they are. Any other unknown
  key is an error (`UNKNOWN_FIELD`). In a project's `services` and `commands`
  every key is a name, so `x-build: go build` is a command named `x-build`.
- Durations are whole minutes, hours or days: `15m`, `8h`, `7d`.
- People are named by the email of an active member of the organization.
- Secrets are names only. Values are set in AO and never appear in a file, a
  plan, an export or a log.
- A field the file leaves out is not managed: plans do not compare it and
  applies do not change it. A new resource gets the default.

### `metadata`

| Field | Rule |
|---|---|
| `name` | required; the managed set is `oac:<name>`, one per name per organization |
| `org` | organization id or slug; a plan for another organization is refused (`ORG_MISMATCH`) |

### `projects.<name>`

| Field | Default | Rule |
|---|---|---|
| `repo` | required | `github.com/<owner>/<repo>`, granted to the organization; changing it replaces the project (needs `--allow-destroy`) |
| `display_name` | the name | 1 to 80 characters |
| `branch` | the repository's default | |
| `harness`, `model`, `effort`, `mode` | unset | worker agent defaults |
| `orchestrator` | unset | `{ harness, model, effort, mode }` for the orchestrator |
| `setup`, `cleanup` | unset | up to 20 commands, or `{ command, repository?, timeout? }` (timeout 1m to 120m) |
| `repos` | unset | extra repositories, `github.com/<owner>/<repo>` |
| `env` | unset | environment variable names; `AO_*` and agent login names are reserved |
| `refresh` | unset | up to 20 steps, same forms as `setup`, run instead of `setup` by a session that boots from the project's setup snapshot |
| `services` | unset | up to 10 `name: command` pairs started in the background once a session's workspace is ready |
| `commands` | unset | up to 20 `name: command` pairs (build, test, lint) the project's agents are told to use |
| `snapshot` | `{ enabled: true }` | `{ enabled?, refresh_every? }`: whether sessions boot from a snapshot taken after `setup` ran, and how often it is rebuilt from the default branch (15m to 24h) |
| `adopt` | false | take over an existing project with this repository |
| `id` | unset | pins the entry to one existing project when several share a repository |

Names in `services` and `commands` are lowercase letters, digits and `-`,
starting with a letter, at most 40 characters. Setup snapshots apply to
Freestyle and boat sessions where AO Cloud offers them (`setup-snapshots`);
elsewhere `setup` runs in every session as before.

```yaml
apiVersion: ao/v1
kind: Setup
metadata:
  name: web
projects:
  web:
    repo: github.com/acme/web
    setup:
      - npm ci
      - { command: npm run build, timeout: 20m }
    refresh: [npm install]
    services:
      web: npm run dev
    commands:
      test: npm test
      lint: npm run lint
    snapshot:
      refresh_every: 1h
```

### `images.<name>`

| Field | Default | Rule |
|---|---|---|
| `from` | `ao/base` | `ao/base` or `image:<name>` of another image in the file; other images are not supported yet (`FROM_UNSUPPORTED`) |
| `setup` | `[]` | up to 50 commands, or `{ run, timeout?, user? }` (timeout default 10m, at most 60m; user `root` or `ao`); steps get no project environment or secrets |
| `desktop` | false | adds a desktop (Xvfb and a window manager) |

A changed image is a new version (`api-dev@4`). Builds happen for the sizes
computers need, and a computer moves to the new version at its next wake from
deep sleep or `ao hosts rebuild`, keeping `/workspace`.

### `computers.<name>`

| Field | Default | Rule |
|---|---|---|
| `image` | required | an image in the file or in AO Cloud |
| `owner` | | a personal computer; set `owner` or `shared`, not both |
| `shared` | | a list of member emails, or `org` |
| `size` | `default` | `small`, `default`, `large` or `xlarge`; AO Cloud offers `default` today (`SIZE_UNAVAILABLE`) |
| `desktop` | the image's | needs an image with `desktop: true` |
| `max_sessions` | 1 | 1 to 16 sessions running at once |
| `sleep.after` | `15m` | idle time before asleep, 5m to 7d |
| `sleep.deep_after` | `24h` | time asleep before deep sleep, 1h to 30d, or `never` |
| `project` | unset | default project for `ao spawn --computer NAME` |
| `compute` | `freestyle` | `freestyle`; `boat` and `byo:<label>` are refused until offered (`COMPUTE_UNAVAILABLE`) |

Computers are protected: replacing or deleting one needs `--allow-destroy`.

### `orchestrators.<name>`

| Field | Default | Rule |
|---|---|---|
| `owner` | | a private orchestrator; only its owner plans and applies it |
| `project` | | the shared orchestrator of a project; set `owner` or `project`, not both |
| `display_name` | the name | 1 to 64 characters |
| `color` | `blue` | a look such as `blue` or `blue.fox` |
| `objective` | unset | up to 16 KiB; plans show it only to people who may read it |
| `repos` | unset | private orchestrators only: project names or `github.com/<owner>/<repo>` |

### `automations.<name>`

| Field | Default | Rule |
|---|---|---|
| `project` | required | a project (not a private orchestrator) |
| `schedule` | required | 5-field cron such as `"0 2 * * 1-5"` (minute and hour numbers, day of month and month `*`), or `{ rrule: "FREQ=..." }`; at most hourly |
| `timezone` | `UTC` | an IANA timezone |
| `prompt` | required | up to 32 KiB |
| `harness`, `model`, `effort` | the project's | |
| `mode` | AO Cloud's default | `standard` or `trusted` |
| `enabled` | true | |
| `max_runtime` | unset | 5m to 8h |
| `delete_session_on_complete` | false | |

## Plans and applies

- `ao plan` sends the file to AO Cloud, which compares it with what exists and
  saves a plan (`pln_...`, valid 7 days). Exit 0 means no changes, 6 means
  there are changes to apply, 2 an invalid file, 3 something a person must
  decide (a resource exists but is not managed, is managed by another file, or
  is protected).
- `ao apply pln_...` applies exactly that plan, once. If AO Cloud changed since
  the plan was made, the apply is refused (`PLAN_STALE`, exit 3): plan again.
  Only organization owners and admins apply (an API key acts as its creator
  and needs the `manage` level). Agents plan; people and CI apply.
- Resources the file stops naming are released (kept, no longer managed) unless
  `--prune` is given; deleting a protected resource also needs
  `--allow-destroy`.
- Changes made elsewhere (the app, `ao hosts set`) show as drift with who made
  them and when; applying puts back what the file says.
