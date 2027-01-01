# ao send

Send a message to a running agent session without killing and respawning it.

Plain `ao send` delivers a separate message. If a Chat session is busy with a
running turn, the message is queued and delivered as its own turn after the
current turn ends; it does not reach the running turn. To correct or redirect
an agent mid-turn, use `--steer`.

A message the user sends to an orchestrator in Orchestrator V2 is the exception:
it always reaches the running turn, or runs next.

A Chat session whose agent is not running (it exited, or was idle when the app
quit) is woken: the message is queued, `ao send` says it is waking the agent,
and the agent reads the message once it is up. AO wakes the
same agent this way at most once every 5 minutes; within that window, or for an
archived session, the send fails as before.

Use `ao send <id> "Check these" --attach screen.png --attach notes.txt`.
To forward a file from this chat, give its `.ao/attachments/…` path.
The text is optional with `--attach`. Send up to eight files. Retry the same
files and text with the same `--client-message-id`. If a terminal still reports
an unconfirmed send, check that session before sending anything else.

## Syntax

```
ao send --session <id> --message "<text>" [flags]
ao send <id> "<text>" [flags]
```

The two forms are the same. Give the session and the message either as
arguments or with their flags, not both. With `--session`, a single argument is
the message: `ao send --session <id> "<text>"`. Flags may come before or after
the two arguments.

Always quote the message as one argument. In an unquoted message, a word such
as `--wait` or `--steer` is read as a flag and dropped from the text. More than
two positional arguments exits 2 and sends nothing, but an unquoted message
that leaves two, such as `ao send <id> hello --steer`, is sent with that flag
applied. Quoting keeps flag-like words inside the text, as in
`ao send <id> "document the --steer flag"`. A message that starts with a dash
is still read as a flag, so put `--` before it:
`ao send <id> -- "--steer is broken"`.

## What it prints

A plain send prints one line with what the daemon knew when it answered:

| Line | What the daemon knows |
|---|---|
| `Orchestrator delivered the message to mer-3, and the agent was seen taking it up.` | A terminal agent that reports prompt submission (Claude Code and the agents that use its hooks) recorded the submission of this exact message, by its delivery id. Only a send from another Orchestrator session carries that id, so a send from your own terminal reports at most accepted. The session going active is never enough, since another turn can explain it. |
| `Orchestrator started a new turn in mer-3 with the message; the agent has not been seen taking it up yet.` | A Chat session started a turn with it. The provider can still refuse the turn; the turn then fails in the Chat. |
| `Orchestrator queued the message for mer-3 and is waking its agent; delivery to the agent is not confirmed.` | The Chat session's agent was not running. The message waits until the agent is up. |
| `Orchestrator queued the message for mer-3; delivery to the agent is not confirmed.` | It is held behind a running Chat turn, a sleeping session, or an interface switch. Delivery is tried later and can still fail or be cancelled. |
| `Orchestrator accepted the message for mer-3; delivery to the agent is not confirmed.` | It was written to the agent, or recorded, with no signal that the agent took it up. An older daemon always gives this line. |

None of these lines means the agent acted on the message. With `--json`, the
same fact is `deliveryState`: `seen_active`, `dispatched`, `queued` or
`accepted`, and it is absent from an older daemon; `status` is
`queued; waking the agent` when the agent is being woken. `--wait` (see below) returns when
the session finishes a turn that began after the send was prepared; that turn
can belong to another sender, so it does not prove this message was taken up.
For a Chat session, check the transcript with
`ao session get <id> --transcript 5`; for a Terminal UI session, open its
terminal. `--steer` prints its own receipt instead, and `--json` prints only
the JSON result.

## Flags

| Flag | Meaning | Default / Required |
|---|---|---|
| `--message string` | Message body | Required unless given as an argument, or with `--recover-only` |
| `--session string` | Session id | Required unless given as the first argument |
| `--steer` | Add guidance to the active Chat turn, or start a normal turn when idle | Optional |
| `--client-message-id string` | Stable handle for safe retries | Generated with `--steer` or `--attach` |
| `--recover-only` | Recover the outcome for an existing delivery handle without resending | Requires `--steer` and `--client-message-id` |
| `--wait` | After sending, block until the session next finishes a turn or asks for an answer | Optional; not with `--recover-only` |
| `--timeout duration` | With `--wait`, give up after this long and exit 4 | `10m` |

