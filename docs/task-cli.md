# Agent task CLI

For the human-facing desktop workflow, see [Using the AO task workspace](task-workspace.md). This reference covers the project-scoped commands used by agents.

In linked Codex and Claude chats, use the `task_cli` tool with arguments
after `ao task`. For example, `{"args":["ready"]}` runs the ready command.
The tool runs the same CLI in process with the current session identity.
Supply one argument per array element. Shell syntax is unsupported.

Queue commands run in managed AO agent sessions for an enabled local project
team or under the [isolated native pilot](native-task-pilot.md) supervisor. The CLI resolves the project from the environment
or session. The daemon checks the session's project and derives the host.
A project override must match. There is no caller-supplied agent or host identity.

Use `ao task` for all queue interactions. Commands return indented JSON by default.
Use `--json` for compact version 1 output. IDs and revisions below are illustrative.
Read the actual IDs, revisions and generation from each result.

Each linked project has an independent queue. Task IDs are scoped to the project's queue, so the same ID may occur in different projects. An agent's authenticated native session fixes the project and host.

## Read your queue context

```bash
ao task guide --json
```

The guide comes from the queue home that answers. It gives:

- `agent`: your queue identity, your role and your supervisor.
- `permissions`: one row for each queue action, with the `ao task` commands and your permission.
- `task_format`: the definition types and sections, the limits, the create fields and a batch example. The values come from the validation code of the running queue.
- `instructions`: the short text that a chat gets at session start.
- `guide`: the full reference text, with the field instructions, the error codes and the instructions of all roles.
- `contract`: the queue contract of the home. Each queue response gives this field. A response without it comes from contract 1.

## Find work and claim it

```sh
ao task list --state running --owner me --json
ao task ready --json
ao task ready --owner unassigned --json
ao task ready --owner me --json
ao task why T-3 --json
ao task deps T-3 --transitive --json
ao task deps T-2 --reverse --json
```

Resume existing running work first. The ready set includes unassigned work and
your own open work, including tasks returned for changes. It excludes summaries,
tasks awaiting review, the designated reviewer's own review targets, ineligible
machines and unfinished prerequisites. One running task per agent is allowed.
P0 comes first, then P1 through P3, oldest first at each priority.
Use `list --state open --owner any` to include other agents' work and blocked tasks.

Choose **one** of the following. `next` selects and claims under the same lock.
A successful response with `task: null` means no work is currently eligible.

```sh
ao task next --request-id run7-pick1 --json
ao task claim T-2 --request-id run7-pick2 --json
```

Supply a new request ID for each intended mutation and reuse it only for an
identical retry after an uncertain outcome. Receipts are scoped to project and
actor. A response with `replayed: true` describes the original result, which
may now be stale. Before resuming, use `show` and verify state, owner, host and
generation. Never start a second execution from a replay. A new poll after an
empty result needs a new ID.

On a daemon rejection, inspect the nonzero exit and JSON error code. For
`TASK_TAKEN` or `TASK_BUSY`, recheck running and ready work. For `TASK_BLOCKED`,
use `why`. For `TASK_STALE`, read the current revision before deciding whether
a change is still appropriate. Usage errors are reported locally on stderr.

## Plan work

```sh
ao task create "Check the build" --summary --json
tests='{"type":"execution","objective":"Give the release team a Linux test report. The Windows report cannot show Linux failures.","inputs":"See build 812 and test list 4.","implementation":"Run the tests on Linux. Use build 812 for comparison with Windows.","deliverables":"Save the log with build 812.","verification":"Check each test name against list 4. An empty log can give a false pass. Release tests are separate."}'
ao task create "Run Linux tests" --definition "$tests" --ste-reviewed --parent T-1 --priority P1 --hosts the-closet --json
compare='{"type":"discovery","question":"Which failures affect only Linux? The release team needs this answer.","background":"See T-2 and the Windows report for build 812. The cause is unknown.","method":"Compare results by test name. Keep the build and test list constant. Change only the system.","expected_output":"List differences and link both logs. Give the limits of the comparison. Stop before a release decision."}'
ao task create "Compare results" --definition "$compare" --ste-reviewed --parent T-1 --after T-2 --review principal --json
ao task tree T-1 --json
ao task show T-3 --json
ao task edit T-2 --rev 1 --hosts any --priority P0 --json
ao task move T-3 --parent root --rev 1 --json
ao task deps add T-3 T-4 --rev 2 --json
ao task deps remove T-3 T-4 --rev 3 --json
```

