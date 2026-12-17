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

---

### ao orchestrator set-config

Update an orchestrator's config. Same flags as `ao project set-config`,
including `--orchestrator-rules`, `--agent-rules`, `--done-reports`,
`--silent-workers`, `--paused` and `--digest on|off` (off by default: on
shows the user a "While you were away" summary in the chat; off keeps
nothing for it).

```
ao orchestrator set-config <id> [flags]
```

---

### ao orchestrator pause / unpause

Shorthand for `ao orchestrator set-config <id> --paused true|false`. While
paused, nothing wakes the orchestrator except the user's messages; held
reports, follow-ups and routines come in one message on unpause.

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

# Hold every wake until unpaused
ao orchestrator pause my-orch
```
