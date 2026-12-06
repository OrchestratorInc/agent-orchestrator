---
name: ao-orchestrator
description: >-
  Talk to a project's Orchestrator orchestrator: pass the user's request to it,
  wait for its reply and relay it. The default route for starting or changing
  work, "catch me up", "why", "what next" and plans. Use for "in <project>:
  <ask>", "tell the orchestrator ...", "catch me up on <project>", "start work
  on ...".
---
Follow the ao-rules skill ("Who does what: orchestrator first"). Sending a message is a write: do it only for what the user asked in this turn.

## 1. Pick the host and project
Match the user's words against project ids on every host (`ao project ls --host <host> --json`). One match: use it. The same project id on two hosts: ask which, unless the user named one or memory has a default for that project. No match: list the projects and ask.

## 2. Find the orchestrator
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao session ls -a --host '<host>' --json | python3 -c '
import json,sys
for s in json.load(sys.stdin)["data"]:
    if s.get("role")=="orchestrator" and s.get("projectId")==sys.argv[1] and not s.get("isTerminated"): print(s["id"], s.get("activity") or "", s.get("provisionState") or "")' '<project>'; }; f
```
- One line: that is the orchestrator. `active` means it is busy.
- `exited`: resume it first with `ao session resume-agent <id> --host <host>`, then go on.
- `failed` provision state: Orchestrator could not create its workspace. Read `provisionError` from `ao session get <id> --host <host> --json`, tell the user in plain words, and ask them to fix it in Orchestrator. Stop.
- No line: ask "There's no orchestrator in <project> on <host>. Start one with your request?" On yes, go to step 3 "Start".

## 3. Send
Write the message to a file on the box first: the user's request in their words, plus only the context from this chat the orchestrator needs. Don't add your own design choices.

**Start** (no orchestrator yet): `ao task start` hands the project the request and starts its orchestrator:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; F=$(mktemp /workspace/ao-bot/out/$(date +%F)-<short name>-XXXXXX) || return 1
  cat > "$F" <<'EOF' || return 1
<message>
EOF
  ao task start "$(cat "$F")" --project '<project>' --host '<host>' --wait --json; }; f
```
`sessionIds` has the orchestrator's id. Take the first line that matches:
- `needs_input` and `fix` says to answer a pending request: the request arrived and a session asks something; `fix` names that session or sessions. Run ao-answer for each and relay any other part of `fix`, then go to step 4 as for a send that timed out, with boundary 0.
- `failed`, or any other `needs_input`: the request may have arrived, or stopped on an error. Relay `reason` and `fix` to the user, and stop. Never start or send it again on your own; only when the user checked the session in Orchestrator and asks you to.
- `starting`, `queued`, `running`: it was handed over. A `fix` here means the wait timed out, the brief waits in the orchestrator's terminal for the user to submit it, or delivery couldn't be confirmed: relay `reason` and `fix`. Never start it again. Go to step 4 as for a send that timed out, with boundary 0.
- `done`: find its reply as step 4's routine does, with boundary 0, and relay it.

**Send** (orchestrator exists). If step 2 said it is `active`, leave out `--wait --timeout 5m`: a waiting send refuses a busy session and sends nothing. The plain send queues the message for after its current turn. If a waiting send says the message was not sent because the session is busy, send it once more without `--wait --timeout 5m`.
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; F=$(mktemp /workspace/ao-bot/out/$(date +%F)-<short name>-XXXXXX) || return 1
  cat > "$F" <<'EOF' || return 1
<message>
EOF
  printf '\n(ref %s)\n' "$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')" >> "$F" || return 1; tail -1 "$F"
  ao session history '<orchestrator id>' --host '<host>' --json --limit 1 | python3 -c 'import json,sys; print("boundary:", json.load(sys.stdin)["total"])'
  ao send --host '<host>' --session '<orchestrator id>' --message "$(cat "$F")" --wait --timeout 5m --json; }; f
```
Keep the `boundary` number and the `(ref ...)` line: the reply is in a turn after the boundary, and the ref makes your message unlike any earlier one, even the same words. `wait.state` `needs_input`: the message arrived and the orchestrator asks something: run ao-answer for it, show what it finds, and never send the message again. A `reply` item from it (a plain-text question, or a stop such as a sign-in error) may belong to a turn your message is queued behind; the user's answer to it goes out as a new "Send". Then go to step 4 as for a send that timed out. After a plain send to a busy orchestrator succeeds, tell the user: "The orchestrator is busy with <what its last turn is about>. Your question is queued and runs next." Then go to step 4 as for a send that timed out.

To change what it is doing right now ("stop that", "use X instead"), add `--steer`.

## 4. The reply
- The send printed the reply: relay it. Keep it faithful; shorten only for a phone, and send a long reply as a file.
- It timed out: tell the user the orchestrator is still on it, and offer "I'll message you when it replies." On yes, create a routine that runs every 5 minutes. Each run first reads the turns after the boundary: when `total` now equals the boundary, none has finished yet; otherwise `ao session history <id> --host <host> --json --limit <total now minus boundary>` (newest first, at most 50 a page: page with `--offset`). It takes the one whose `userRequest` ends with your message, ref included (spaces at the ends removed; Orchestrator puts a `[via ...]` tag in front). Found: report its `agentResponse`, or, when the turn has `unfinished`, say the turn stopped before it finished and what it said; then delete itself. Not yet: run `ao session wait <id> --host <host> --json --timeout 1m`, and when that says `needs_input`, run ao-answer for it (once per question, kept in `/workspace/ao-bot/shown.txt` as ao-answer does). A `reply` item there too (a plain-text question, or a stop such as a sign-in error): show it, and keep running, since your message may be queued behind that turn; the user's answer goes out as a new "Send". Then wait for the next run. The routine ends when it finds your turn or the user says stop. After a `--steer`, or for a "Start" (boundary 0), take the oldest turn after the boundary instead: a steer joins the turn that was running, which keeps its own `userRequest`, and a new orchestrator's first turn is the request.
- The orchestrator asks the user something back: show it as a card if it gives clear options, and send the pick as a new message.
- An error that says the message was sent (only the wait failed): never send it again. Tell the user it was delivered and read the reply later with `ao session history`.
- A `--steer` error that names a delivery handle: run only the command it gives (with that `--client-message-id`), never a new send.
- The send failed and the error says the message was not sent: resume the agent once (`ao session resume-agent`) and try again. Still failing: tell the user the orchestrator isn't accepting messages and to open it in Orchestrator.
- Any other send error (a timeout, a lost connection, a server error): the message may have arrived. Never send it again. Look for it after the boundary with `ao session history`, and tell the user whether it is there.

## 5. After
If the orchestrator started workers, list them in one line (ao-status "Sessions" for that project). Don't watch them unless the user asks. Their questions reach the user through ao-answer.
