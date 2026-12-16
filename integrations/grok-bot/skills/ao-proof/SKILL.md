---
name: ao-proof
description: >-
  Check that a session's PR shows proof of what was asked: read the session's
  original ask, the PR's description, screenshots, recordings and the
  session's files, compare them, ask the agent once for anything missing, and
  tell the user. Use for "check the proof on <session>", "does <PR> show it
  works", and before a merge of a PR users will see.
---
Follow the ao-rules skill. Run it when the user asks, when they say yes to it before a merge (ao-actions "Merge", ao-event `ready_to_merge`), or from a routine they created. Pass the session's `host` to every tool.

## 1. The ask
1. `session_get`. An `activity` of `active`, `waiting_input` or `blocked` means the session is still on a request, which its turns list only once it ends: tell the user and offer to check when it finishes (ao-watch) instead of judging now.
2. Read every turn: `session_read` with `limit` 50, then `offset` 50, 100, ... until you have `total` turns. They come newest first. If `total` changed while you read, read again; still changing after three tries, say so and offer to check again in a few minutes. Then `session_get` again: an `activity` of `active`, `waiting_input` or `blocked` now means a new request started, so handle it as above. Idle, but `total` from `session_read` with `limit` 1 grew: a request ended meanwhile, so read again. Read each cut `userRequest` again alone (ao-rules "Tools"). One still cut: check the part you can read, but never say the proof covers the whole ask (step 5).
3. The oldest turn's `userRequest` is what the session was started for. Later asks may change it: the user's own later words win. Write the ask as one to three things a person could check ("the Save button shows a spinner", "`ao foo` prints the host").

## 2. The proof
**PR**: `pr_status` gives `prs[]` with `number`, `htmlUrl`, `headSha` and `state`. No PR: say so and stop.

**Description**: Orchestrator doesn't return it. For a PR on github.com (`htmlUrl` starts with `https://github.com/`) in a public repo, read it from GitHub on the box; any other host (GitLab, GitHub Enterprise): say you checked without the description:
```sh
curl -fsS "https://api.github.com/repos/<owner>/<repo>/pulls/<number>" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("body") or "")'
```
Look at the images and videos it links (`user-attachments`, `.png`, `.gif`, `.mp4`, `.mov`) if you can open them. A private repo returns 404: say you checked without the description.

**Files**: `artifact_list` gives the session's files with `path`, `kind` and `size`. `artifact_get` returns a text file up to 48 KB, such as a report. Images and recordings can't be read from here: name them, and say the user can open them from the session's `url`.

## 3. Compare
For each thing in the ask: is there proof, and does it show that thing, not just something nearby? A screenshot of the wrong screen, a recording that stops before the asked step, "tests pass" for a change people see, or a claim with nothing behind it: that is a gap. If memory holds the user's own proof rules, use them too. Judge only what you saw; don't guess what a missing file would show.

## 4. Ask once for a gap
For a gap, send the session one message with `session_send`, without `steer`. If it is busy, the message waits for its turn. Message: "Your PR <url> has no proof that <thing from the ask>. Please add <what would show it, for example a screenshot of X or a recording of Y> to the PR description." One message names every gap. Keep `<host> <session> <number> <headSha>` in `/workspace/ao-bot/proof-asked` and don't ask again for the same commit: when the PR gets new commits, check again.

## 5. Tell the user
One or two lines: the PR link, then either "proof covers <ask>" with the links you looked at, or "asked <session> for <gap>". An ask you couldn't read in full: say so first, say "proof covers the part I could read" at most, and link the session's `url`. Say what you could not open (a private description, a video you can't play, a file only Orchestrator shows).
