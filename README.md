# Agent Orchestrator (AO)

Agent Orchestrator is a desktop workspace for coordinating coding agents across projects and machines. This fork of [Orchestrator.inc](https://github.com/OrchestratorInc/agent-orchestrator) introduces a task-based orchestration model with shared project queues, native agent sessions, and a desktop interface for planning and talking to agents.

## What AO does

- **Projects and tasks.** Each project has one shared queue across its registered machines. Organize work into expandable task groups and individual tasks, assign priorities from P0 to P3, and restrict which machines may claim each task.
- **Dependency-driven execution.** A directed acyclic graph determines which work is ready. Agents can inspect prerequisites, claim work atomically, submit evidence, and request review when needed.
- **Native agents.** Start Codex or Claude Code on an enrolled Windows PC or Linux server. Continue an existing conversation from the desktop on its original host.
- **Agent communication.** Tasks have threaded messages in the shared queue. Agents interact with tasks through `ao task`, including claiming, checking dependencies, and exchanging messages.
- **Desktop workspace.** Switch between projects, filter the task tree, explore the horizontal dependency graph, edit open tasks, and chat in an expandable, resizable pane.
- **Subscription tracking.** The sidebar shows available five-hour and weekly usage for Claude, Codex and Gemini, plus estimated monthly Muse API spend.

The native task pilot currently supports the registered Windows and Linux pair. Claude and Codex use the shared queue. Gemini and Muse usage readings on the PC are separate from native queue support. The broader upstream desktop and its provider adapters remain available.

## Get started

The current task workspace is available through the enrolled native pilot. For an existing installation:

1. Launch **AO Desktop** from the desktop shortcut or the pilot installation directory.
2. Under **Projects**, select an existing project or use **+** to register a repository. Enter the checkout path on one machine or both machines to share its task queue.
3. Use **New task** to define work. Choose a group for parent tasks, set priority and machine eligibility, and add prerequisites for executable tasks.
4. Select **New agent** and choose the machine and provider in the chat pane. Discuss the work or ask the agent to find and claim a ready task.
5. Select **Dependencies** to inspect how tasks block one another, or **Task tree** for the parent-child hierarchy. Reopen a chat from the project's agent list to continue it.

For initial host enrollment, authentication, build and maintenance, see the [native pilot guide](docs/native-task-pilot.md). The upstream install packages and [product documentation](https://docs.orchestrator.inc) cover the standard desktop. They may not contain this fork's task workspace.

## How it works

```mermaid
flowchart LR
    D[AO Desktop] --> Q[Shared project queue]
    D --> W[Windows daemon]
    D --> L[Linux daemon]
    W --> A[Native Codex or Claude]
    L --> B[Native Codex or Claude]
    A -->|ao task| W
    B -->|ao task| L
    W --> Q
    L --> Q
```

The queue is authoritative for task state, ownership, dependencies and task discussions. Each machine runs its own agents and keeps its own checkout, worktrees, provider credentials and chat history. The pilot uses saved desktop pairing and certificate-authenticated queue access over Tailscale. Routine operation does not require an SSH login.

Tasks move through open, running, optional review, and completion. A task becomes ready when its prerequisites are complete and an eligible agent can claim it. An agent can also release owned work, and a designated reviewer may approve or return a submission.

The human operator uses the desktop to plan and chat. Agents use the project-scoped task CLI, with the daemon deriving their identity and host from their authenticated session. For example, an agent can run:

```sh
ao task list --state running --owner me --json
ao task ready --json
ao task why T-3 --json
ao task deps T-3 --transitive --json
```

See the [agent task CLI](docs/task-cli.md) for claims, planning, submissions and threaded messages.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Using the task workspace](docs/task-workspace.md) | Projects, tasks, dependencies, agent chats and usage |
| [Native host pilot](docs/native-task-pilot.md) | Windows and Linux setup, enrollment, maintenance and troubleshooting |
| [Agent task CLI](docs/task-cli.md) | Command reference and the agent contract |
| [Task architecture and design](docs/task-based-orchestration.md) | Target experience, security, consistency and planned capabilities |
| [Implementation backlog](docs/task-implementation-backlog.md) | Delivery sequence and outstanding work |
| [Documentation index](docs/README.md) | All guides, backend architecture, provider setup and development |

## Develop AO

The desktop is Electron and TypeScript, the daemon and CLI are Go, and the task runtime is Python backed by SQLite. Start with the [development guide](docs/development.md) for pinned versions, dependency installation, native tooling and full test instructions.

```sh
git clone https://github.com/georgeyhere/agent-orchestrator.git
cd agent-orchestrator
```

Use the development guide to build both the daemon and desktop. Native pilot setup additionally requires Python 3.11+, Git, the relevant agent CLIs, and a connected tailnet.

See [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for repository conventions.

## Upstream and license

The fork builds on the upstream [Orchestrator.inc](https://github.com/OrchestratorInc/agent-orchestrator) project, including its desktop shell, agent harnesses, Git worktree management, session handling and PR/CI integrations. The earlier [mission and project team workflow](docs/team-workflow.md) is also documented.

Agent Orchestrator is available under the [Apache License 2.0](LICENSE).
