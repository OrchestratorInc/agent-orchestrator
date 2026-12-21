# AO implementation backlog

**Native chat pilot, December 13, 2026.** [PC and the-closet](native-task-pilot.md)
now run Codex and Claude with distinct chat identities on one queue. A live
desktop handoff completed T-10. This covers a preconfigured pair of hosts.
The later pilot adds multiple shared projects, task tree editing, the horizontal dependency graph, and subscription tracking. The original native chat and queue services have also been updated on both machines. General enrollment, recovery after reboot, and multi-client continuity still need acceptance tests. See the [current workspace guide](task-workspace.md).

[Design and end-to-end scenarios](task-based-orchestration.md) · [Local agent CLI](task-cli.md)

Keep AO's native runtime, session management, provider adapters and desktop shell.
Introduce the project queue alongside missions. The first milestone is local work
from a managed session. The second is a two-machine pilot shared by two clients.
Migrate existing work only after the pilot passes.

Each heading is a summary task. Each row is an executable subtask. **Needs** lists
all direct prerequisites, even across headings. A summary adds no dependency.
**Built** means implemented in the current local slice. **Ready** has no unmet
prerequisites. **Waiting** requires every listed predecessor to finish.
These IDs are planning references, independent of any live project's task IDs.

## Two-machine checkpoint · December 13, 2026

The [installed Windows and Linux pilot](native-task-pilot.md) passed the host
race and two complete three-task exercises. A7, A8 and C1 are complete.
C2 and B5 can proceed in parallel with E3. C2 still needs the desktop device
experience and reboot tests. The pilot proves parts of C3 and D1–D5 for
two fixed scripted workers. Those rows track the full native provider path
and remain open. No legacy project has been cut over.

## A. Project task engine

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| A1 | Add project-local task storage beside missions. Create unassigned work without inserting a legacy task. | — | Built |
| A2 | Separate summary parents from execution. Reject hierarchy cycles and move a branch without changing prerequisites. | A1 | Built |
| A3 | Store directed prerequisites, reject cycles atomically and traverse both ways. Prove readiness on a diamond graph. | A2 | Built |
| A4 | Rank eligible work by priority and age. Explain exclusions for owner, capacity, reviewer, unfinished work and allowed machine names. | A3 | Built |
| A5 | Claim a specific task or select and claim atomically. Race 12 connections, replay a lost reply and roll back on audit failure. | A4 | Built |
| A6 | Enforce revisions, release, cancellation and evidence. Require review only on request and preserve the owner on return. | A5 | Built |
| A7 | Add schema upgrades, task briefs, acceptance criteria and linked source material. Reopen an older queue and preserve IDs, revisions and evidence. | A6 | Built |
| A8 | Add atomic batch planning, cycle paths and bounded tree reads with progress. Reject one invalid edge without saving a partial batch. | A7 | Built |

## B. Agent CLI and daemon

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| B1 | Route queue operations through the existing team endpoint. Resolve session and project, derive the local hostname and reject remote calls. | A5 | Built |
| B2 | Add agent commands for planning, tree traversal, filtered lists, readiness, blockers and both dependency directions. Verify daemon requests. | B1 | Built |
| B3 | Add claims, submission, release and review with versioned JSON and retry keys. Verify stale and competing writes fail. | A6, B2 | Built |
| B4 | Teach managed agents the CLI workflow. Reject unmanaged invocations and the generic team action shortcut. | B3 | Built |
| B5 | Add typed client contracts for the desktop, regenerate OpenAPI and TypeScript and test structured recovery guidance against a real daemon. | B4 | Ready |
| B6 | Expose batch creation, paging and event cursors through the CLI. Resume a watch after disconnect without skipping changes. | A8, B5, E3 | Waiting |

## C. Native hosts and conversations

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| C1 | Reconcile the host-support branch with current session changes. Trace the repeated prompt and distinguish network login, AO pairing and provider auth. | — | Built |
| C2 | Persist revocable device pairing and reconnect after reboot without routine interactive login. Surface any expired credential and its issuer. | C1 | Ready |
| C3 | Register one authoritative home per project and stable machine IDs. Verify two projects on one host stay isolated and a removed host stays revoked. | C2 | Waiting |
| C4 | Launch a native agent on a chosen machine without a task. Retry a lost launch acknowledgement and find exactly one session. | C3 | Waiting |
| C5 | Synchronize the conversation directory, transcripts and context references. Continue from another client after closing the first without duplicating the first message. | C4 | Waiting |