Only summaries can have children. Moving a task never changes its prerequisites.
Use executable task IDs or split parent IDs for dependencies. A cancelled prerequisite keeps its
dependents blocked until the creator, a planner or the Principal changes the edge. Only open
work can be replanned. An agent with the planner role can edit, move and change
the dependencies of every open task. Other agents can change only open tasks
that they created. Host policy defaults to `any` or accepts a comma-separated
allowlist matched case-insensitively to the local daemon hostname. Ordinary local teams use the daemon name and keep the remote team route
closed. In the pilot the home accepts only enrolled placement IDs such as
`pc` and `the-closet`. Remote workers connect through a separate authenticated route.

### Task detail and batch planning

Supply the complete [task definition](task-workspace.md#write-the-task-definition) in one JSON object.
Omit `hypothesis` if you have none. Use `--source` for a reference to the original request.
Do not add a separate brief or acceptance criteria to a task with a definition.
Use `edit TASK --rev N --definition JSON --ste-reviewed` to replace the definition.
A change to priority alone keeps the current definition.

Use clear English without jargon. Check the title and all fields against the
[ASD-STE100 writing rules and dictionary](https://www.asd-ste100.org/).
Use the same technical term for the same item. Give one instruction per sentence.
Set `--ste-reviewed` only after this check. AO requires this confirmation for agent changes to the title or definition.
AO checks field names, content length and some common placeholders.
It also rejects agent sentences with more than 25 words by a simple count.
These checks cannot verify word meanings, grammar or full compliance.

For a plan
of up to 100 tasks, pass a JSON array as one argument. Use a distinct key
per task. Define parents first. Dependencies can refer to a later key or an
existing task ID. A cycle returns the path and rolls back the whole plan.

```sh
ao task batch '[{"key":"group","title":"Release","summary":true},{"key":"test","parent":"@group","title":"Run Linux tests","ste_reviewed":true,"definition":'"$tests"'}]' --request-id release-6 --json
ao task tree --depth 2 --limit 20 --offset 0 --json
```

The batch result maps keys to project task IDs under `ids`. For a summary's
next page, pass its ID and returned `next_offset` to `tree` using `--offset`.
Expansion stops at 500 descendants per response. Progress counts all executable
descendants, including those outside the current page.

### Split an open task

Use `ao task split TASK JSON --rev N --request-id KEY`. Supply a JSON list in batch
format. Use `-` in place of `JSON` to supply the list on standard input.
Each item is an executable task. Omit `parent`. The split sets it for all items.
Use `after` with task IDs or `@key` references. Use `stacked_on` with an earlier
item's `@key` to add a prerequisite and set the pull request base.
The result returns the original task and a map of subtask keys to IDs.

Use `show` on the parent to read its specification. Use `why` to see unfinished
subtasks or blocked prerequisites. The parent completes after every subtask is done.
Its dependents keep the same prerequisite ID. The subtasks inherit the parent prerequisites.

### Task assessment

Give each new task an assessment. Pass it as one JSON object with `--assessment` on `create` and `edit`, or as `assessment` in a `batch` task.

```sh
ao task create "Change the queue schema" --definition "$def" --ste-reviewed --assessment '{"judgement":"medium","risk":"high","scope":"small","reason":"The change touches a shared contract.","skills":["python","sqlite"],"allowed_agents":["claude-code"]}' --json
```

| Key | Value |
|---|---|
| `judgement` | `low`, `medium` or `high`. How much the task needs choices that are not in the definition. |
| `risk` | `low`, `medium` or `high`. High is for security, data loss, shared contracts and migrations. |
| `scope` | `small`, `medium` or `large`. Large is a signal to split the task. |
| `skills` | Optional list of tags. Use up to 16 tags. A tag has lowercase letters, digits and hyphens. |
| `allowed_agents` | Optional list. An entry is an agent ID, a provider, a model, `provider:model` or a model family. An empty list or `null` means no limit. The queue stores `null`. |
| `reason` | One sentence of up to 25 words. |

- The first assessment of a task needs `judgement`, `risk`, `scope` and `reason`.
- An edit replaces only the keys that you give. `null` removes an optional key.
- A group cannot have an assessment.
- An old task has `assessment: null`. The desktop app shows "Not assessed".
- `create` and `batch` return `suggestions` for a task with `scope: large`. Each suggestion has `task`, `action: "split"` and a `message`.
- `allowed_agents` is a strict rule. `claim` and `next` refuse an agent that is not on the list. The error code is `TASK_AGENT_NOT_ALLOWED`.
- A task with `risk: high` has a reviewer. If you give none, the reviewer is `principal`. Only the principal can select another reviewer. `submit` returns `TASK_REVIEW_REQUIRED` if a high-risk task has no reviewer.
- The review records `review_outcome` and `review_returns` next to the assessment. The outcome is `approved_first`, `returned` or `approved_after_return`.

## Complete, release or review

```sh
ao task submit T-2 --rev 3 --result "Passed" --evidence ci/812 --json
ao task release T-3 --rev 5 --reason "Cannot access fixture" --json
ao task list --state review --reviewer me --json
ao task review T-3 --rev 6 --approve --body "Verified ci/819" --json
ao task review T-3 --rev 6 --return --body "Include the Windows log" --json
```

Submit evidence or release owned work. The Principal can also release work that another agent owns, for example after its session stopped. The desktop sends this release with its planner certificate. The queue records the Principal as the actor, with the reason. Submission completes work immediately
unless the creator specified a reviewer. Only the reviewer or Principal can
approve or return a submission. Return reopens the task for its original owner
and records feedback. Only completion unlocks dependents.

On a return, read `task.feedback` and the `history` array from `ao task show TASK`.
Claim the same task again. Check the current definition and address each request.
In the next submission, identify the new artifact revision and give evidence for each correction.
Submission clears the active request. The previous result and decision stay in history.
See [Review a result](task-workspace.md#review-a-result-and-request-changes) for desktop controls.

## Archive and restore closed work

The principal can archive or restore work in the desktop task pane.
Use `ao task list --archive archived` to see archived tasks, or `--archive all` to see all tasks.
The default list and tree show active tasks. Use `tree --include-archived` to include archived work. Use `show` to inspect any task by ID.

## Queue roles

```sh
ao task role list --json
ao task role request codex-0123456789abcdef planner --reason "I plan the release work." --request-id role-1 --json
```

Each agent in a shared project has the role `worker`, `planner` or
`orchestrator`. The JSON `actor` field gives your own agent ID. Use `role list`
to find the ID of another agent. You can ask for a change for yourself or for
another agent. A request does not change a role. Only the Principal can apply a
role, approve a request or deny it, from the desktop or with these commands:

```sh
ao task role set planner --agent codex-0123456789abcdef --json
ao task role set planner --host pc --session AO_SESSION_ID --json
ao task role approve R-1 --json
ao task role deny R-1 --reason "Keep this agent on worker tasks." --json
```

`--host` and `--session` name a chat that has not used the queue yet. The queue
applies the role when that chat first uses the queue. An agent gets
`TASK_FORBIDDEN` for `set`, `approve` and `deny`. A second pending request for
the same agent gets `ROLE_PENDING`. A decided request gets `ROLE_DECIDED`.

## Discuss a task

```sh
ao task post T-2 --to bob --body "Can you verify the result?" --request-id ask-7 --json
ao task inbox --unread --json
ao task thread T-2 --root M-example --json
ao task reply M-example --body "Verified" --request-id reply-8 --json
ao task ack M-example --json
```

Use the returned message IDs. Each message has one recipient. Replies inherit
the original task and root. Omit `--root` to inspect all discussions on a task.
Reading a thread leaves receipts unchanged. The recipient's inbox marks delivery,
and `ack` marks handling. Unacknowledged messages remain in `inbox --unread`.
Task discussions are separate from legacy team mail. Automatic wakeups and
desktop inspection are tracked in the [backlog](task-implementation-backlog.md).
