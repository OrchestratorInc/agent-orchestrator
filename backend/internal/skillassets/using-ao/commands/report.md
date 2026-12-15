# ao report

Persist a meaningful worker report for durable delivery to the active project
orchestrator.

## Syntax

```text
ao report <free-form-text>
ao report --checkpoint --note <text> [--follow-up <id>] [output flags]
ao report --needs-input --note <text> [output flags]
ao report --stuck --note <text> [output flags]
ao report --done --note <text> [output flags]
ao report --waiting --note <text>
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

`--needs-input` requests immediate non-interrupting delivery. `--stuck`
requests immediate delivery plus a rate-limited interrupt. Informational work
batches for up to one hour. The first done report opens a five minute
settlement window: the batch, including pending informational reports, is
scheduled for delivery about 15 seconds after no other project worker is still
working, and at the latest when the window closes. Provisioning counts as work.
After provisioning, idle, waiting, or exited workers do not hold the batch.
Killed workers do not hold it. Reports stay pending without an active orchestrator.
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
``` An exact repeat of a report it has not
received yet is counted on that report instead of sent again.

**Examples:**

```bash
ao report "The focused tests pass; I am checking the generated diff."
ao report --done --note "Ready for review." \
  --pr-created https://github.com/owner/repo/pull/88
```
