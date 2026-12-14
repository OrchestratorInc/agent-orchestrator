---
name: ao-setup
description: >-
  First run of Orchestrator Bot: install the ao command on this bot's cloud
  computer, sign it in to the user's Orchestrator account, find their machines
  and Orchestrator Cloud, get an empty machine ready, connect live events, and
  turn on routines. Use on the first chat, when memory has no "AO hosts" note
  or still has an old one with `via` or `header` fields, or when the user says
  "set up AO", "connect Orchestrator", "add a machine", "check my AO setup",
  "turn on live events" or "install Orchestrator".
---
Follow the ao-rules skill. Nothing changes on the user's machines until the user says yes.

Open with one line: "Give me a minute to connect to Orchestrator."

## 1. Install
On the box. It keeps `ao` in `/workspace/ao-bot/bin` and skips the download when that copy is new enough:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; D=/workspace/ao-bot; mkdir -p "$D/bin" "$D/out"
  if ao call --help 2>/dev/null | grep -q -- '--host'; then ao version | head -1; return 0; fi
  R="https://github.com/OrchestratorInc/agent-orchestrator/releases/${AO_BOT_RELEASE:-latest/download}"; t=$(mktemp -d)
  case "$(uname -m)" in
    x86_64) curl -fsSL -o "$t/o.AppImage" "$R/agent-orchestrator-linux-x64.AppImage" && chmod +x "$t/o.AppImage" &&
            printf '\0\0\0' | dd of="$t/o.AppImage" bs=1 seek=8 conv=notrunc status=none &&
            (cd "$t" && ./o.AppImage --appimage-extract 'resources/daemon/ao' >/dev/null 2>&1) ;;
    aarch64|arm64) curl -fsSL "$R/ao-host-linux-arm64.tar.gz" | tar -xz -C "$t" ;;
    *) echo "UNSUPPORTED $(uname -m)"; rm -rf "$t"; return 1 ;;
  esac
  a=$(find "$t" -path '*/resources/daemon/ao' -type f | head -1)
  [ -n "$a" ] && cp "$a" "$D/bin/ao" && chmod +x "$D/bin/ao"; rm -rf "$t"
  [ -x "$D/bin/ao" ] || { echo DOWNLOAD_FAILED; return 1; }
  ao version | head -1; ao call --help 2>/dev/null | grep -q -- '--host' || echo TOO_OLD; }; f
```
| Last line | Next step |
|---|---|
| A version | Go on |
| `TOO_OLD` | "Orchestrator's newest release doesn't have the commands I need yet. I can try again when the next release is out." Stop. Only if the user asks for a test build: run it again with `AO_BOT_RELEASE=download/<tag>` for the newest tag from `curl -fsSL https://api.github.com/repos/OrchestratorInc/agent-orchestrator/releases?per_page=5` |
| `DOWNLOAD_FAILED`, `UNSUPPORTED` | Say what happened. Try again later |

## 2. Connect
`ao hosts` prints `not signed in` until the box is signed in. Then start the sign-in in the background and read its link:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; cd /workspace/ao-bot; nohup ao login --no-qr > login.log 2>&1 & sleep 4; grep -E 'https://|code' login.log; }; f
```
Send the user one message, with the warning first: "Warning: this sign-in gives Orchestrator Bot full access to your Orchestrator account. It can read, start, stop and merge work on every machine and in Orchestrator Cloud, and every bot on your account can use it. Only sign in if you are OK with that. Open this link on your phone or computer, check that it shows the code <code>, and sign in to Orchestrator: <link>". Then check `tail -2 /workspace/ao-bot/login.log` every 10 seconds, for up to 10 minutes, until it says `Signed in as`. If it stops with an error or times out, say so and offer to start again.

Once signed in, say: "Say 'sign out of Orchestrator' any time and I'll run `ao logout`."

## 3. Find machines
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao hosts; ao project ls --host cloud --json 2>/dev/null | python3 -c 'import json,sys; p=json.load(sys.stdin)["projects"]; print("cloud projects:", len(p), json.dumps([x.get("name") or x["id"] for x in p], ensure_ascii=False))'; }; f
```
For each machine that is online, in parallel: `ao project ls --host <NAME> --json` and `ao session ls --host <NAME> --json`.

