# ao report

Persist a meaningful worker report for durable delivery to the active project
orchestrator.

## Syntax

```text
ao report <free-form-text>
ao report --checkpoint --note <text> [output flags]
ao report --needs-input --note <question> [--for user|orchestrator] [output flags]
ao report --stuck --note <text> [--for user|orchestrator] [output flags]
ao report --done --note <text> [output flags]
```

`--note` and free-form text are each limited to 1000 characters.

Output flags are repeatable:

```text
--artifact <absolute-path>
--pr-created <pr-or-mr-url>
--pr-reviewed <pr-or-mr-url>
```

Use reports for meaningful transitions, decisions, blockers, required input,
outputs, and terminal judgment. Do not file a report for routine commands. Outputs do not
imply completion, and `--done` does not terminate the session.

Attach a reviewable deliverable as soon as it is ready, not only at `--done`:
use `--artifact <absolute-path>` on the report for the milestone that produced it,
one flag per deliverable, not its supporting files. Examples include a requested
document, a rendered dashboard, or another output the orchestrator or human
needs to open directly. `--artifact` takes only a path to a file in the session
artifact directory; mention issues, links, and other URLs in the note.
`--artifact` does not make a file appear as a session artifact: run
[`ao artifact add`](artifact.md) for that, before you report it.
In a chat session, an HTML file from the artifact directory that you attach
with `--artifact` shows in the thread as a row naming it, not as the page
itself; the reader opens it in the Artifacts tab. If the reader should read the
page in the thread, use `ao render`.

Routine test logs, command output, scratch notes, and intermediate diagnostics
are working material, not deliverables. Do not attach them unless requested or
needed to explain an actionable failure. Summarize validation in the report note;
when a separate deliverable is useful, prefer one consolidated report over
individual logs. Ordinary progress updates and concise final answers do not
need separate artifact files.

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

**Examples:**

```bash
ao report "The focused tests pass; I am checking the generated diff."
ao report --done --note "Ready for review." \
  --pr-created https://github.com/owner/repo/pull/88
```
