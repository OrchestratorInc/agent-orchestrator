# ao report

Persist a meaningful worker report for durable delivery to the active project
orchestrator.

## Syntax

```text
ao report <free-form-text>
ao report --checkpoint --note <text> [--follow-up <id>] [output flags]
ao report --needs-input --note <question> [--for user|orchestrator] [output flags]
ao report --stuck --note <text> [--for user|orchestrator] [output flags]
ao report --done --note <text> [--follow-up <id>] [output flags]
ao report --waiting --note <text>
```

Under Orchestrator V2 a worker of an orchestrator has three reports:

```text
ao report --done --note <text> [--follow-up <id>] [output flags]
ao report --blocked --note <text> [--for user|orchestrator] [--follow-up <id>] [output flags]
ao report --waiting [--for <duration>] --note <text>
```

There free-form text and `--checkpoint` are refused, and `--needs-input` and
`--stuck` are recorded as `--blocked`.

`--note` and free-form text are each limited to 1000 characters; a routine worker's `--done` note may use up to 4000.

Output flags are repeatable:

```text
--artifact <absolute-path>
--pr-created <pr-or-mr-url>
--pr-reviewed <pr-or-mr-url>
```

Use reports for meaningful transitions, decisions, blockers, required input,
outputs, and terminal judgment. Do not file a report for routine commands. Outputs do not
imply completion, and `--done` does not terminate the session.

Attach finished files the human asked for or needs to review to make a decision,
such as a preview clip, demo or comparison page. An orchestrator instruction
counts as a user request only when it says the human asked for that output.
An instruction like "register each still" alone does not override these rules.

Use `--artifact <absolute-path>` on the report for the milestone that produced
the deliverable. Attach only its entry file. The path must be in the session
artifact directory; mention issues, links, and other URLs in the note.
Attaching a file does not register it. For a deliverable, run
[`ao artifact add`](artifact.md) before attaching it.
In a chat session, an HTML file from the artifact directory that you attach
with `--artifact` shows in the thread as a row naming it, not as the page
itself; the reader opens it in the Artifacts tab. If the reader should read the
page in the thread, use `ao render`.

Routine test logs, command output, scratch notes, and intermediate diagnostics
are working material, not deliverables. Register evidence only when the
user explicitly requests it as a deliverable. Otherwise, leave diagnostics unattached
unless a file is needed to explain an actionable failure. First check
`ao artifact ls <session> --json` for a file with `"registered": true`.
Only if confirmed, place the essential diagnostic in
the session artifact directory and attach it with `--artifact` without
registering it. If registration is absent or uncertain, keep diagnostics in temporary
storage because the artifact list can otherwise show them by default.

Saving a local artifact or attaching its reference to an Orchestrator report is not
external publishing authorization. Publish externally only within the
user-authorized scope.

`--pr-created` and `--pr-reviewed` accept complete GitHub PR or GitLab MR URLs.

## Waiting on other work

When the work waits on another PR to merge or another session to finish, say
so with [`ao session set-blockers`](session.md) instead of "waiting on #N" in a
note. Notes are not read for waits; the blockers drive the card's "Waiting on"
and "Blocks" text and hold follow-ups until the wait ends.

## Questions

A `--needs-input` note must ask the question, with its question mark. A note
that asks nothing, such as a status or a completion, is refused: report progress
with `--checkpoint` and finished work with `--done`.

A question or stuck report asks the session the report goes to by default: the
session that started the worker, or else the project's live orchestrator. The
worker's card shows "Waiting on orchestrator" ("Asked <session> …"), not the
user's question mark, until that session answers it with `ao send` to the worker alone, or hands
it to the user with [`ao session escalate <worker-id>`](session.md).
Unanswered for 30 minutes, it becomes the user's question mark. Under
Orchestrator V2, a worker in Chat gets there sooner: see below.

Add `--for user` when only the user can answer. A note that addresses the user
by name asks the user too: their first name (from git `user.name`) opening the
note or a sentence ("Will, A or B?"), closing it ("Ship it, Will?"), as
`@Will`, or their full name anywhere. A first name used as a word ("Will the
cache survive?") is not an address. So does every question when the project
has no live orchestrator. `--for orchestrator` asks the orchestrator even when
the note addresses the user.

A question stays open until a person or another session messages the worker
after it (a message sent to many sessions within the same minute does not
count), or the worker reports done. If it is still blocked after an answer,
report again.

`--needs-input` requests immediate non-interrupting delivery. `--stuck`
requests immediate delivery plus a rate-limited interrupt. Informational work
batches for up to one hour. The first done report opens a five minute
settlement window: the batch, including pending informational reports, is
scheduled for delivery about 15 seconds after no other project worker is still
working, and at the latest when the window closes. Provisioning counts as work.
After provisioning, idle, waiting, or exited workers do not hold the batch.
Killed workers do not hold it. Reports stay pending without an active orchestrator, and do not hold up other
projects' reports meanwhile. An orchestrator whose chat has no running agent is
woken to take them, and its reports stay pending until it is.
Under Orchestrator V2, a worker in Chat asks questions with `ask_user`: the
orchestrator sees the card first and answers what it can, and the user gets the
rest in your chat. If the orchestrator leaves a `--blocked` report, or does not
answer it within 3 minutes, the user is asked about it in your chat too. A
question or `--blocked` report about work the user asked you for in your chat
goes straight to them and does not wake the orchestrator. A worker in a terminal
reports its questions with `--blocked`.

Under Orchestrator V2, `--blocked` (you cannot proceed) and
`--done` wake the orchestrator after a gather window of up to 20 seconds, so
reports arriving together come in one wake. When the orchestrator's
`doneReports` setting is `log`, a done report that nothing is waiting for does
not wake it and rides along with its next wake instead. A done report is never
dropped.

If your turn ends mid-task without any report, the orchestrator gets one note
that you stopped without reporting, once per idle stretch, until you report or
are given new work. Whether that note wakes it depends on its `silentWorkers`
setting: `wake` wakes it, `log` (the default) brings it along with the next
wake, and `off` sends no note at all. If you are deliberately waiting, such as for CI, say so
with `--waiting`; it covers the current turn only and does not wake the
orchestrator. Add `--for` with how long you expect to wait (1m to 24h); if you
are still quiet after that, the orchestrator gets one note saying so, under the
same `silentWorkers` setting (none when it is `off`):

```bash
ao report --waiting --for 20m --note "CI running on PR #42"
```

When the orchestrator sets a follow-up about you, it sends you its id. Once
that work is finished or the condition is true, report it with that id on a
`--done` (or `--blocked`) report; that report closes the follow-up. A
`--waiting` report can't carry it, and neither can a report that goes to a
parent session instead of the orchestrator. Use the id only for that report: it
answers that follow-up and nothing else, so when your assigned work is complete
too, also send a plain `--done` report without the id:

```bash
ao report --done --follow-up fu_3f9a2c1d7e4b --note "CI passed on PR #42"
```

When nothing is registered but the session's artifact directory holds files, a
done report also names the files the user now sees as artifacts. Register the
ones the user asked for, and move the rest to the system temp directory unless
something still uses them there.

An exact repeat of a report the orchestrator has not received yet is counted
on that report instead of sent again.

**Examples:**

```bash
ao report --blocked --note "Need the staging API key to run the e2e suite."
ao report --done --note "Ready for review." \
  --pr-created https://github.com/owner/repo/pull/88
```
