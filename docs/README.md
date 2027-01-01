# Agent Orchestrator docs

Agent Orchestrator runs as a long-running Go backend daemon
(`backend/`) plus an Electron + TypeScript frontend (`frontend/`). The backend
supervises coding-agent sessions and exposes daemon control, project/session
state, terminal streaming, and CDC/event infrastructure.

Start with [architecture.md](architecture.md) for the current backend model and
[cli/README.md](cli/README.md) for the CLI surface.

Coding agents start at [AGENTS.md](../AGENTS.md): repo map, checks and hard rules.

## Reference docs

| Doc                                                    | What it covers                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [documentation-map.md](documentation-map.md)           | Human-facing docs vs the machine-readable contract layer, source of truth per concern, and the CI gates that hold it. |
| [documentation-coverage.md](documentation-coverage.md) | Stable-release baseline, covered user paths, and hands-on verification still needed. |
| [Public manual sources](../frontend/src/docs/content/index.mdx) | Existing user guides, configuration, capability catalog, CLI reference, and mobile access pages. |
| [architecture.md](architecture.md)                     | Current backend model, package layout, status derivation, persistence/CDC, and load-bearing rules.                    |
| [scm-observer.md](scm-observer.md)                     | SCM subsystem: polling pipeline, durable-state invariants, PR identity model, and the rename/transfer design.         |
| [backend-code-structure.md](backend-code-structure.md) | Package ownership rules for the Go backend: domain, services, ports, adapters, storage, HTTP, CLI, and daemon wiring. |
| [cli/README.md](cli/README.md)                         | CLI commands and daemon control surface.                                                                              |
| [self-hosted-remote.md](self-hosted-remote.md)         | Set up a VM as a remote host and link it to an AO account (by hand or as an agent over SSH), client workflow, security boundary, and current limits. |
| [bots-retirement.md](bots-retirement.md)               | How bots continue in Orchestrator V2, what the upgrade removes from standalone bots, what to save first, and how to recreate one as a project. |
| [development.md](development.md)                       | Prerequisites, build steps, running tests, and troubleshooting for local development.                                 |
| [daemon-environment.md](daemon-environment.md)         | How the desktop app resolves the login-shell environment for the daemon it starts. |
| [adr/](adr/)                                           | Decision records: why a boundary exists. |
| [harness-version-refresh.md](harness-version-refresh.md) | Moving idle terminals to a newly installed agent CLI version, and which adapters support it. |
| [performance/file-viewer.md](performance/file-viewer.md) | File viewer performance contract. |
| [cloud-project-settings.md](cloud-project-settings.md) | Cloud project settings in the desktop app. |
| [stay-awake-physical-tests.md](stay-awake-physical-tests.md) | Manual acceptance tests for Stay Awake on real Macs. |
| [onboarding-recovery-testing.md](onboarding-recovery-testing.md) | How to test clone onboarding recovery. |
| [../frontend/README.md](../frontend/README.md) | Desktop app: setup, previews, checks and common problems. |
| [../DESIGN.md](../DESIGN.md) | Design rules for the desktop app. Details for the sidebar, board, dialogs, notifications and chat are in [design/](design/). |
| [../frontend/docs/desktop-release.md](../frontend/docs/desktop-release.md) | Who releases the desktop app, and how the files are checked. |
| [../frontend/docs/local-logs.md](../frontend/docs/local-logs.md) | Logs for crashes, exits and failed updates. |
| [../frontend/docs/mac-repair-installer.md](../frontend/docs/mac-repair-installer.md) | Repair installer for Macs that can't update. |
| [harnesses/acp-bindings.md](harnesses/acp-bindings.md) | Every ACP Chat binding: launch shape, permission mapping and limits. |
| [gemini-cli.md](gemini-cli.md)                         | Gemini CLI setup, permission mapping, and current limits. |
| [harnesses/unreal-agent.md](harnesses/unreal-agent.md) | Built-in Unreal Agent Chat setup, provider environment, persistence, and current limits.                              |
| [harnesses/mimo-code.md](harnesses/mimo-code.md)       | MiMo Code TUI setup, permissions, activity hooks, exact restore, and current limits.                                 |
| [harnesses/deepseek-harness.md](harnesses/deepseek-harness.md) | DeepSeek Harness Chat over ACP, headless task mode, credentials, and current limits.                        |
| [harnesses/command-code.md](harnesses/command-code.md)   | Command Code TUI setup, activity hooks, Chat over `cmd acp`, exact restore, and current limits.                 |
| [harnesses/mastra-code.md](harnesses/mastra-code.md)     | Mastra Code TUI setup, isolated profile, login, direct model IDs, exact restore, and current limits.             |
| [harnesses/stakpak.md](harnesses/stakpak.md)             | Stakpak Agent TUI setup, screen-read activity, permissions, exact restore, and current limits.                  |
| [harnesses/perplexity.md](harnesses/perplexity.md)       | Perplexity CLI TUI and Chat setup, standing instructions, exact restore, stop behavior, and current limits.      |
| [harnesses/codewhale.md](harnesses/codewhale.md)         | Codewhale TUI setup, supported versions, and current limits.                                                     |
| [harnesses/omp.md](harnesses/omp.md)                     | OMP TUI and Chat setup, permissions, and current limits.                                                         |
| [harnesses/openhands.md](harnesses/openhands.md)         | OpenHands CLI TUI setup and current limits.                                                                      |
| [harnesses/pi.md](harnesses/pi.md)                       | Pi TUI and Chat (through pi-acp) setup, the bypass-permissions requirement, and current limits.                 |
| [harnesses/model-catalogs.md](harnesses/model-catalogs.md) | How each harness's model list is discovered, refreshed, and shared across pickers.                            |
| [harnesses/freebuff.md](harnesses/freebuff.md)           | Freebuff TUI setup, login, model and effort picker, first-turn delivery, exact restore, and current limits.      |
| [STATUS.md](STATUS.md)                                 | What is shipped on `main` today and what is still in flight.                                                          |
| [stack.md](stack.md)                                   | Accepted library/runtime choices, pending stack decisions, and dependencies explicitly avoided for V1.                |
| [telemetry.md](telemetry.md)                           | User-facing overview of product telemetry, privacy safeguards, and opt-out controls.                                    |
| [posthog-cost-controls.md](posthog-cost-controls.md)   | PostHog event-name migration, ingestion drop rules, and dashboard queries for reducing telemetry spend.              |

## Mental model

Persist durable facts, derive display status:

- session table: `activity_state`, `is_terminated`, identity, metadata
- PR tables: PR/CI/review facts
- derived read model: `service.Session` computes display status from session + PR facts
