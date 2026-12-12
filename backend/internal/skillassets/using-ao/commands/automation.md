# ao automation

Manage durable recurring or called session automations through the daemon API.

## Syntax

```text
ao automation <subcommand> [args] [flags]
ao automations <subcommand> [args] [flags]
```

## Subcommands

---

### ao automation create

Create a recurring automation, or one that runs on each POST to its hook address.

**Syntax:**
```text
ao automation create --project <id> --name <name> --prompt <text> (--rrule <rule> | --cron <expr> | --when-called) [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `-p, --project string` | Project id that owns the automation | Required |
| `--name string` | Display name | Required |
| `--prompt string` | Session task prompt | Required |
| `--rrule string` | RFC 5545 recurrence rule | One of `--rrule`, `--cron`, `--when-called` |
| `--cron string` | Supported five-field cron expression | One of `--rrule`, `--cron`, `--when-called` |
| `--when-called` | Run on each POST to `/hooks/<key>` at this machine's Remote access address | One of `--rrule`, `--cron`, `--when-called` |
| `--timezone string` | IANA timezone; not with `--when-called` | Local zone when resolvable |
| `--hook-secret string` | HMAC-SHA256 secret that signs each call's body; `-` reads it from stdin | - |
| `--hook-signature-header string` | Header carrying the signature; required with `--hook-secret` | - |
| `--filter string` | `path=a,b`, `path!=a,b`, or `path` under `body`, `headers`, or `query` (repeatable) | - |
| `--dedupe-key string` | Template naming one delivery, such as `{{headers.X-GitHub-Delivery}}` | - |
| `--kind string` | Session kind | `worker` |
| `--harness string` | Agent harness; empty uses project default | - |
| `--model string` | Agent model for each run, such as `sonnet` or `gpt-5.6-sol` | Agent default |
| `--effort string` | Reasoning effort for each run, such as `low`, `medium`, or `high` | Agent/model default |
| `--continue-session` | Send each run's prompt to the last run's chat instead of starting a new session | Each run starts fresh |
| `--disabled` | Create disabled | - |
| `--json` | Print JSON | - |

**Example:**

```bash
ao automation create --project my-app --name "Morning triage" --prompt "Review overnight issues" --cron "0 9 * * *" --timezone America/Los_Angeles
ao automation create --project my-app --name "Weekly audit" --prompt "Audit dependencies" --cron "0 9 * * 1" --harness codex --model gpt-5.6-sol --effort high
ao automation create --project my-app --name "CI watch" --prompt "Check failing CI on open PRs" --cron "*/15 * * * 1-5" --timezone UTC
printf %s "$SECRET" | ao automation create --project my-app --name "Issue triage" --prompt "Triage {{body.issue.title}}" --when-called --hook-secret - --hook-signature-header X-Hub-Signature-256 --filter body.action=opened
```

`create` and `update` refuse an `--effort` the harness can never take, with the same `UNSUPPORTED_EFFORT` error as `ao spawn`. The model, and levels that depend on the model or on the project's default harness, are checked when a run starts.

`--cron` takes five fields: minute, hour, day of month, month, weekday. Minute and hour each accept a number, a comma list such as `0,30`, `*`, or a step `*/N` (minute N from 1 to 59, hour N from 1 to 23). A step follows the clock: `*/15` runs at minutes 0, 15, 30 and 45 of each hour, not every 15 minutes from creation, and `*/7` runs at 0, 7, …, 56. Day of month and month must be `*`. Weekday accepts numbers 0–7 (0 and 7 are Sunday), comma lists and ascending ranges such as `1-5`. Ranges in minute or hour, offset steps such as `5/15`, and steps in any other field are refused. Times follow the wall clock in `--timezone`: on a daylight-saving change, a repeated time runs once.

With `--continue-session`, a run sends its prompt as a new message to the previous run's session when that session still exists, has not ended, runs in Chat, and is on the automation's agent. A stopped agent is resumed first. Otherwise the run starts a new session, which later runs continue. A run in a kept session completes when its turn does, and the session stays open for the next run.

`{{body.*}}`, `{{headers.*}}`, and `{{query.*}}` in a called automation's prompt fill in values from the call, wrapped in tags with a note asking the agent to treat them as data. The note is not a security boundary; use a signing secret and filters to limit who can start a run. The hook answers 202 when it queues a run and 200 when a filter or the dedupe key drops the call. Each queued call launches once the previous one has launched; disabling the automation drops calls that have not started.

---

### ao automation list

List automations.

**Syntax:**
```text
ao automation list [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `-p, --project string` | Filter by project id | - |
| `--enabled bool` | Filter by enabled state when present | - |
| `--json` | Print JSON | - |

---

### ao automation get

Show one automation.

**Syntax:**
```text
ao automation get <id> [--json]
```

The text output includes an `Each run:` line (`Starts fresh` or `Continues the last run`), and `Model:` and `Effort:` lines when the automation sets them.

---

### ao automation update

Update automation metadata, schedule, hook settings, harness, model, effort, how each run starts, or enabled state.

**Syntax:**
```text
ao automation update <id> [flags]
```

**Flags:**

| Flag | Meaning |
|---|---|
| `--name string` | New display name |
| `--prompt string` | New task prompt |
| `--rrule string` | Replace schedule with an RRule |
| `--cron string` | Replace schedule with a cron expression |
| `--timezone string` | IANA timezone |
| `--kind string` | Session kind |
| `--harness string` | Agent harness; empty uses project default |
| `--model string` | New agent model; `--model ""` clears it back to the agent default |
| `--effort string` | New reasoning effort; `--effort ""` clears it back to the agent/model default |
| `--hook-secret string` | Replace a called automation's signing secret; `-` reads it from stdin |
| `--hook-signature-header string` | Replace the signature header |
| `--filter string` | Replace the filters (repeatable) |
| `--dedupe-key string` | Replace the dedupe key template |
| `--continue-session bool` | `--continue-session` sends each run's prompt to the last run's chat; `--continue-session=false` starts each run fresh |
| `--enabled bool` | Enable or disable future dispatch |
| `--json` | Print JSON |

At least one update flag is required. Omitted flags keep their current values. Changing `--harness` clears the stored model and effort. To set either one for the new harness, pass `--model` or `--effort` in the same command; a field you do not pass stays cleared. A schedule cannot become a called automation, or the reverse. `--rrule` and `--cron` are mutually exclusive.

---

### ao automation delete

Delete an automation and its run history. Linked sessions remain available.

**Syntax:**
```text
ao automation delete <id> [--yes]
ao automation rm <id> [--yes]
```

Without `--yes`, type the automation id when prompted to confirm.

---

### ao automation run

Start one run of a scheduled automation now, without waiting for its schedule. Prints the new run's id.

**Syntax:**
```text
ao automation run <id> [--json]
```

The run starts on the scheduler's next pass. It runs even while the automation is turned off, and it does not turn the automation on or change its schedule or next run. It is a manual start, so a paused launch configuration does not refuse it and its failure does not count toward that pause. It is refused with `AUTOMATION_RUN_IN_PROGRESS` (409) while the automation has a run waiting, starting or running; the error names that run. Automations that run when called cannot be run now, because their prompt is filled from each call.

---

### ao automation runs

List run history for one automation.

**Syntax:**
```text
ao automation runs <id> [--limit <n>] [--cursor <cursor>] [--json]
```

`--limit` must be 1–100. When a non-JSON listing prints `next cursor: ...`, pass that value to `--cursor` for the next page.
