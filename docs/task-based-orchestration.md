# Task-based orchestration across machines

Approved direction · December 12, 2026

This document describes the target experience and design. For the implemented desktop behavior and current limitations, start with the [task workspace guide](task-workspace.md). The [implementation backlog](task-implementation-backlog.md)
tracks individual dependencies and delivery status. The [agent CLI reference](task-cli.md)
describes what the local queue supports today.

## The experience

Open a project and select an agent to chat, or choose **New agent** to start
one on a specific machine. You can discuss an idea before there is any task.
When you're ready to act, ask the agent to create tasks in the conversation,
turn a message into a task yourself, or start a worker from the queue.
The desktop gives you all three paths. The task CLI is for agents only.

Create T-41 to reproduce a Linux bug on `the-closet`, T-42 to test a Windows
fix on the PC, and T-43 to compare the results anywhere. Give T-43 both
prerequisites. Idle agents on the two machines claim T-41 and T-42
independently. Close the desktop. The agents keep working. Open a laptop and
see the same owners, discussions, live sessions and results. Once both tests
finish successfully, an eligible agent can take T-43. If you requested review
on T-43, it comes back to you before any downstream task can start.

**Every unit of work is a task.** A short ask, a plan, implementation and
follow-up can each be tasks. A conversation can create or discuss several
tasks. A task can outlive any session. Group large efforts with a label or
parent task. Parentage helps navigation. Only explicit dependency edges affect
readiness.

New work needs no mission, roster, chief, planning stage or release ceremony.
Planners and orchestrators can break down work, answer questions and review it
using the same CLI as other agents. The queue progresses while they sleep.
An agent can pull eligible work without waiting for a supervisor to assign it.

## Multiple projects in one desktop

Use **Projects** as the first level of navigation. A project appears once,
even if three machines have its checkout. The sidebar shows each project's
running agents and pending reviews. Selecting a project scopes **New agent**,
**Tasks**, **Reviews** and the conversation list to it. Show the project name
in the header and launch form. Show the execution machine on each agent.

For example, Agent Orchestrator and Datashard could both use `the-closet`
and the Windows PC. Each project still has its own queue, agent roster,
conversation history, task discussions, reviews, machine enrollment and memory
binding. The home can be the same machine for both or a different one for each.
If one home goes offline, other reachable projects continue to work.

- Combine the authorized project directories from paired homes. Key each
  entry by its pinned home identity and immutable project ID. Never merge
  entries by folder, display name or repository URL. Link checkouts explicitly.
- Remember the last view, selected agent or task and expanded branches per
  project on each client. Switching projects leaves active runs alone. Opening
  the same project elsewhere retrieves its shared tasks and conversations.
- Include the project identity in links, list queries, caches, subscriptions,
  launch receipts and permissions. A local T-41 in one project can never
  resolve to T-41 in another. A worker pulls from its own queue only. Reject
  cross-project assignments, parents, dependencies and reply targets.
- Aggregate counts only from authorized projects. Selecting a review or
  conversation opens its owning project before allowing any action. If a
  project's connection is stale, label the counts and disable mutations there.

## One project, many machines

| Component | Owns |
| --- | --- |
| Project home, initially `the-closet` for the pilot | One authoritative queue, DAG, enrolled machines, ownership, discussion, evidence, events and session directory. One local `team.sqlite3` per project. |
| Execution host, including the home itself | Local checkout, isolated worktrees, provider login, native sessions, transcripts and runtime supervision. |
| Paired desktop | Host discovery, cached views and user input. Closing a client has no effect on work running on other machines. |
| Datashard | Durable project knowledge under the same binding on each clone. Keep live queue state, locks and conversations out of Git. |

Use an immutable project ID issued by the home. A Principal explicitly links
each host's local checkout to that project. A second clone joins the existing
queue. Identify an execution by project, host, agent, native session and
launch ID. Resolve machine names to stable enrolled host IDs. A rename
preserves eligibility and a replacement machine requires enrollment.

### Connections and identity

1. Run the existing headless AO daemon under each host's service manager.
   Pair each desktop once with each host it controls. Retain a revocable
   device credential per client bound to the expected host identity. Reconnect
   after sleep or restart. Never silently accept a changed host or fall back
   to a local project with the same name.
2. Enroll a worker host separately with the project home. Give its daemon a
   revocable, project-scoped machine credential to register its own runs and
   relay their commands. Give managed agents separate scoped session credentials
   even on the home. Reject missing credentials, obsolete launches and attempts
   to set the caller or execution host via command arguments.
