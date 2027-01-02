# ao account

List this machine's Claude Code, Codex, Antigravity (agy), OpenCode, Grok
and Perplexity subscription accounts, set the default account for new sessions, and move a session to another
account.

The commands act on the daemon of the machine they run on. On a remote host,
they list and change that host's accounts.

Adding, signing in, signing out, and removing accounts stay in the desktop app
(Settings > Agents > Account): signing in needs a person in a browser.

## Syntax

```
ao account ls [--agent claude-code|codex|agy|opencode|grok|perplexity] [--refresh] [--json]
ao account default <account-id> [--json]
ao account show [session-id] [--json]
ao account switch <session-id> <account-id> [--stop-turn] [--wait] [--resume] [--timeout 3m] [--json]
```

`show` without a session id uses this session (`AO_SESSION_ID`).

## Flags

| Command | Flag | Meaning | Default |
|---|---|---|---|
| `ls` | `--agent` | Only `claude-code`, `codex`, `agy`, `opencode`, `grok` or `perplexity` accounts (`opencode-v2` shares the OpenCode account) | All |
| `ls` | `--refresh` | Read sign-in state and limits again instead of cached values | Off |
| `switch` | `--stop-turn` | Stop a turn in progress now instead of waiting for it to finish | Off |
| `switch` | `--wait` | Return only when the move completes or fails | Off |
| `switch` | `--resume` | Wait for the move, then run the request a usage limit stopped again | Off |
| `switch` | `--timeout` | How long `--wait` and `--resume` wait | `3m` |

## Moving a session

A move restarts the agent in the same conversation on the new account. The
session keeps its history. A signed-out account is refused with
`AGENT_ACCOUNT_SIGNED_OUT`, and the session stays where it was.

A working agent finishes its turn first. `--stop-turn` stops the turn now; use
it only when the user asks, or when the agent is stuck on the old account's
limit.

To move your own session, run `switch` without `--wait`: the move starts after
your turn ends, so waiting for it in that turn never finishes.

In Orchestrator V2 an agent can move only itself and the workers it started;
any other session is refused with `NOT_YOUR_WORKER`.

After the daemon accepts a move, `--json` prints `sessionId` and the last
confirmed `transition`, including its `id` and `phase`. Without `--wait`, a
pending phase means the move has started. With `--wait` or `--resume`,
a positive `--timeout` limits the wait. Exit `4` means the move was still pending when
the wait ended. Do not start it again. A failed, cancelled, or replaced move
exits `1`. Read the error on stderr alongside the last confirmed transition
on stdout.

After a timeout, run the read-only command from `error.hint` on the same
machine, for example `ao call session.interface-transition --input '{"sessionId":"mer-3"}'`.
Compare `transition.id` with the original ID before reading `transition.phase`.
If the transition is missing or the ID changed, the original outcome is
unknown. Use `ao account show <session-id> --json` to check the current
assignment separately.

The account commands do not accept `--host`.

## A worker stopped at its usage limit

Move it to an account with room left and resume in one command:

```bash
ao account ls --agent codex
ao account switch mer-3 <account-id> --resume
```

The stopped request runs again first, then the messages queued behind it, in
order. Nothing is cancelled. From the moment the move is accepted, none of them
is sent to the old account, whoever sent them; if the move fails they stay
queued there. A session with no request stopped at a limit is refused with
`CHAT_USAGE_LIMIT_NOT_HELD` and is not moved.

The resume is for that request on that account and agent only. If a later switch
moves the session first, it is refused with `CHAT_RESUME_MOVED`: check
`ao account show <session-id>` and the chat before you resume it.
`CHAT_RESUME_QUEUED` means the request waits in the queue to run again and was
not sent yet: run the command again to send it. `CHAT_RESUME_STOPPED` means it
already ran again and stopped again.

A message sent to the session during the move is delivered after the request
resumes, or once the daemon stops trying.

If the move worked and the resume did not, run the same command again: it does
not move the session twice. If the command exits `4`, do not run it again: the
move goes on, and the daemon tries to resume the request itself about 15 seconds
after it completes. If the agent cannot take the request, the daemon tries for
about 45 seconds more, then leaves it and the queue waiting. Check
`ao account show <session-id>` and the chat, and run the command again if the
request is still stopped. `--json` prints `resumed` once the request runs again.
`--resume` does not go with `--stop-turn`, nor with your own session.

If the daemon or the app restarts before that resume, the request and the queue
are kept, and the daemon resumes the request within about 30 seconds of the
agent running again. If the restart interrupted the move itself, run the command
again. The daemon never sends a request twice: if it stopped while sending it, it
cannot tell whether the agent got it, so check the chat and send it again if it
is missing. Ending the session cancels the resume and the queue. Stopping its
agent yourself cancels only the resume: run the command again to resume it.

Without `--resume` the stopped request stays stopped. If it came from an
orchestrator or another agent, the messages queued behind it run on the new
account once the move completes. They keep waiting until the limit resets or
the user sends another message if the user sent the stopped request, or already
had a message queued behind it when it hit the limit.

To move the worker to another agent instead, see `ao session switch --resume`
in [session.md](session.md).

## Antigravity (agy) accounts

Besides this computer's own agy login, each agy account is its own agy folder
and keeps its own Google sign-in, so sessions on different accounts run side
by side. Conversations, skills, settings and MCP config follow every account,
so a moved session resumes the same conversation. Each account shows its own
usage limits, read with `agy /usage` in its folder, so a session can move to
another agy account at a limit like Claude Code and Codex sessions.

## OpenCode accounts

OpenCode keeps one login for both OpenCode harnesses. Its account is this
computer's own OpenCode 2 login (`device-opencode`), shown in `ao account ls`
and read for plan limits in Usage → Limits. AO does not add, sign in or sign
out OpenCode accounts from the account commands; use OpenCode's own login.

## Grok account

Grok has one account, this computer's own login (`device-grok`), listed to show
its plan limits. Sessions do not bind to it, so `ao account default` refuses it,
and no other Grok account can be added. AO reads the limits through the Grok CLI, and skips the read when the
login is about to expire, because starting Grok then would renew it.

## Perplexity account

Perplexity has one account, this computer's own login (`device-perplexity`),
listed to show its plan limits. Sessions do not bind to it, so `ao account
default` refuses it, and no other Perplexity account can be added. `ls` shows
its plan and sign-in state; the limits are in the app under Usage → Limits.

## Starting on an account

`ao spawn --account <account-id>` starts a worker on that account instead of
the default.

One email can have accounts in several organizations. Tell them apart by the
`ORG` column, or by `orgId` and `orgName` in `ls --json`.

```bash
ao account ls --agent claude-code
ao spawn --agent claude-code --account <account-id> --name "account-worker" --prompt "..."
ao account switch mer-3 <account-id> --wait
```
