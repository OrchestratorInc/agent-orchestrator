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
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao orchestrator ls --host '<host>' --json | python3 -c '
import json,sys
for s in json.load(sys.stdin)["data"]:
    if s.get("projectId")==sys.argv[1]: print(s["id"], s.get("activity") or "", s.get("provisionState") or "")' '<project>'; }; f
```
- One line: that is the orchestrator. `active` means it is busy.
- `exited`: resume it first with `ao session resume-agent <id> --host <host>`, then go on.
- `failed` provision state: Orchestrator could not create its workspace. Read `provisionError` from `ao session get <id> --host <host> --json`, tell the user in plain words, and ask them to fix it in Orchestrator. Stop.
- No line: ask "There's no orchestrator in <project> on <host>. Start one with your request?" On yes, go to step 3 "Start".

## 3. Send
Write the message to a file on the box first: the user's request in their words, plus only the context from this chat the orchestrator needs. Don't add your own design choices.

**Start** (no orchestrator yet): `ao task start` hands the project the request and starts its orchestrator:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; F=/workspace/ao-bot/out/$(date +%F)-<short name>.md
  cat > "$F" <<'EOF'
<message>
EOF
  ao task start "$(cat "$F")" --project '<project>' --host '<host>' --wait --json; }; f
```
`status` `started` gives the orchestrator's id in `sessionIds`. `needs_user`: run ao-answer for that session. `failed`: relay `reason` and `fix`. If `sessionIds` still has an id, the orchestrator was created but didn't get the request: once it is ready (`ao session wait <id> --host <host> --json`), use "Send" instead of starting again.

**Send** (orchestrator exists):
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; F=/workspace/ao-bot/out/$(date +%F)-<short name>.md
  cat > "$F" <<'EOF'
<message>
EOF
  ao send --host '<host>' --session '<orchestrator id>' --message "$(cat "$F")" --wait --timeout 5m --json; }; f
```
If the orchestrator was `active`, tell the user right away: "The orchestrator is busy with <what its last turn is about>. Your question is queued and runs next."

To change what it is doing right now ("stop that", "use X instead"), add `--steer`.

## 4. The reply
- The send printed the reply: relay it. Keep it faithful; shorten only for a phone, and send a long reply as a file.
- It timed out: tell the user the orchestrator is still on it, and offer "I'll message you when it replies." On yes, create a routine that runs every 5 minutes: `ao session wait <id> --host <host> --json --timeout 1m`, and once it is no longer `active`, reads the reply with `ao session history <id> --host <host> --json --limit 1`, reports it, then deletes itself.
- The orchestrator asks the user something back: show it as a card if it gives clear options, and send the pick as a new message.
- An error that says the message was sent (only the wait failed): never send it again. Tell the user it was delivered and read the reply later with `ao session history`.
- The send failed: resume the agent once (`ao session resume-agent`) and try again. Still failing: tell the user the orchestrator isn't accepting messages and to open it in Orchestrator.

## 5. After
If the orchestrator started workers, list them in one line (ao-status "Sessions" for that project). Don't watch them unless the user asks. Their questions reach the user through ao-answer.
