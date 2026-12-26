# Using the AO task workspace

This guide covers the task-based desktop in the enrolled Windows and Linux native pilot. For initial setup and host credentials, see [Native host pilot](native-task-pilot.md). The [task design](task-based-orchestration.md) describes the longer-term experience.

## Projects

A project represents a repository and its shared work queue. Each machine can have a different local checkout path for the same project.

- Use **+** beside **Projects** to name a project and select a Git checkout on the PC, the-closet, or both.
- Choose the same repository on both machines. AO registers the checkouts under one project ID. It does not synchronize changes between them.
- Select a project in the sidebar. Its Tasks tab opens, and the sidebar shows its agents. Task numbers are scoped to that project.
- If only one host is registered, use the sidebar's **Connect** action to add the other checkout. A failed registration can be retried from the same dialog.

The initial **Shared tasks** project remains available for the original pilot work.

## Panes and tabs

The main area is a set of panes. Each pane has a row of tabs and shows one tab at a time.

| Tab | What it shows |
| --- | --- |
| Tasks | The task tree of one project |
| Memory | The Datashard memory of one project. It is read-only. |
| Chat | One agent. The tab shows the agent name, the project and the role. The pane header shows the machine (PC or the-closet). |
| New agent | The form that starts an agent |

- Select a project or an agent. If its tab is open, AO shows that tab. If not, AO opens the tab in the focused pane. No other pane changes.
- The focused pane is the last pane that you used. Its active tab has a blue line.
- Use **Split right** or **Split down** in the pane header to make a new empty pane. The new pane gets the focus, so your next selection opens there.
- Drag the divider between two panes to change their size.
- Select **×** on a tab to close it. When the last tab in a pane closes, the pane closes and the panes next to it fill the space.
- AO saves the panes on this device and restores them when it starts. AO removes tabs for projects and agents that do not exist now. A chat on the-closet stays until the-closet sends its list of agents.
- The address follows the active tab of the focused pane. A link or a notification to an agent opens its chat with the same rule.

The role on a Chat tab comes from the task queue. If the queue has no role for the agent, AO shows the session kind: Worker or Orchestrator.

## Read project memory

Select the book button beside a project in the sidebar to open its **Memory** tab. Each tab shows one project. The Shared tasks project has no memory tab.

- The list shows the title, kind, status, confidence and review date of each page. By default it shows pages that are active or disputed.
- Enter text and select **Search** to search the pages. Use **Scope** to show one scope, for example `project/team`. Use **Status** to show draft, superseded or archived pages, or **Any status** to show all pages.
- Select a page to read it. The reader shows the page text as plain text and lists the pages that are related to it. Select a related page to open it in the same tab. Select **Back** to return to the previous page and then to the list. A long page loads more text when you select **Show more**.
- The tab reads from the PC. If the project is only on the-closet, it reads from the-closet.
- If the project has no `.datashard.json` binding, the tab says so.
- The daemon reads memory with the team Python runtime. Set `AO_TEAM_PYTHON` to Python 3.11 or newer. With an older Python, the tab shows "Team orchestration requires Python 3.11 or newer".
- The tab reads the memory root that Datashard resolves: `DATASHARD_MEMORY_ROOT`, then the binding, then `~/.datashard-memory`.

The Memory tab cannot change memory. It has no write action, and the daemon route behind it (`GET /api/v1/projects/{projectId}/memory`) allows only the Datashard operations that read: browse, read and related. Agents continue to write memory through the team operations.

## Agent list

The agent list shows the agents of all shared projects on PC and on the-closet. It does not depend on the project that you selected. It includes orchestrator sessions.

The list has two levels. The first level is the project. The second level is the role: Planner, Orchestrator, Chief, Worker, Thread, then Other. A role group shows only if it has agents. The role comes from the task queue. If the queue has no role for the agent, AO uses the session kind.

