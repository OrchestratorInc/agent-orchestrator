# ao orchestrator

Manage orchestrators. `ls` lists orchestrator sessions. The other subcommands
are the Orchestrator V2 names for project commands and call the same daemon
routes: an orchestrator's ID is its project ID, so `ao project ...` and
`--project <id>` keep working. In V2, pass your ID as `--orchestrator <id>` to
`ao spawn` and `ao session` commands; it is an alias of `--project`.

## Syntax

```
ao orchestrator <subcommand> [flags]
```

## Subcommands

---

### ao orchestrator ls

List orchestrator sessions. Aliases: `ls`, `list`.

**Syntax:**
```
ao orchestrator ls [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output as JSON | - |

---

### ao orchestrator get

Fetch one orchestrator's config. Same as `ao project get`.

```
ao orchestrator get <id> [--json]
```

`default agents` shows the agent, model and effort the next worker,
orchestrator and review run on, and where each value comes from: `set here`
for the role itself, `project default`, `app settings`, `from worker` for a
reviewer that follows the worker, or `agent default`. A `problem` says why a
choice cannot run as saved. With `--json` it is `defaultAgents`.
A project that names no worker agent has no reviewer to show either: each
review follows its worker's agent. A repository's own agent settings, such as a
`model` in `.claude/settings.json`, are not read, and can replace an
`agent default`.

---

### ao orchestrator set-config

Update an orchestrator's config. Same flags as `ao project set-config`,
including `--orchestrator-rules`, `--agent-rules`, `--done-reports`,
`--silent-workers`, `--paused` and `--digest on|off` (off by default: on
shows the user your background updates as chat messages; off keeps nothing
for them).

```
ao orchestrator set-config <id> [flags]
```

When the user asks you to change what workers or reviews run on, set your own
project's defaults. They apply to sessions and reviews started afterwards; for
a worker that is already running, use `ao session switch`.

| Flag | Meaning |
|---|---|
| `--worker-model`, `--worker-effort` | What new workers start on |
| `--reviewer-agent`, `--reviewer-model`, `--reviewer-effort` | What reviews run on. Another agent starts on its own default model and effort |

An empty value returns to the inherited one. A model or effort the agent is
known not to take is refused. Workers cannot change these, and permission modes
stay the user's. To change a single review, use `ao review trigger --agent
<agent> --model <model> --effort <level>` instead.

---

### ao orchestrator set-objective-rules

Replace the rules an orchestrator follows for its objective, and attach or
remove its PR watch tool. Attach PR watch when the user asks you to follow a
pull request; PRs your workers open are followed without it. Enabling the tool
creates no watches: use `ao follow-up watch --requested-by user --pr` for each
PR the user names. Turning it off cancels the PR watches you set for yourself;
those the user asked for stay until you cancel them.

The objective's daily check tells the user each day whether the objective is
met, yes or not yet, and what is left. `--morning-brief on` adds one at 9 am when
there is none; off removes only the brief, and an objective the user wrote then
goes back to the daily progress check. The user's own routines stay. If the user
wants the daily check at another time, paused or gone, do that with
`ao orchestrator routine`.

Pass the whole text of the rules; an empty string clears them, and the
orchestrator then writes its own. When the user changes the objective, the rules,
routines and watches stay in force, and the rules count as written for the
earlier objective until you save them again. Save them even when the text stays
the same.
These are separate from `--orchestrator-rules`, which are the user's and win
where they differ. The objective itself is changed only by the user, in the
orchestrator's settings.

```
ao orchestrator set-objective-rules <id> [--rules "<text>"] [--pr-watch on|off] [--morning-brief on|off] [--json]
```

---

### ao orchestrator suggest-objective

Ask the user, in a card in your chat, whether to make this your objective. Only
for an orchestrator whose project moved to V2 without an objective, when its
starting note says so, and once. It returns at once. On a yes, Orchestrator saves
the objective with a daily check, and PR watch if you offered it. If the user
writes their own in the card, it saves that one, with a daily check and no PR
watch. A no or a skip saves nothing.

```
ao orchestrator suggest-objective --objective "<text>" [--pr-watch] [--json]
```

---

### ao orchestrator pause / unpause

Shorthand for `ao orchestrator set-config <id> --paused true|false`. While
paused, nothing wakes the orchestrator except the user's messages, which still
bring waiting reports along. Pausing takes effect at once, without a restart, so
the `orchestrator.yaml` in the orchestrator's prompt can be older.

Nothing held is lost:

- Blocked and done reports, routine results, due follow-ups and due routines wait for the
  unpause. They come in one message that starts `While paused:` with a summary
  of each, followed by the details.
- What you write on a background wake becomes a line in the user's digest when the
  digest is on. When it is off, it waits and is sent after the unpause, `[digest]`
  text included. Answers to the user's own messages, and what your own subagents
  found, are never held: give them right away.

```
ao orchestrator pause <id> [--json]
ao orchestrator unpause <id> [--json]
```

---

### ao orchestrator routine

Same as `ao routine`; see commands/routine.md.

```
ao orchestrator routine add <id> --name <name> --schedule "<cron>" <instruction>
ao orchestrator routine list [id]
ao orchestrator routine remove <routine-id> [--orchestrator <id>]
ao orchestrator routine pause|resume <routine-id> [--orchestrator <id>]
```

## When reports reach you

These `set-config` settings decide which worker reports wake an Orchestrator V2
orchestrator. The others come with its next wake or the user's next message.

| Setting | Value | What happens |
|---|---|---|
| `--done-reports` | `wake` (default) | A done report wakes you |
| | `log` | It waits for your next wake, unless a follow-up is waiting for it or no other worker is still running |
| `--silent-workers` | `log` (default) | A worker that stopped mid-task without reporting adds one note to your next wake |
| | `wake` | That note wakes you |
| | `off` | No note is written |

A routine worker's result wakes you whatever these are set to, unless you are
paused. The finer timing:

- **Gathering:** while you are idle, a report that wakes you waits up to 20
  seconds, so reports arriving together come in one wake.
- **Repeats:** when a worker sends the same blocked report again within 15
  minutes of one you received, the repeat does not wake you at once. It comes
  with your next wake, or wakes you when the 15 minutes are over. A blocked
  report with different text wakes you as usual.
- **Overdue waits:** when a waiting report named how long (`--for`) and the
  worker is still quiet after that, you get one note. It follows
  `--silent-workers`: it wakes you on `wake` and is not written on `off`.
- **Old done reports:** a done report that has waited 60 minutes for a wake also goes to
  the user's digest when the digest is on. You still get it with your next wake.

The digest is off by default and the user turns it on in the orchestrator's
settings. While it is off, a wake's `[digest]` text shows now, so use `[silent]`
if the user does not need it. Text with a question mark always goes to the
chat, so it waits while the user is writing and follows the pause rules above.

## Examples

```bash
# List all orchestrator sessions
ao orchestrator ls
```

```bash
# List orchestrator sessions as JSON
ao orchestrator ls --json
```

```bash
# Replace your rules and wake on every done report
ao orchestrator set-config my-orch --orchestrator-rules "<text>" --done-reports wake

# Have new workers and reviews run on other models
ao orchestrator set-config my-orch --worker-model claude-sonnet-5-6 --worker-effort medium --reviewer-agent codex

# Hold every wake until unpaused
ao orchestrator pause my-orch
```
