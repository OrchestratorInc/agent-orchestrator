---
name: ao-handoff
description: >-
  Move a session's work from a machine to Orchestrator Cloud: read the session,
  write a handoff brief, and after the user's yes start it in the matching
  Cloud project. Use for "hand this off to the cloud", "continue <session> in
  the cloud", "my laptop is going offline, keep this going".
---
Follow the ao-rules skill. Start the Cloud work only after the user confirms the brief.

## 1. Gather
1. Find the session (`<host>/<id>`). Read its last 20 turns (`ao session history <id> --host <host> --json --limit 20`) and its PRs (`ao call session.prs --host <host> --input '{"sessionId":"<id>"}'`).
2. `ao session get <id> --host <host> --json` gives `session.projectId`, `session.branch` and `session.branchState` (`remoteBranch`, `unpushed`). `ao project get <project> --host <host> --json` gives `project.repo` and `project.defaultBranch`.
3. Cloud sees only what is committed and pushed, and Orchestrator doesn't show uncommitted edits. Ask the user: "Ask <session> to commit and push all its work first, so Cloud gets it?" and wait for the answer. On yes, ask the session to commit and push all its work and to reply with the commit it pushed, and wait for its reply, as ao-orchestrator "Send" and "The reply" do for an orchestrator. Go on when its reply says the push worked and names the commit. Don't judge by `unpushed` or `remoteBranch` alone: they are snapshots that can lag either way, and the brief's commit check catches a push that didn't land. Its reply says the push failed or names no commit: stop, tell the user what the session said, and go on only after they say yes to leaving that work behind. If the user says no to pushing, hand off from what is pushed, or the default branch, and say that uncommitted and unpushed work stays on the machine. Write the brief only after this step, so it names the branch as pushed.
4. Find the Cloud project for the same repo: `ao project ls --host cloud --json`, then `ao project get <id> --host cloud --json` and match `project.repo`. None: stop and tell the user to add the repo in Orchestrator Cloud first.

## 2. Brief
```
Repo: <owner/name>   Base branch: <the session's pushed branch, or the default branch>   Commit: <the commit the session said it pushed, if any>
Goal: <one or two sentences from the whole session>
Context: <decisions, constraints, files and areas>
Current state: <what is done, the open PR if any>
Task: <with a Commit: "First check that the base branch has that commit; if it doesn't, stop and say so."> <the next concrete steps>
Done when: <checks that must pass>
Deliver: a branch and a PR against <base>. Do not merge.
```
Leave out keys, tokens, personal paths and personal data.

## 3. Start
1. Show the brief and ask "Start this in Orchestrator Cloud?".
2. On yes, write it to a file and start it in the Cloud project:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; F=$(mktemp /workspace/ao-bot/out/$(date +%F)-handoff-<short name>-XXXXXX) || return 1
  cat > "$F" <<'EOF' || return 1
<brief>
EOF
  ao task start "$(cat "$F")" --project '<cloud project>' --host cloud --wait --json; }; f
```
3. Read the result as ao-orchestrator "Start" does. When that says to relay `reason` and `fix` and stop: do so, and never start the handoff again on your own. Otherwise Cloud has it: relay any `fix` and report `cloud/<session id>` from `sessionIds`. Then tell the machine session's orchestrator, in one line, that the work moved to Cloud, so it doesn't continue in parallel (ao-orchestrator, with `--steer` when it is `active`). After a `starting` with a `fix`, send that line only once the Cloud session's history shows the brief.

Follow the Cloud session like any other: ao-status, ao-watch, ao-answer (its questions are answered in Orchestrator, ao-rules). Never merge.
