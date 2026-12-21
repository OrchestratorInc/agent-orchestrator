# AO documentation

Agent Orchestrator combines a Go daemon and CLI, an Electron desktop, and a Python task runtime. This fork adds shared project queues and a native multi-machine task workspace.

## Use AO

| Guide | Start here when you need |
| --- | --- |
| [Task workspace](task-workspace.md) | Projects, task editing, dependency graph, chats and usage |
| [Native host pilot](native-task-pilot.md) | Existing Windows/Linux deployment, credentials, maintenance and verification |
| [Agent task CLI](task-cli.md) | Agent-side task discovery, claims, mutations, review and messages |
| [Self-hosted remote hosts](self-hosted-remote.md) | General host pairing and upstream remote desktop capabilities |
| [Upstream user manual](../frontend/src/docs/content/index.mdx) | Standard desktop guides, configuration and mobile access |
| [Project team workflow](team-workflow.md) | Earlier mission, planner and supervisor workflow |

## Task architecture and delivery

| Document | Purpose |
| --- | --- |
| [Task-based orchestration](task-based-orchestration.md) | Design and future desktop/agent behavior |
| [Task implementation backlog](task-implementation-backlog.md) | Dependency-ordered roadmap and acceptance criteria |
| [Team authority](team-authority.md) | Planner and agent authority rules |
| [Status](STATUS.md) | Baseline upstream implementation and current feature status |

## Build and extend

| Document | Purpose |
| --- | --- |
| [Development](development.md) | Pinned runtimes, build instructions, tests and debugging |
| [Architecture](architecture.md) | Daemon, session, persistence and event model |
| [Backend code structure](backend-code-structure.md) | Packages, interfaces, services and storage ownership |
| [General CLI reference](cli/README.md) | Daemon control and standard CLI commands |
| [SCM observer](scm-observer.md) | PR state, repository identity and polling |
| [Startup cues](startup-cues.md) | Worktree setup and opening-turn behavior |
| [Stack](stack.md) | Runtime and library choices |
| [Documentation map](documentation-map.md) | Authoritative contracts, generated artifacts, and CI checks |
| [Documentation coverage](documentation-coverage.md) | Release baseline, covered workflows and verification gaps |

## Providers and infrastructure

- [Gemini CLI](gemini-cli.md)
- [Unreal Agent](harnesses/unreal-agent.md)
- [MiMo Code](harnesses/mimo-code.md)
- [DeepSeek Harness](harnesses/deepseek-harness.md)
- [Command Code](harnesses/command-code.md)
- [Stakpak](harnesses/stakpak.md)
- [Cloud project settings](cloud-project-settings.md)
- [Product telemetry](telemetry.md) and [PostHog cost controls](posthog-cost-controls.md)

New project tasks use the shared queue, while native session and PR display states continue to derive from the daemon's persisted facts. See the architecture and task design for their respective boundaries.
