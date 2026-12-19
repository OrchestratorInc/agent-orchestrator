# ao wake done

End a wake with exactly one outcome. Only an Orchestrator V2 orchestrator runs
it, from its own session, at the end of a turn Orchestrator woke it for. The
user's own messages are not wakes and need no outcome.

## Syntax

```text
ao wake done --outcome <silent|digest|tell|act> --reason "<short why>" [--message "<text>"] [--wake <wake key>]
```

`--reason` is required: a few words on why you chose this outcome. Each wake
message shows its wake key; `--wake` is only needed when more than one wake is
waiting, and defaults to the oldest one.

## Outcomes

| Outcome | `--message` | What happens |
| --- | --- | --- |
| `silent` | none | Nothing reaches the user. Use it when nothing changed for them: checkpoints, duplicates, a routine with no change. |
| `digest` | required | The text waits in the user's digest and reaches them in one "While you were away" message when they come back, write to you, a brief routine runs, 8 items pile up, or the oldest is 4 hours old. |
| `tell` | required, one short line | The user gets your message now, in your chat and as a notification. At most two sentences and 240 characters, or the command refuses it. |
| `act` | required, one line | You already handled it (started, steered or stopped a worker with the usual commands). The line is recorded and also goes to the digest as "On my own: ...". |

## When to choose which

- **tell** only when you need the user's decision or approval, the user asked
  to hear about this, or a must-act step failed and you can't fix it yourself.
  Lead with your recommendation when you ask something.
- **act** when you can handle it within the approval policy and it is easy to
  undo, such as starting the next dependent worker or nudging a stuck one.
- **digest** finished work, progress, and anything useful but not urgent.
- **silent** when nothing changed for the user.
- When unsure, choose digest over tell while the digest is on. While it is off,
  tell if the update matters to the user, and otherwise stay silent.

## What Orchestrator may change

These rules are enforced in code; the command output says when one applied.

- **Quiet window:** if the user wrote to you in the last minute, a tell waits
  until they pause, then goes out.
- **Paused:** while you are paused, a tell becomes a digest line.
- **Length:** a tell is one line, like a notification: what is ready or what
  you need, with a link. Don't retell what the worker did; the link has the
  details. A tell over two sentences or 240 characters is refused.

If a woken turn ends without `ao wake done`, Orchestrator tells the user only
the bare facts of anything that needed them (a worker waiting for input, a
stuck worker) and otherwise records the wake as ended without an outcome.

**Examples:**

```bash
ao wake done --outcome silent --reason "only checkpoints"
ao wake done --outcome digest --reason "progress" --message "A merged the schema change."
ao wake done --outcome act --reason "next step was clear" --message "Started C on the API now that the schema is merged."
ao wake done --outcome tell --reason "needs the user's decision" --message "B needs a database for the cache. I recommend Postgres; OK?"
ao wake done --outcome tell --reason "user asked to see it" --message "Green theme preview is ready: [preview](ao://sessions/grit/grit-3/artifacts/green-accent-preview.html). Build the color picker?"
```
