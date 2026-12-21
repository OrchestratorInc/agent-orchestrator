# Using the AO task workspace

This guide covers the task-based desktop in the enrolled Windows and Linux native pilot. For initial setup and host credentials, see [Native host pilot](native-task-pilot.md). The [task design](task-based-orchestration.md) describes the longer-term experience.

## Projects

A project represents a repository and its shared work queue. Each machine can have a different local checkout path for the same project.

- Use **+** beside **Projects** to name a project and select a Git checkout on the PC, the-closet, or both.
- Choose the same repository on both machines. AO registers the checkouts under one project ID. It does not synchronize changes between them.
- Select a project in the sidebar. Its tasks and agents appear together, and task numbers are scoped to that project.
- If only one host is registered, use the sidebar's **Connect** action to add the other checkout. A failed registration can be retried from the same dialog.

The initial **Shared tasks** project remains available for the original pilot work.

## Plan a task

Select **New task** in the task pane. Choose **Task** for work an agent can claim or **Group** for a collection of subtasks.

| Field | Meaning |
| --- | --- |
| Title and description | What needs to be done and the instructions the agent should follow |
| Priority | P0 is the highest priority, followed by P1, P2 and P3 |
| Allowed machines | Any enrolled machine or an explicit set of hosts for claims |
| Parent group | Where the item appears in the task hierarchy |
| Depends on | Tasks that must finish before this task is ready |

Use the plus button on a group to create a child. Use the pencil on an open task to edit it. An enrolled desktop planner can revise agent-created open tasks too. Moving a task or changing its prerequisites in the editor takes effect immediately. Revision checks detect concurrent edits.

Use the search box and state filter to narrow the tree. Groups display completion counts and can be expanded to reveal their children.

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

You can brainstorm before assigning any work. When ready, ask the agent to create tasks or find ready work in the shared queue. For example:

> Check the tasks you're eligible to claim. Take the highest-priority ready task, run the requested checks, then submit your result with evidence.

The managed session receives its own authenticated queue identity and uses the [task CLI](task-cli.md). Claiming belongs to the agent. Asking an agent to plan work does not itself claim a task.

Click an existing conversation in the sidebar to return to the same native session on its original host. Resize the task and chat panes with the divider, expand chat for more space, or close the pane to return to the tasks.

## Monitor work and usage

Task states show whether work is open, running, in review, done or cancelled. Review is optional and a reviewer can approve or return a submission. Agent messages are stored with the project queue and can be inspected through task threads and inbox commands by an authorized agent. A dedicated human-facing message inspector and simplified agent retirement controls remain part of the [roadmap](task-implementation-backlog.md).

The usage section shows five-hour and weekly percentages used where each provider reports those readings. Choose **All hosts** for combined Claude and Codex account readings or filter by host. Matching accounts use the latest available reading. Gemini uses the signed-in Antigravity CLI on the PC, and Muse is an estimate of current-month local session token cost. See [Subscription usage](native-task-pilot.md#subscription-usage) for exclusions and reading freshness.

The appearance follows AO's saved theme. Builds containing the [pilot appearance update](https://github.com/georgeyhere/agent-orchestrator/pull/20) also expose the Light, Dark and System selector at the bottom of the project sidebar.

## Current scope

The pilot has been verified with native Codex and Claude chats on a pre-enrolled Windows PC and Linux server, including cross-host task handoff and project isolation tests. Checkouts, files and provider chat runtimes remain on their original machines. Generalized host enrollment, provider transcript migration, and multi-client recovery after reboot still require wider acceptance testing.

For operations and recovery, open [Native host pilot](native-task-pilot.md).