## Waiting for the reply

`--wait` makes one call out of "message a session and wait for its answer". It
notes the session's last activity before it sends, and accepts a settled state
only when it is newer than that. A plain `ao session wait` started after
`ao send` can return at once on the idle state from before the message,
because a message can reach the agent after `ao send` returns.

```bash
ao send --session mer-3 --message "Run the tests and report the result." --wait --timeout 20m
```

Exit codes are those of `ao session wait`: 0 the turn finished, 3 the session
asks for an answer or an approval, 4 still working when the wait ended, 1 the
agent's turn failed or the session was terminated.

With `--json` the result is `{sessionId, url, clientMessageId, delivery, wait,
reply}`: `reply` is the agent's answer and `wait` is the `ao session wait`
result. `reply` is present only when the wait exits 0; on exit 1, 3 or 4 it is
left out. Without `--json` the reply is not printed; read it with
`ao session history mer-3 --limit 1`.

Send to a session that is idle. If it is in the middle of a turn, a plain
message would be queued behind that turn and the wait would end with the wrong
turn, so `--wait` refuses with exit 1 and sends nothing: run
`ao session wait <id>` first, or add `--steer`. On Orchestrator Cloud, when the
message joins a running turn, `reply` holds everything the agent wrote in it.

Exit 2 means nothing was sent. If the wait itself fails after delivery, the
error starts with "the message was sent": do not send it again; check the
session with `ao session wait` or `ao session get`.

## Who the message is from

Every message starts with a note that tells the receiving agent who sent it:
`[from <session>]` from an Orchestrator session, `[via <agent>]` from another
agent, and `[via ao send]` otherwise. Do not write this header yourself.

## On another machine

`ao send --host <machine ID> --session <id> "<text>"` reaches a session on
another of the user's machines (`ao hosts` lists them). It arrives there as
`[via <your session> on <this machine>]`, with this machine's ID and your
session's, so that chat shows it as from your session on this machine. Pass the
machine's ID, not its name: two machines can share a name.
To reach that machine's orchestrator, read its session from
`ao orchestrator ls --host <machine ID>`; `ao session ls` leaves orchestrators
out without `--all`. The `session_send` tool reaches only this machine.

With `--host cloud`, a message to an orchestrator in the middle of a turn joins
that turn. Any other session keeps a plain message queued until the turn ends:
add `--steer` to put it in the running turn. If that turn cannot take it, the
message stays queued and `ao send` says so; with `--wait` it then exits 1
without waiting. If the connection drops during a send, the error gives a
`--client-message-id`; the same command with it and `--steer` cannot deliver
the message twice. With `--attach`, repeat the same files and
`--client-message-id` without `--steer`. `--recover-only` is not available
there. A question or permission request that a Cloud session put to its user
stays open after a message; read or answer it with
`ao session answer <id> --host cloud`. If the running turn waits for that
answer, the message may be read only when the turn ends.

## Steering and recovery

`--steer` uses one atomic daemon operation. If the session has an active Chat
turn, the message is added to that turn. If the session is idle, the message
starts a normal Chat turn. The state cannot change between those decisions and
leave the message queued as a separate correction.

Every steering request has a client message id. Supply one explicitly when a
caller must retain the handle across retries:

```bash
ao send --session mer-3 --steer --client-message-id correction-42 --message "Focus only on the backend."
```

If the command reports an uncertain outcome or a transport failure, preserve
the delivery handle printed in the error. Recover the existing result without
contacting the provider again:

```bash
ao send --session mer-3 --steer --recover-only --client-message-id correction-42
```

Do not invent a new client message id after an uncertain result. Reusing the
original id lets the daemon return the durable steering receipt or normal turn
without delivering the message twice. Recovery confirms the recorded delivery
outcome, not that the agent acted on the guidance.

## Examples

```bash
# Correct a running agent mid-turn (starts a normal turn if it is idle)
ao send --session mer-3 --steer --message "Focus only on the backend; ignore frontend files."
```

```bash
# Give the agent new instructions mid-task
ao send --session mer-3 --steer --message "The issue is in session_manager.go line 142, not in the CLI. Investigate there."
```

```bash
# Send a separate message (queued behind a running Chat turn)
ao send --session mer-3 --message "When you finish, also update the changelog."
```