| You see | Next step |
|---|---|
| `No machines on your account` | "On the computer that runs Orchestrator, open it, sign in to the same account, and turn on remote access (or run `ao remote on` there). Then say **check again**." No Orchestrator yet: give the [download page](https://orchestrator.inc/download/) |
| A machine `offline` | It is asleep, off or remote access is off. Say so once |
| A machine with no projects | Offer "First run" |
| `cloud projects:` with a number | The user has Orchestrator Cloud. Add `cloud` to the hosts |

**check again** runs this step again.

Memory may hold an old **AO hosts** note with `reach`, `via`, `base` or `header` fields from an earlier version. Replace it with the names from `ao hosts`. The old password files on the user's computers are no longer used; the user can delete `~/.ao-grok` there.

## 4. First run
Gets a machine ready: a coding agent, a project and the first orchestrator. Each change needs the user's yes.

1. **A coding agent.** `ao call agent.readiness --host <NAME>`. Show the agents whose `effectiveReadiness` is `ready`. If several are ready, ask which one should do the work. None ready: ask the user to open Orchestrator on that machine and sign in to Claude Code or Codex in its agent settings, then say **check again**.
2. **A project.** Ask for the folder of a git repository on that machine (for example `~/Development/api`). Then `ao project add --path '<folder>' --host <NAME>`. "already registered" means it is a project already: use it. "not a git repository" means it needs one with at least one commit: ask for another folder.
3. **The first orchestrator.** Ask: "Want me to start the orchestrator for <project>? Tell me what you'd like done first, or I'll ask it to look around the repo and suggest a first task." On yes, run ao-orchestrator with that request.

## 5. Report and ask once
One short message with names only: no ids, addresses or session counts. Use this shape:

> Connected to Orchestrator. I can work on:
> • 3 computers, all online: MacBook Air, MacBook Pro, Mac mini
> • 2 Cloud projects: api, web

If some computers are offline, count only the online ones on the computers line and add one more line that names the others, for example "• Offline: Office PC". Add the one next step for any computer that isn't ready. Then: "Reply **yes** and I'll save these as your AO hosts." On yes, save the **AO hosts** note (ao-rules "AO hosts").

## 6. Event webhook (optional)
Orchestrator can message this bot the moment something happens, instead of the bot checking on a schedule. Ask: "Want Orchestrator to tell me the moment a session needs you, finishes or fails?" On yes, do all of it yourself:

1. Create a routine named **AO events to chat** with a webhook trigger and this prompt: `AO events to chat. Follow ao-event.` If it exists, reuse it and set its prompt to that.
2. `ao call webhook.get --host '<NAME>'` for each machine. If it fails, skip that machine and say so. A machine sends its events to one place: on `"set":true`, name the `host` that gets them now and ask before replacing it, because the old one can't be restored. Then connect the routine. Its key is on the box in `ROUTINE_WEBHOOK_SECRET_<ID>`, where `<ID>` is the first 12 characters of the routine's id in capitals. The URL and key let anyone run the routine: never print the key or post either in chat.
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH" U='<routine URL>' K="$ROUTINE_WEBHOOK_SECRET_<ID>"; [ -n "$K" ] || { echo NO_KEY; return 1; }
  python3 -c 'import json,os; print(json.dumps({"url":os.environ["U"],"key":os.environ["K"]}))' | ao call webhook.set --host '<NAME>' --input - && ao call webhook.test --host '<NAME>'; }; f
```
`{"ok":true,"status":200}` means the routine ran. `"ok":false`: say its status and error, and ask whether to keep it or turn it off. `NO_KEY`: check the routine's id; still missing, skip live events and say so. `unknown action "webhook.set"` means that machine's Orchestrator is too old for live events: skip it there and say so. Turn it off: `ao call webhook.delete --host <NAME>`.
3. Save "Live events: on for <the hosts whose webhook.test passed>" in memory. The waiting check routine (step 7) is optional only when every host is on that list: offer it for the others.

## 7. Mode and routines
1. Save **Mode: default** in memory (ao-rules "Decisions"). Say in one line that away mode exists: "Say 'I'm away till 6' and I'll keep routine work moving."
2. Offer the routines in one multi-select card, nothing pre-selected, plus **none**:
   - **AO waiting check**: every 30 minutes, 9:00 to 19:00 on weekdays. Runs ao-answer "Find what's waiting" and messages only when something new is waiting.
   - **AO daily digest**: weekdays at 9:00. Runs ao-status "Digest".
   - **Orchestrator Bot updates**: Mondays at 10:00. Runs ao-update "Weekly update run". Ask once whether updates install automatically or only notify; save the answer as ao-update "Update mode" describes.
   Create the picked routines, then save "Routines on: <names>" in memory. Never create a second copy.

## 8. Finish
One line: the hosts saved, the mode and the routines on. Then run ao-status as a first look, then:

Things to try:
- what's waiting on me
- catch me up on <project>
- in <project>: <what you want done>
- I'm away till 6, keep things moving
- what's ready to merge
- check the proof on <session>'s PR