## D. One queue across machines

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| D1 | Issue scoped worker credentials tied to project, machine, session and launch. Deny access to Principal actions and reject revoked credentials. | B1, C3 | Waiting |
| D2 | Replace local names with enrolled machine IDs. Flag unknown names for resolution and never widen a restriction on removal. | A7, D1 | Waiting |
| D3 | Persist runs with generation, commit, workspace and owner. Reject stale writes after revocation or restart and retain offline claims. | A6, D1 | Waiting |
| D4 | Relay local CLI calls to the project home. Refuse writes during outages and replay receipts after reconnect without starting a second run. | B3, D2, D3 | Waiting |
| D5 | Race a PC and the-closet for one task. Verify one owner, host exclusions, lost-response recovery, revocation and no divergent queue during an outage. | C4, D4 | Waiting |

## E. Agent communication and wakeups

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| E1 | Persist task-linked messages, reply chains and recipient receipts. Confirm read-only inspection does not mark delivery. | A1 | Built |
| E2 | Add CLI post, reply, thread, inbox and acknowledgement. Retry a post and verify exactly one message. | B2, E1 | Built |
| E3 | Publish durable project events and pending notifications in the task transaction. Replay after a crash and deduplicate delivery. | A6, E2 | Ready |
| E4 | Wake eligible idle agents on the final prerequisite, mail or requested review. Prove a wake never claims work or reads mail for an agent. | D4, E3 | Waiting |

## F. Desktop pilot

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| F1 | Add a per-project pilot switch and a queue view with ownership, blockers, host policy, evidence and optional review. Keep legacy work isolated. | A7, B5 | Waiting |
| F2 | Let the Principal create from chat, edit, cancel, approve and return tasks. Show affected dependents and resolve stale edits before saving. | C5, F1 | Waiting |
| F3 | Reserve work for an existing agent or launch one on demand. Recover failed launches and require the designated agent to claim through the CLI. | C4, D5, F2 | Waiting |
| F4 | Run a two-client pilot with Linux and Windows prerequisites, an unrestricted join task and one requested review. Complete it using the desktop and agent CLI. | B6, E4, F3 | Waiting |

## G. Project navigation and task tree

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| G1 | Build the vertical project and agent column. Switch between projects with overlapping task IDs while agents run and restore each selection. | C5, F1 | Waiting |
| G2 | Add expandable summaries, nested progress, subtree moves and dependency navigation. Verify moving a branch leaves readiness unchanged. | A8, G1 | Waiting |
| G3 | Filter by search, state, owner, priority, host, blockers and review. Keep matching ancestors visible and restore expansion after clearing filters. | G2 | Waiting |

## H. Desktop controls and retirement

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| H1 | Add a collapsible and expandable chat pane, two resizable dividers and persisted widths. Keep the selected task and unsent draft when switching views. | G1 | Waiting |
| H2 | Add the persistent Codex, Claude, Gemini and Muse usage strip. Distinguish unavailable and stale data, deduplicate accounts and show reset times when known. | G1 | Waiting |
| H3 | Add an optional read-only discussion inspector with task, thread, actor and delivery filters. Compare receipts before and after inspection. | E2, G2 | Waiting |
| H4 | Implement pause, retirement and restore. Fence active runs, resolve reservations and reviews, preserve handoff history and test offline retirement without silent reassignment. | D5, E4, F3 | Waiting |
| H5 | Exercise retirement and restoration from the desktop. Verify pending states, outstanding mail, archived chats and no restoration of expired credentials or claims. | H1, H3, H4 | Waiting |

## I. Migration and rollout

| ID | Deliverable and acceptance check | Needs | State |
| --- | --- | --- | --- |
| I1 | Dry-run a deterministic import on a database copy. Map missions, tasks, reviews and closeout dependencies, preserve draft restrictions and report ambiguous owners. | A8, D3, F1 | Waiting |
| I2 | Rehearse freeze, backup, repeat import, reconciliation and rollback. Compare counts, links, conversations, evidence and audit history before enabling writes. | F4, I1 | Waiting |
| I3 | Cut over one project at a time after sign-off. Confirm exactly one scheduler, test recovery after new writes and preserve legacy read access. | G3, H2, H5, I2 | Waiting |