3. Worker daemons initiate authenticated requests to the home. Use the existing
   opt-in authenticated remote listener over a protected connection. Restrict
   worker credentials to dedicated routes before generic app routing. Preserve
   the paired Principal checks on human calls and local-only hooks and controls.
   Keep the primary listener on loopback. Never expose it through a tunnel.
4. Use Tailscale for connectivity. Native agent operations and desktop resume
   require no SSH connection or interactive `tailscale login`. Show separate
   health for network, host identity, AO pairing, enrollment and provider login.

Provisioning on December 13 triggered a Tailscale SSH check. The
[isolated worker pilot](native-task-pilot.md) reconnected without SSH using
mutual TLS. The desktop and provider login paths still need independent checks. [Tailscale SSH check
mode](https://tailscale.com/docs/features/tailscale-ssh) can require periodic
approval. [Device key expiry](https://tailscale.com/docs/features/access-control/key-expiry)
can interrupt connectivity itself. AO can remove SSH from daily work and retain
its pairing across outages. It cannot renew expired network or provider identities.
Preserve access policy while diagnosing the prompt.

## Desktop workflow

### Expandable tasks

Default **Tasks** to a tree. Use the disclosure arrow to expand a branch,
or **Expand all** and **Collapse all** for the whole project. Selecting the
title opens details without toggling the branch. Keep a flat **Ready** view
for eligible work with the path back to each task. Reveal and expand ancestors
when following a link from chat, a review or a blocker. Keep each task in one
place even if several tasks depend on it.

```text
Agent Orchestrator
  ▾ Continue work across devices                 1 of 4 done
    ✓ Capture the reconnect fixture
    ▾ Test reconnects                           0 of 2 done
      ◐ T-41  Reproduce on Linux                Atlas · the-closet
      ◇ T-42  Check the Windows trace           Awaiting review
    ○ T-43  Compare results                     Needs T-41 and T-42
```

**A branch answers “what is included?” The dependency graph answers “what
can start?”** In the example T-41 and T-42 run independently. T-43 waits
because it explicitly depends on both. Approving T-42 increments progress
up both branches. T-43 still waits for T-41. Moving it under another heading
does not change that condition.

I propose these defaults for decomposed work.

- A **summary task** contains subtasks, a brief and a discussion. It can
  contain other summaries. Only executable tasks enter the claim queue.
  This avoids an agent claiming the entire project while others claim its
  pieces. To request final integration or review, add an executable task
  with explicit prerequisites and an optional reviewer.
- **New task** creates a root by default. **Add subtask** preselects a
  parent. To break down existing executable work, create a summary around
  it and keep the original task as a child with its ID, claims, dependencies
  and evidence intact. Never silently convert a running task into a summary.
- Show completed executable descendants divided by total executable
  descendants, counting each once. Pending reviews remain unfinished.
  Show cancellations separately and exclude them from the fraction.
  An empty summary has no progress. Never mark work done by collapsing,
  moving or deleting a branch. Each executable task has its own priority,
  host eligibility, owner, review policy and discussion.
- Keep one nullable parent ID per task, with a same-project foreign key and
  an index on parent and sibling order. Reject self-parenting and moves below
  a descendant. Validate moves under the project write lock with a revision
  check. Keep dependency edges separate. Read the tree in one snapshot and
  compute progress bottom-up. Tree order never changes claim priority.

### Tasks and chat side by side

Keep projects and agents in the sidebar, the task tree in the center and the
selected agent's conversation on the right. Open an agent from the roster or
**Chat with owner** on a task. Browsing another task leaves the conversation
in place. Use **View task** in chat to reveal the agent's current task.

- Keep the left column vertical at every width. Compact its labels as space
  gets tight. Keep projects, workspace controls and agents in that order.
- Drag either divider to resize the sidebar or conversation. The center takes
  the remaining width. Support keyboard arrows, double-click to reset one
  divider and **Reset layout** to reset both. Clamp widths to preserve readable
  controls and remember preferred widths on this client. Keep composer drafts
  and task selection intact throughout. Reuse [useResizable](../frontend/src/renderer/hooks/useResizable.ts)
  and [ResizeHandle](../frontend/src/renderer/components/ResizeHandle.tsx).
- **Expand chat** gives the conversation more space while keeping the tree
  visible. **Restore width** returns to the split. **Hide chat** closes only
  the pane. Reopen it from the agent list. On small screens stack the panes.
- Keep the pane state, selected task, scroll position, filters and expanded
  branches per project on each client. Keep unsent drafts per conversation.
  Switching panes never launches, pauses or retires a process.
- **Filter** combines text or task ID, status, owner including unassigned,
  priority and machine. Match a running task on its actual host and unassigned
  work on any eligible host. Include matching descendants and their ancestors.
  Expand matching paths temporarily. Show matched work counts and preserve
  whole-branch progress. **Clear filters** restores the user's prior tree.
  Desktop filters never change agent eligibility or priority.

### Persistent subscription usage

Keep a compact bar directly under the project header across task, chat, review
and communication views. Give Codex, Claude, Gemini and Muse a stable position.
The selected host determines which provider accounts are displayed. Keep that
selection independent of the active project and execution host. Selecting a
provider reveals the account, measurement source, time window, resets and last
successful refresh. Where multiple accounts exist, let the user select one.

- Prefer a provider-reported quota with its native window and unit. Display
  percent **used** consistently. Never sum the same subscription across hosts
  or add independent quota windows together.
- The host branch's `SidebarUsageSummary` reads Codex and Claude five-hour
  and weekly windows. It has no comparable Gemini quota or Muse invoice
  reading. Reuse its host/account selection and window lookup. Add other
  provider integrations only when their usage and scope can be verified.
- With no provider reading, show an explicit unavailable state. Where AO
  has session telemetry, the fallback can show **AO only · 24h** tokens for
  that harness and host across projects. Never convert tokens into a guessed
  quota percentage or invoice. No reading is different from zero usage.
  Mark stale or offline data and show its timestamp. A failed refresh must
  leave the workspace interactive.

### Inspect agent communication

The current team implementation already has **More → Message log** in
[TeamView](../frontend/src/renderer/components/TeamView.tsx#L488).
[Store._send, pending, acknowledge and snapshot](../backend/internal/service/team/python/aoteam/store.py#L280)
write messages and track delivery and acknowledgement in the project's
`team.sqlite3`. The current snapshot returns the latest 100 messages.
[Service.Hook](../backend/internal/service/team/service.go#L305) handles
lifecycle callbacks and [dispatchProject](../backend/internal/service/team/service.go#L403)
wakes idle sessions. Today's mailbox has a single recipient per message.
Task-linked reply trees and per-recipient receipts are proposed additions.

Keep **Communication** closed by default. Opening it shows a read-only
inspection pane beside the task tree. A task's **Messages** action opens the
same view scoped to the task. An agent's **Messages** action shows what it
sent and received. Return to the same direct chat and draft when finished.

- Group messages by root and show replies in order with the task link, sender,
  recipient, time and status. Filter by participant, task and receipt state.
  Keep automated notices separate from agent messages. Preserve older mail
  without a task link under **Unlinked**. Never infer a link from the subject.
- Expand a message for IDs, reply parent, host at send time and sent, delivered
  and acknowledged times. Show retries or wake failures only when recorded.
  Delivered means the recipient retrieved it. Acknowledged is an explicit
  receipt. Neither implies task completion.
- Use a project-authorized Principal read endpoint with cursor pagination
  and filters. Load bodies on demand. Never call an agent's inbox delivery
  or acknowledgement operation for inspection. Opening the pane must not
  modify receipts, consume a notification or wake anyone. Show only recorded
  messages, never private model reasoning, credentials or unrelated chats.

### Start or find an agent

1. **New agent** opens a composer. Choose an enrolled execution machine, then
   a harness and model from that machine's available options. Show the project,
   checkout and permission settings before launch. Allow an optional name.
2. Choose **Chat** by default. Send the first message to spawn a native agent
   with project context. No work is claimed just by opening a conversation.
   Alternatively choose **Take next ready task** to start a worker or **Start
   on task** from an eligible task to start a dedicated agent. A worker may
   start without a human message. All modes create a saved, chat-capable session.
3. Show the new conversation immediately with a starting indicator. Once the
   host confirms, show its machine, model, current task and activity. Keep
   unavailable hosts visible with a reason. Never silently change the host.
4. Select an existing conversation from the project sidebar on any paired
   desktop. Use **Send** to steer the same agent, **Pause** to suspend work
   safely or **Resume** to continue. Closing a view leaves the process alone.
   Stopping a process retains history and does not silently free a claim.

### Retire an agent

**Pause** keeps the agent in the roster with its claim. **Retire** closes
the native session and moves the agent to **Retired**. Preview affected work
and ask for confirmation. An idle agent can retire immediately. For running
work, choose **Return to queue** or an eligible replacement. Capture a handoff
note and preserve worktree, branch and evidence references. Never delete
uncommitted changes. A different host needs an accessible checkpoint.

1. Authorize the Principal, record an idempotent retirement request and mark
   the agent retiring. Prevent new assignments, claims, launches and wakeups.
   Stop its specific native launch at a safe boundary. If its host is
   unreachable, show **Retirement pending** and retain the claim until the
   host confirms shutdown or the Principal explicitly revokes the lost run.
2. Under the project write lock, check revisions, fence old launches and
   revoke session credentials. Clear reservations and release unfinished work
   or reserve it for the chosen eligible agent. That agent still claims via
   its own CLI. If eligibility changed, ask for another resolution. Record
   the handoff and audit event together. Never mark released tasks done.
3. Preserve submitted reviews with their evidence and original authors.
   Returned work goes back to the queue if its author is retired. Reassign
   outstanding reviewer duties to the Principal or an explicit replacement.
   Keep undelivered mail visible without falsely acknowledging it. Notify the
   Principal about unresolved requests. Exclude retired agents from recipients.
4. Keep history and task links readable in **Retired**. **Restore** returns
   the agent to the roster without reclaiming tasks or reviving old credentials.
   A subsequent resume uses a fresh launch identity.

### From conversation to work

| What you want | Desktop action | Result |
| --- | --- | --- |
| Discuss an idea | Send a normal message | It stays in the saved conversation. No implicit task or automatic execution. |
| Ask an agent to do work | Explain the goal in chat | The agent uses its CLI to create or find a task and claim it before implementation. Show linked tasks beside the conversation. |
| Capture a request yourself | **Create task** on a message or **New task** in the queue | Confirm the brief, priority, allowed hosts, prerequisites and optional reviewer. Link the source message and include only selected context. |
| Give work to a specific agent | **Assign** to an eligible existing agent or **Start on task** | Reserve the task under your identity. The target agent claims it through its CLI. Display the actual owner if another claim won first. |
| Follow a blocker | Open a prerequisite, then **Chat with owner** | Resume that agent's conversation without launching another session. |
| Decide a review | Open **Reviews**, inspect the evidence, then **Approve** or **Return with feedback** | Record a Principal decision and refresh dependent tasks. |

The queue shows priority, owner, host eligibility, activity and blockers across
machines. Keep **Discuss task** (shared thread) separate from **Message agent**
(live provider conversation). All human actions use authenticated desktop
controls. Never ask the user to type commands, select an agent identity to
impersonate, or click a button to run an agent's CLI step.

### Launch and recovery

The desktop requests a launch as the Principal. The home validates the host
and records a unique launch request and conversation ID. For a specific task,
reserve the open task for the new agent in that transaction, checking revision,
readiness and machine eligibility. The execution daemon picks up the request,
starts the provider locally, then registers the native session. Reuse the
request ID at both ends so retrying after a lost reply finds the same launch.
Do not deliver the opening message twice. Preserve the draft on failure.

The worker receives the task reference or a request to find ready work. It
uses its own CLI to claim before making changes. If nothing is ready, show
**Waiting for work** and keep chat available. On confirmed launch failure,
offer **Retry** and **Cancel reservation**. An uncertain outcome requires
checking the host before starting a replacement. Losing the launch response
does not make a task available to someone else.

Reuse the host branch's project chat composer, host-qualified conversation
queries and request deduplication in `Threads.create_chat`. Extend the
directory beyond the project home and support worker launches without a
first message. Keep natural language in chat for the agent to interpret.
Do not use the existing command-pattern matcher for task mutations.

## Agent contract

**Every agent interaction with tasks uses the installed `ao task` CLI.** This
includes planners, reviewers and orchestrators. No direct SQL, HTTP, task MCP
tools, edited task files, legacy `team act` shortcuts or parsing chat text as
commands. Hooks can wake an agent with a hint to run a command. Only an
explicit CLI action from that agent can read its inbox, acknowledge, claim,
post, submit or review on its behalf. Daemons track liveness, deliver
notifications and supervise processes independently.

The CLI talks to the local daemon. It resolves the managed session, forwards
authenticated operations to the project home when remote, and returns the
result. The desktop uses the same service as the Principal. Keep rules in the
service. The CLI requirement defines the supported agent interface. A CLI alone
cannot isolate arbitrary processes running as the same OS user.

### Discovery and action

```sh
ao task list --state open --owner any --json
ao task ready --owner unassigned --json
ao task ready --owner me --json
ao task ready --json
ao task list --state running --owner me --json
ao task show T-43 --json
ao task tree --json
ao task tree T-40 --json
ao task deps T-43 --transitive --json
ao task deps T-41 --reverse --json
ao task why T-43 --json

# Choose one. "next" selects and claims in a single transaction.
ao task claim T-41 --request-id run7-pick1 --json
ao task next --request-id run7-pick2 --json

# Different agents can contribute to the same discussion.
ao task post T-41 --to agent-b --body "Can Windows read this fixture?"
ao task inbox --unread
ao task thread T-41 --root M-8
ao task reply M-8 --body "Yes, both parsers passed."
ao task ack M-8
# Planned once the event cursor is available
ao task watch --after 182 --json

# Submit evidence or explicitly return work to the queue.
ao task submit T-41 --rev 3 --result "Reproduced" --evidence ci/812
ao task release T-42 --rev 5 --reason "Needs a GPU"
```

### Planning and review

Supply each complete JSON definition as shown in the [agent CLI examples](task-cli.md#plan-work).

```sh
ao task create "Continue work across devices" --summary
ao task create "Test reconnects" --summary --parent T-39
ao task create "Reproduce on Linux" --definition "$linux" --ste-reviewed --parent T-40 --priority P0 --hosts the-closet
ao task create "Check Windows" --definition "$windows" --ste-reviewed --parent T-40 --priority P1 --hosts windows-pc
ao task create "Compare results" --definition "$compare" --ste-reviewed --parent T-39 --after T-41,T-42 --hosts any --review principal
ao task move T-43 --parent T-40 --rev 1
ao task edit T-43 --hosts the-closet,windows-pc --priority P0 --rev 2
ao task deps add T-43 T-44 --rev 3
ao task deps remove T-43 T-44 --rev 4
ao task list --state review --reviewer me
ao task review T-43 --approve --rev 7 --body "Both reports match"
ao task review T-43 --return --rev 7 --body "Include the failed case"
```

IDs and revisions are illustrative. Managed agents inherit their project.
Reject mismatched overrides. Support readable output and versioned `--json`
on every command. Return IDs, revisions, priority, owner, host policy,
blockers, evidence references and a cursor. Errors include a stable code,
request ID, current revision when permitted and recovery action. Exit 0 for
success including empty results, 1 for conflicts or service errors, and 2
for usage errors. Empty `next` returns `task: null`. An unreachable home is an
error. CLI retries reuse the original request ID. A new attempt uses a new ID.

### Readiness and placement

- `list --state open` includes blocked and reserved work across all hosts.
  `--owner any` includes other owners. Resolve `me` from the credential.
- `ready` returns open executable work, unassigned or mine, with all prerequisites done,
  authorized for this agent and allowed on its execution host. Narrow with
  `--owner unassigned` or `--owner me`. Resume running work in its linked
  session without claiming it again.
- `why` explains all applicable exclusions, including blockers, current owner
  and machine restrictions. `deps` shows direct prerequisites by default.
- Default to `host_policy = any` for enrolled project hosts. Alternatively
  use `allow` with a nonempty set of enrolled host IDs. A match on any entry
  suffices. Reject unknown hosts and empty lists. An offline host leaves work
  waiting for eligible capacity. Removing the last allowed machine never
  broadens access. Keep the policy visible until edited. Forbid policy changes
  invalidating a running claim until it is released.
- Sort eligible tasks P0 through P3, oldest creation sequence first, then ID.
  Share the predicate between `ready`, `claim`, `next` and the desktop.
  An open reservation permits only its owner. Multiple reservations are fine.
  A managed execution runs one task at a time.

## State and consistency

- **Open → running.** A claim binds one owner and execution. Release clears
  the owner and invalidates the execution.
- **Running → done** on submission with evidence by default. If review was
  requested, **running → review → done**. Return sends it back to open with
  the same owner and feedback. Only the named reviewer or Principal decides.
  A worker cannot drop its own review requirement.
- **Cancelled** is terminal and does not satisfy a dependency. Show affected
  dependents before cancellation. Remove or replace the edge explicitly. Keep
  completed tasks immutable and create follow-ups. Ready and blocked are
  computed, never stored.
- The Principal controls enrollment, authority, cancellation and forced transfer.
  Authorized creators can set review, placement and dependencies on open work.
  Enforce grants in [authority.py](../backend/internal/service/team/python/aoteam/authority.py).
  Audit overrides under the actual actor.

### One project transaction

Extend the Python-owned team database with these logical records.

| Record | Important fields and constraints |
| --- | --- |
| Task | ID, kind (summary or executable), nullable parent, sibling order, brief, acceptance criteria, creation sequence, priority, state, nullable owner, host policy, nullable reviewer, revision, claim generation, result and evidence. |
| Placement | Unique (task, host) rows referencing enrolled hosts. Retain revoked identities as tombstones. |
| Dependency | Unique (task, prerequisite), both in the project, no self edges. Index both directions. |
| Run | Task, generation, host, agent, native session and launch, starting commit, worktree reference and outputs. At most one active run per task. |
| Discussion | Message ID, task, root, reply parent, author, body, sequence and retry key. Per-recipient delivery and acknowledgement rows. |
| Recovery | Monotonic project events, pending notifications and receipts unique by actor and request ID with payload hash and result. |

Store `A depends on B` as `(A,B)`. Insert under the same write lock used for
claims. Reject the edge if following prerequisites from B reaches A. Use a
recursive CTE with deduplication and report the cycle path. Validate batches
atomically. Only edit prerequisites of open tasks. Readiness needs just direct
prerequisites because completion requires them all and stays terminal.
Missing prerequisites fail closed.

For a claim or `next`, use the existing `Store.connect(write=True)` pattern.

1. Start `BEGIN IMMEDIATE`. Validate enrollment and session. Replay a matching
   receipt on retry. Reject a reused key with different arguments.
2. Select the requested task or first eligible candidate. Recheck all conditions
   under the lock, including run capacity. Update conditionally on the observed
   revision and open state. Require one changed row. Increment revision and
   claim generation and insert the run. A losing claimant gets `TASK_TAKEN`.
3. Record the event, notifications and receipt in the same commit. Only then
   may execution begin. A failed start leaves a recoverable claim. A replay
   identifies the original generation and cannot start a second run. Require
   current ownership and generation for subsequent owner writes.

A disconnected agent retains its claim. Show last contact. Never reassign on a
timeout. If the home is down, show stale data, pause workers at safe boundaries
and refuse new claims. On recovery, check the generation before continuing.
The Principal can revoke a lost run, increment its generation, preserve the
branch and reopen the task. Reject stale writes and results. AO cannot undo
external effects by a disconnected process. Require fresh authorization before
publication and use idempotent effects.

### Messages, code and client continuity

Store the canonical task discussion with the work. A reply must reference a
message on the same task and inherit its root. Commit each post once with
recipient notifications and an event. Deliver wakeups at least once, deduplicate
by message ID and leave mail pending until explicit acknowledgement. Receipt,
claim and approval are independent. Replay events after downtime. Notify
eligible idle agents when work becomes ready with bounded fan-out and backoff.

Keep provider chat distinct from task discussion. The home maps tasks to runs.
Any paired client can open the same host-qualified session, fetch the durable
conversation snapshot and follow its event sequence. Recover gaps with a new
snapshot. Use a client-generated send ID and expected conversation position to
prevent duplicate or conflicting turns. A second client sees the pending turn
and can continue after it completes. Layout and unsent drafts stay local.

Switching clients leaves the process, context and working directory in place.
Moving execution starts a new run with the brief, discussion, review feedback,
prerequisite outputs, Datashard context and accessible commit or artifact
references. For cross-host code dependencies, require a resolvable commit or
shared artifact before declaring success. Verify it locally before dependent
work. Never assume a dirty worktree, local path or private provider state is
available elsewhere. If an execution host goes offline, discussion remains
available on the home and live chat waits.

## Implementation recommendation

**Evolve AO in place and replace the mission workflow as a separate task
service.** A complete rewrite would require reproducing working native
session control, provider integration, chat recovery and device pairing
before testing the hardest new requirement, a single claim across machines.
Extending the current assignment path directly also carries a cost. Its
schema requires a mission and a worker at creation, and its permissions and
reviews depend on a supervisor. New work must exist before anyone claims it.

| Boundary | Approach |
| --- | --- |
| Desktop and native hosts | Keep Electron, React, the Go daemon, supervised sessions, worktrees, provider adapters, pairing and conversation transport. Review the separate host branch for reuse. |
| Project workspace | Build a new project view inside the shell. Reuse native chat, account data, resize controls and host-qualified query keys. Keep the existing view available for projects awaiting migration. |
| Orchestration | Build task storage and transitions alongside the legacy mission tables in the Python-owned project store. One service owns claims, readiness, dependencies, discussion and review policy. Expose typed daemon operations to the desktop and agent CLI. |
| Cross-host execution | Add scoped host enrollment, command forwarding, launch receipts and recovery. A paired desktop remains a human client. A worker never inherits those permissions. |

**First pilot.** Start an isolated project behind a per-project switch. Have a
native agent on the PC and another on the-closet race for the same ready task.
Verify a single owner even after retrying a lost response, then open the
winning conversation from another client. Complete the prerequisite and show
the dependent task become ready on the correct machine. Run this before
porting every mission screen. If the pilot uncovers a bottleneck, replace
the affected component behind its service boundary. Leave existing projects
on the old scheduler until their migration tests pass.

## Implementation sequence and exit tests

Baseline `main` at `733c88dec1` requires both a mission and a worker on every
task. The separate `codex/the-closet-host-support` branch at `00cf7c70d5`
contains host-aware project chat and device versus agent checks. Reconcile
those changes and local work before enabling remote access. Preserve its restriction
that remote team requests are paired Principal actions when adding a separate
worker transport.

| Task | After | Implementation and proof |
| --- | --- | --- |
| A · Store and policy | — | Add independent records and transitions in [queue.py](../backend/internal/service/team/python/aoteam/queue.py). Race independent connections, force rollback, try a cycle and test a diamond graph with pending review. |
| B · Agent CLI | A | Extend [team service](../backend/internal/service/team/service.go), [controller](../backend/internal/httpd/controllers/team.go) and [Cobra](../backend/internal/cli/task.go). Generate OpenAPI and TypeScript together when adding typed desktop contracts. Test every operation, JSON conflict and retry through the CLI. Include CLI instructions for queue work. |
| C · Native hosts and chat | — | Integrate host branch pairing, project sidebar and New agent composer. Spawn a chat without a task. Retry the first send after a disconnect and verify one session and one message. Test daemon restart, revocation and two clients continuing that chat without SSH. Reject worker credentials on Principal routes. |
| D · Shared queue | B, C | Relay CLI operations through local daemons. Race agents on the PC and the-closet. Prove one winner, host exclusions, lost-response recovery and rejection of a revoked run. |
| E · Discussion and wakeups | B | Persist threads and receipts. Test replay, duplicate delivery, cross-task reply rejection and waking after the last blocker finishes. |
| F · Desktop and pilot | D, E | Create a task from chat, assign an existing agent, spawn a dedicated worker and start an idle queue worker. Verify reservation conflicts, launch recovery and owner links. Run the opening scenario from two clients through review with no human shell steps. |
| G · Projects and task trees | F | Open two projects sharing a machine with overlapping task IDs. Switch while agents run. Verify isolation, restoring expansion, nested progress, blocked siblings, cycle rejection and unchanged readiness after moving a branch. |
| H · Desktop controls | G | Check both dividers, saved widths, vertical navigation, drafts and selection. Verify host/account switching, missing quota data, nested filters and read-only message inspection. Test retirement with stale claims, offline hosts, pending reviews and queued mail. Restore without reclaiming work. |
| I · Migration | H | Dry-run against a copied database. Compare counts, owners, tree and dependency validity, transcripts and evidence. Cut over per project after reconciliation. |

Keep old projects usable during the pilot. Deterministically map legacy IDs to
new tasks. Import accepted work as done, assigned work as reserved or running
only with a verified run, and pending reviews with original reviewers. Turn
outstanding mission closeout into a task depending on its children. Preserve
draft release restrictions, conversations, mail, audit history and links.
Flag ambiguous ownership. Never auto-release drafts or run both schedulers on
the same work. Freeze writes for the final import, back up the database, verify
idempotence and switch one project flag. Before new writes, rollback can restore
the snapshot. After new writes, freeze and reconcile the event delta first.