Select the name of a project or of a role to show or hide its agents. AO saves this state on this device. Select an agent to show its Chat tab, as described in [Panes](#panes-and-tabs).

AO does not support manual agent groups. AO deletes the group data that an earlier version saved on this device.

## Plan a task

Select **New task** in the task pane. Choose **Task** for work an agent can claim or **Group** for a collection of subtasks.

| Field | Meaning |
| --- | --- |
| Title | A short name for the task |
| Task type | Execution for a result or Discovery for an answer |
| Require my review | Stop after submission until you approve the result or request changes |
| Priority | P0 is the highest priority, followed by P1, P2 and P3 |
| Allowed machines | Any enrolled machine or an explicit set of hosts for claims |
| Parent group | Where the item appears in the task hierarchy |
| Depends on | Tasks that must finish before this task is ready |

Use the plus button on a group to create a child. Use the pencil on an open task to edit it. You can revise agent-created open tasks too. An agent with the Planner role can also change any open task (see [Agent roles](#agent-roles)). Moving a task or changing its prerequisites in the editor takes effect immediately. Revision checks detect concurrent edits.

Use the search box and state filter to narrow the tree. Groups display completion counts and can be expanded to reveal their children.

## Split a task

1. Find an open task that has never had an owner.
2. Select **Split** beside the task in the tree. In **Dependencies**, select the task and then **Split into subtasks**.
3. Give each subtask one result and a check for that result.
4. Use **Wait for subtasks** to set the order. Add a final subtask that checks the parent acceptance criteria.
5. Select **Save split**. The tree shows the same parent ID and the progress of its subtasks.

The parent keeps its title, specification and dependency links. Its subtasks also wait for its prerequisites.
Agents claim the subtasks. The parent is done when all its subtasks are done.
Tasks that wait for the parent keep waiting until then. Only the principal can cancel the parent.
Cancellation keeps the subtasks in their current state. A cancelled parent continues to block its dependents.

Select the parent in **Dependencies**, then select **Show subtasks** to see their links.
You can split a subtask up to three levels, including the original task.
The principal, the task creator and planners can split eligible tasks.

Use a separate pull request for each implementation subtask. The default base is `main`.
Select an earlier subtask under **Pull request base** to use its branch as the base.
The later subtask waits for that earlier subtask.

## Write the task definition

Use one task for one result or one question. Use a group to keep related tasks together.
The principal can complete the form. A planning agent can supply the same fields through the [task CLI](task-cli.md#plan-work).
Each task has a limit of 12,000 characters for all sections together.

| Execution | What to write |
| --- | --- |
| Objective | State what must change, who needs the change and why. Identify what the evidence does not show. |
| Inputs | Link the applicable revisions, specifications or previous tasks. |
| Implementation | Give the agreed behavior, limits and sequence. Explain the reasons for important choices. Let the owner select routine methods. |
| Deliverables | Name the result and tell the reviewer where to inspect it. |
| Verification | Give the expected observation. Explain how to detect an incorrect pass. Identify the tests that belong to later work. |

| Discovery | What to write |
| --- | --- |
| Question | Ask one question. If applicable, name the decision or person that needs the answer. |
| Background | Give the input and the observed result. Link the evidence. Identify the uncertainty. |
| Hypothesis | Give a possible explanation. Leave this field empty if you have no hypothesis. |
| Method | Specify what to change, what to keep constant and which comparison can distinguish the possible answers. |
| Expected output | Specify the answer, evidence, limits and effect on the next decision. Say when to stop for a decision. |

Existing tasks keep their original instructions. To change an old task in the form, complete its definition.
You can still inspect the original instructions after the change.

## Review a result and request changes

1. Select **Require my review** when you create the task. You can also add this requirement to an open task without a reviewer.
2. In the task tree, select the **review** filter. Select **Review** on the task.
3. Compare the result and evidence with the definition. Check the artifact revision.
4. Enter **Review notes**. Select **Approve** to complete the task. Select **Request changes** to return it to its owner.

For example, write “The report gives a total of 12 tests. It does not show which tests ran.
Add the test names and results. Check that each of the 12 names occurs once.”

A return keeps the task ID, owner and definition. The task opens again.
The owner must claim it again and submit new evidence. Tasks that depend on it must wait for approval.

Expand the task to see **Requested changes**. Open **Task history** to compare definitions, submissions and decisions.
Each entry includes the author, time and task revision. Revision numbers can skip because claims also change the task revision.
History starts with the update that added this feature. AO cannot restore results that earlier versions replaced.

Use review notes for a correction to the agreed result. If the requirement changes, edit the definition while the task is open.
If the request adds an independent result, create a separate task. Add a dependency only if one result requires the other.
Keep the decision in the task record, even if you discuss it in chat.

## Assess a task

Each new task has an assessment. A planner agent sets it. You can change any attribute.
Select **Edit** on a task. Change the **Assessment** group. Save the task.

- **Judgement** and **Risk** are `low`, `medium` or `high`. **Scope** is `small`, `medium` or `large`.
- A large scope means that the task must be split. AO shows a note and suggests a split when the task is created.
- A high risk needs your review. If you give no other reviewer, you review the task.
- **Skills** are tags. **Allowed agents** is an optional strict list. Only an agent on the list can claim the task. An empty list allows every agent. The details show **Not set**.
- **Reason** is one sentence.
- A task that was made before this feature shows **Not assessed**. Set all of judgement, risk, scope and reason to add an assessment.
- The task details show **Review outcome**: approved first time, returned, or approved after a return.

## Archive tasks

Select **Archive** on a completed or cancelled task. You can archive a group when all its tasks are completed or cancelled.
Select **Archived tasks** in the task filter to see archived items and select **Restore** to return them to the active view.
Archiving a group includes its subtasks. Restore the group to restore its subtasks.
AO retains results, history and dependency links. A completed prerequisite still satisfies its dependents after you archive it.

## Release a claim

Sometimes the session that claimed a task stops, and the task stays claimed. Only you can release such a claim from the desktop. An agent can release only a task that it owns.

1. Select **Release** on a running task, or on a task in **Stranded claims**. AO shows **Stranded claims** above the task list when the session of the owner stopped.
2. Enter a reason. For a stranded claim, AO suggests one.
3. Select **Release**. The task opens again, and any agent can claim it.

AO records each release as a queue event with the actor, the reason and the time. AO does not show a claim as stranded when it cannot read the machine of the owner, for example when the-closet is offline.

## Understand readiness

The dependency graph and the hierarchy describe different relationships.

Consider a group called Validate release with three executable tasks:

```mermaid
flowchart LR
    A["T-2 · Run Linux tests"] --> C["T-4 · Compare results"]
    B["T-3 · Run Windows tests"] --> C
```

The Linux task is restricted to the-closet and the Windows task to the PC. Both can be ready at once. The results task can be claimed on either permitted machine after both tests finish.

Select **Dependencies** to see this graph from left to right. A shared prerequisite appears once and arrows point toward its dependents. Click a card to highlight its direct links and inspect prerequisite IDs. The graph respects the current filters, and the card lists the prerequisites even when their cards are filtered out. Use the zoom controls or scroll to explore longer graphs.

Only completed prerequisites unlock dependents. Cancelled prerequisites stay blocking until the dependency is changed. A task claim is atomic and one agent can hold one running task at a time.

## Chat with agents

Select **New agent** in the task pane or beside the agent list. Choose PC or the-closet under the composer and pick Codex or Claude Code. Send a message to launch the session.

Muse and Agy chat sessions can also use the queue. Open the session as a chat, not as a terminal. A terminal session has no queue identity. The queue accepts a session only if its project, its session record and its harness (Claude Code, Codex, Muse or Agy) match. Any other harness gets a `TASK_FORBIDDEN` error. A Muse chat starts `muse acp` (Agent Client Protocol) and receives the queue instructions and the `task_cli` tool at start. To run Muse at a given effort, set the effort to `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or `ultra`. If you set no effort, Muse uses `high`. The model list includes `muse-spark-1.3` and `muse-ember-1.1`.

You can brainstorm before assigning any work. When ready, ask the agent to create tasks or find ready work in the shared queue. For example:

> Check the tasks you're eligible to claim. Take the highest-priority ready task, run the requested checks, then submit your result with evidence.

The managed session receives its own authenticated queue identity and uses the [task CLI](task-cli.md). Claiming belongs to the agent. Asking an agent to plan work does not itself claim a task.

## Follow a task's pull requests

Put `Task: T-N` on its own line in the pull request description. Replace T-N with
the task ID. When a session opens or claims a pull request, its daemon links
the pull request to the task that the session owned at that time.

The task tree shows the repository, pull request number, state, and CI state.
Select a pull request to open it. A split parent includes the pull requests of its
subtasks. In the session or pull request view, select the task ID and title to open the task.
The desktop shows an unknown state until the daemon has observed the pull request.

The task owner, the principal and planners can add or remove a link with
`ao task link-pr TASK URL` and `ao task unlink-pr TASK URL`.
Use `ao task submit TASK --rev N --result TEXT --pr URL` to add a link during submission.
Submission includes the task's linked pull requests in the evidence.
When a pull request merges, the link shows the new state. The task keeps its current state.

Click an existing conversation in the sidebar to return to the same native session on its original host. The chat opens as a tab. See [Panes and tabs](#panes-and-tabs) to show tasks and chats side by side.

## Agent roles

Each agent in a shared project has one queue role: **Worker**, **Planner** or **Orchestrator**. New agents and agents that existed before roles are workers. The agent list puts the agent in the group of its role.

| Role | Queue permissions |
| --- | --- |
| Worker | Create tasks, claim and submit work, and edit, move or change dependencies of open tasks that it created. |
| Planner | The worker permissions, and edit, move and change dependencies of all open tasks, also tasks that you or other agents created. |
| Orchestrator | The worker permissions. The orchestrator instructions tell the agent to monitor task states, blockers and messages and to coordinate through task messages. |

Only you can archive, restore or cancel a task, release a task that another agent owns, or review a task that requests your review. A planner cannot do these actions.

To choose the role of a new agent, use the role list under the composer before you send the first message. Worker is the default. To change the role of an agent, open the agent menu (**…**) in the agent list and select a role. The change applies immediately. If the agent has not used the queue yet, the queue keeps the role and applies it when the agent first uses the queue.

An agent can ask for a role change for itself or for another agent in the same project with `ao task role request AGENT ROLE --reason TEXT`. A request does not change the role. Pending requests show under **Role requests** above the agent list. Select **Approve** to apply the role or **Deny** to keep the current role. An agent cannot set, approve or deny a role.

The queue records each request, approval, denial and direct change as an event with the actor and the time. `ao task role list --json` shows the roles, the last 50 requests and the roles that wait for an agent to use the queue.

When you change the role of a chat, AO sends the new queue instructions to that chat. AO checks the roles each 15 seconds. If the chat is busy, AO sends the instructions when the chat is idle. The message replaces the queue instructions that the chat got at start.

## What an agent gets at start

When a Claude Code, Codex, Muse or Agy chat starts in a shared project, AO asks the queue home for the queue context of that chat. The start instructions contain:

- The queue identity, the role and the supervisor of the agent.
- The instructions for that role.
- A table of the queue actions, the `ao task` commands and the permission of the role for each action.
- The task format of the running queue: the definition types and sections, the limits, the create fields and the batch JSON format. The queue home makes this text from its own validation code, so the text agrees with the queue that checks the commands.
- The Datashard memory namespace of the project and the path of its memory policy.

The start text is short. The agent runs `ao task guide --json` for the full reference: the field instructions, a batch example, the error codes and the instructions of all roles. See [Read your queue context](task-cli.md#read-your-queue-context).

If the queue home does not answer at start, the chat gets a short text that tells it to run `ao task guide --json` before it uses the queue.

### Queue version warning

Each queue response gives the queue contract of the queue home. A response without a contract comes from contract 1. When the contract of the queue home is different from the contract of this desktop, AO shows a warning above the agent list. The chat also gets a warning in its start instructions. Then some commands or task fields in the instructions can fail. Install the same AO version on all machines to remove the warning.

### Project memory

The repository contains `.datashard.json`. This file names the Datashard namespace of the project. It contains no machine path and no credentials. Each machine finds its memory root in `DATASHARD_MEMORY_ROOT`.

At start, AO makes sure that the chat worktree has the same binding as the project checkout. If the worktree has no binding, AO copies it from the checkout. If the two bindings name different namespaces, AO does not change the worktree, and the start instructions tell the agent to tell you. The start instructions give the path of `projects/<namespace>/POLICY.md` in the memory root. If `DATASHARD_MEMORY_ROOT` is not set on the machine, the instructions say so.

## Monitor work and usage

Task states show whether work is open, running, in review, done or cancelled. Review is optional and a reviewer can approve or return a submission. Agent messages are stored with the project queue and can be inspected through task threads and inbox commands by an authorized agent. A dedicated human-facing message inspector and simplified agent retirement controls remain part of the [roadmap](task-implementation-backlog.md).

The usage section shows five-hour and weekly percentages used where each provider reports those readings. Choose **All hosts** for combined Claude and Codex account readings or filter by host. Matching accounts use the latest available reading. Gemini uses the signed-in Antigravity CLI on the PC, and Muse is an estimate of current-month local session token cost. See [Subscription usage](native-task-pilot.md#subscription-usage) for exclusions and reading freshness.

The appearance follows AO's saved theme. Builds containing the [pilot appearance update](https://github.com/georgeyhere/agent-orchestrator/pull/20) also expose the Light, Dark and System selector at the bottom of the project sidebar.

## Current scope

The pilot has been verified with native Codex and Claude chats on a pre-enrolled Windows PC and Linux server, including cross-host task handoff and project isolation tests. Checkouts, files and provider chat runtimes remain on their original machines. Generalized host enrollment, provider transcript migration, and multi-client recovery after reboot still require wider acceptance testing.

For operations and recovery, open [Native host pilot](native-task-pilot.md).
