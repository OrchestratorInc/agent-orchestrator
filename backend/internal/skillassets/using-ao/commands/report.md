# ao report

Persist a meaningful worker report for durable delivery to the active project
orchestrator.

## Syntax

```text
ao report <free-form-text>
ao report --checkpoint --note <text> [output flags]
ao report --needs-input --note <text> [output flags]
ao report --stuck --note <text> [output flags]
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

Attach each finished deliverable the user explicitly requests as soon as it is ready:
use `--artifact <absolute-path>` on the report for the milestone that produced it,
one flag per deliverable, not its supporting files. Examples include a requested
document, a rendered dashboard, or another output the user
needs to open directly. `--artifact` takes only a path to a file in the session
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
unless a file is needed to explain an actionable failure and the session
already has a registered deliverable. In that case, place just that file in
the session artifact directory and attach it with `--artifact` without
registering it. With no registered deliverable, keep diagnostics in temporary
storage because the artifact list can otherwise show them by default.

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

**Examples:**

```bash
ao report "The focused tests pass; I am checking the generated diff."
ao report --done --note "Ready for review." \
  --pr-created https://github.com/owner/repo/pull/88
```
