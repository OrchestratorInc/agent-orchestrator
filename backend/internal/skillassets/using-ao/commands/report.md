# ao report

Persist a meaningful worker report for durable delivery to the active project
orchestrator.

## Syntax

```text
ao report <free-form-text>
ao report --checkpoint --note <text> [--follow-up <id>] [output flags]
ao report --needs-input --note <question> [--for user|orchestrator] [output flags]
ao report --stuck --note <text> [--for user|orchestrator] [output flags]
ao report --done --note <text> [output flags]
ao report --waiting --note <text>
```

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

## Questions

A `--needs-input` note must ask the question, with its question mark. A note
that asks nothing, such as a status or a completion, is refused: report progress
with `--checkpoint` and finished work with `--done`.

A question or stuck report asks the session the report goes to by default: the
session that started the worker, or else the project's live orchestrator. The
worker's card shows "Waiting on orchestrator" ("Asked <session> …"), not the
user's question mark, until that session answers it with `ao send` to the worker alone, or hands
it to the user with [`ao session escalate <worker-id>`](session.md).
Unanswered for 30 minutes, it becomes the user's question mark.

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
Under Orchestrator V2 a checkpoint never wakes the orchestrator by itself: your
latest one reaches it with its next wake. A done report wakes it only when it
set up a watch or a timer on you, or no other worker is still running;
otherwise it reaches the orchestrator with its next wake, and if none comes
within an hour the user hears of it in their digest. A done report is never
dropped.

Under Orchestrator V2, if your turn ends mid-task without any report, the
orchestrator is told you stopped without reporting. If you are deliberately
waiting, such as for CI, say so with `--waiting`; it covers the current turn
only:

```bash
ao report --waiting --note "CI running on PR #42"
```

When the orchestrator asks you to confirm a condition, it sends you a follow-up
id. Once the condition is true, report it with that id, and use the id only for
that report:

```bash
ao report --checkpoint --follow-up fu_3f9a2c1d7e4b --note "CI passed on PR #42"
```

An exact repeat of a report it has not
received yet is counted on that report instead of sent again.

**Examples:**

```bash
ao report "The focused tests pass; I am checking the generated diff."
ao report --done --note "Ready for review." \
  --pr-created https://github.com/owner/repo/pull/88
```
