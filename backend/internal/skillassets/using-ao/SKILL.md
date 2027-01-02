---
name: using-ao
description: "Use the Orchestrator `ao` CLI to manage workers, sessions, projects, messages, browser previews, and daemon control. Also covers first-time setup and importing existing agent sessions."
trigger: "Using the `ao` CLI, setting up Orchestrator for a user, importing existing agent sessions, or managing Orchestrator sessions, projects, messages, and browser previews."
---

# Orchestrator CLI Catalog

`ao` is a thin CLI over the local Orchestrator daemon. Every command is `ao <command> --help` for the authoritative flag list.

**Start here** when asked to set Orchestrator up or to hand it work: `ao setup --json` (one command to ready: daemon, agent, GitHub, project; exit `10` lists what a person must do in `next_actions`), then `ao task start "<brief>" --wait --json` (hands the task to the project's orchestrator and confirms it started), then, for a Chat orchestrator, `ao task wait <task-id> --until done --json` to wait for its result (it exits `2` for a terminal (TUI) task or on Orchestrator Cloud; use `ao task status <task-id> --json` to check once). Use `ao spawn` and `ao send` only for what these don't cover.

| Command | What it does | When to use | Details |
|---|---|---|---|
| `spawn` | Spawn a project worker, orchestrator, or projectless standalone worker | Starting a new task or issue | [commands/spawn.md](commands/spawn.md) |
| `subagent` | Start a helper on any agent in this session's folder, list them, and collect their results | Delegating a review, a search, or a second opinion without a new sidebar session | [commands/subagent.md](commands/subagent.md) |
| `task` | Hand a task to the project's orchestrator (or one worker) and report from the exit code whether it started | Sending a task from a script or an outside agent and confirming it really started | [commands/task.md](commands/task.md) |
| `session` | Manage agent sessions (list, interrupt, kill, rename, restore, history, etc.) | Inspecting or controlling running/terminated sessions, or reading the full conversation after taking over from another agent | [commands/session.md](commands/session.md) |
| `account` | List Claude Code and Codex subscription accounts, set the default, show or move a session's account | Starting work on a specific account, or moving a session off an account that hit its limit | [commands/account.md](commands/account.md) |
| `agent` | Inspect installed harnesses and launch readiness | Choosing or diagnosing an agent harness | `ao agent ls --refresh` |
| `pr` | Merge a PR or resolve its review threads | Completing a reviewed change | `ao pr merge` / `ao pr resolve-comments` |
| `pr` (worker guide) | Open, continue, or review a PR/MR from a worker session: branch names, claiming, checkout, review-only rules | Before any PR/MR work in a worker | [commands/pr.md](commands/pr.md) |
| `project` | Register, inspect, configure, or remove projects | Setting up or managing repos Orchestrator knows about | [commands/project.md](commands/project.md) |
| `automation` | Manage durable recurring session automations | Creating, editing, disabling, deleting, and inspecting scheduled runs | [commands/automation.md](commands/automation.md) |
| `connector` | Add an MCP server once for every agent session, sign in, test, import | The user asks to add, check or remove a connector, or a connector tool answers that it needs sign-in | [commands/connector.md](commands/connector.md) |
| `whoami`, `actions`, `call` | Show who the daemon takes you to be and your grant, list the action catalog, and run one catalog action | Checking what you may do, or running an action that has no command of its own | [commands/access.md](commands/access.md) |
| `token` | Make and revoke tokens that hold an agent outside the app to a grant | Only when the user asks for a token for another agent or bot | [commands/access.md](commands/access.md) |
| `orchestrator` | List orchestrator sessions | Viewing which sessions are orchestrators | [commands/orchestrator.md](commands/orchestrator.md) |
| `review` | Start, list, cancel, or submit Orchestrator's native reviewer for a worker's PR (default: this session) | Reviewing implementation PRs owned by workers. For someone else's PR, use a worker that claims it with automatic fixing off | [commands/review.md](commands/review.md) |
| `send` | Send a message to a running agent session | Messaging a live agent; use `--steer` to correct it mid-turn | [commands/send.md](commands/send.md) |
| `report` | Persist a meaningful worker report | Completion, blockers, waits and outputs (V2: done, blocked, waiting; V1 also checkpoints) | [commands/report.md](commands/report.md) |
| `folder` | Group a project's sessions into folders in the sidebar | When the user asks to organize, group, sort or tidy sessions: do it yourself, not as a code change | [commands/folder.md](commands/folder.md) |
| `follow-up` | Be woken later, when a worker reports or when a PR changes (V2 orchestrators) | Checking back on a worker at a set time, or watching a PR for replies, commits, CI or merge | [commands/follow-up.md](commands/follow-up.md) |
| `routine` | Add, list or remove scheduled orchestrator wakes (V2) | Only when the user asks for a recurring check, such as a morning brief | [commands/routine.md](commands/routine.md) |
| `slack` | Send a message in Slack as the orchestrator's bot (V2 orchestrators) | Only when the user asks for that message to go to Slack | [commands/slack.md](commands/slack.md) |
| `artifact` | Register files in the artifact directory as deliverables | Making a finished file appear as one of the session's artifacts | [commands/artifact.md](commands/artifact.md) |
| `artifact` (docs guide) | Write a document the user can edit by hand (More Artifacts preview) | Your instructions have a Docs section and the user asks for a written document, such as a report, a plan, a spec or notes | [commands/docs.md](commands/docs.md) |
| `artifact` (slides guide) | Write a slide deck the user can edit by hand (More Artifacts preview) | Your instructions have a Slides section and the user asks for slides, a deck or a presentation | [commands/slides.md](commands/slides.md) |
| `artifact` (sheets guide) | Write a spreadsheet the user can edit by hand (More Artifacts preview) | Your instructions have a Sheets section and the user asks for a spreadsheet, a budget, a tracker or a table with formulas | [commands/sheets.md](commands/sheets.md) |
| `preview` | Start a session-owned app or open an exact URL/file | Running and showing the worker's relevant app, Markdown, HTML, PDF, or image | [commands/preview.md](commands/preview.md) |
| `cloud` | Check whether this computer is strained and ask the desktop app to suggest Orchestrator Cloud | Before starting several workers or one long task (orchestrators) | [commands/cloud.md](commands/cloud.md) |
| `pane` | Split this session's tabs in the desktop window, show other sessions beside it, and run commands in its terminal tabs (Developer Mode preview) | Only when the user asks: a terminal, file, reviewer or another session (such as a worker) beside the chat, or running a command in a terminal the user can see | [commands/pane.md](commands/pane.md) |
| `render` | Show a self-contained HTML page inline in a chat thread | Answering with a chart, table, diagram, mockup, or visual/UI options instead of text questions | [commands/render.md](commands/render.md) |
| `media` | Post a photo or video inline in a chat thread | Showing a screenshot, photo, or video recording in chat | [commands/media.md](commands/media.md) |
| `computer` | List and call the session’s desktop tools | Inspect windows and interact with native apps | [commands/cua.md](commands/cua.md) |
| `browser` | Inspect and control the session's shared live browser | Verifying a web app through snapshots, interactions, waits, screenshots, console, and errors; `batch` runs a known multi-step flow in one call | [commands/browser.md](commands/browser.md) |
| `browser_run` (tool) | Run JavaScript in the session's live browser: read pages, look up several things at once, fill in forms | Before your first `browser_run` call | [commands/browser-run.md](commands/browser-run.md) |
| `browser` (remote host) | Drive the host's shared remote Chromium, used when `AO_AGENT_BROWSER_URL` is set | Same browser verification on a self-hosted remote host; one browser is shared across sessions | [commands/browser-remote.md](commands/browser-remote.md) |
| `login`, `hosts`, `remote` | Sign in to the user's Orchestrator account, list its machines and run commands on one with `--host`, or turn this machine's remote access on or off | Setting up a VM or other headless machine so the user's desktops and phones can use it, or working on another of the user's machines | [commands/hosts.md](commands/hosts.md) |
| `device` | Open, install onto and release an iOS Simulator or Android Emulator for this session | Verifying a mobile app on a device the user watches in the Device tab | [commands/device.md](commands/device.md) |
| `start` | Fetch (if needed) and open the Orchestrator desktop app | Launching the app | [commands/start.md](commands/start.md) |
| `stop` | Stop the Orchestrator daemon | Shutting down Orchestrator | [commands/stop.md](commands/stop.md) |
| `serve` | Run the Orchestrator daemon without the desktop app, or reuse the running one | Starting Orchestrator headless (servers, scripts, setting up for a user) | [commands/serve.md](commands/serve.md) |
| `service` | Install, check, or remove a user service that keeps `ao serve` running across reboots | Keeping Orchestrator running without the app | [commands/service.md](commands/service.md) |
| `setup` | Start the daemon, check the agent and GitHub, and register the project in one command; optionally start a first task | Setting up Orchestrator for a user | [commands/setup.md](commands/setup.md) |
| `status` | Show daemon status | Verifying the daemon is up and healthy | [commands/status.md](commands/status.md) |
| `triage` | Collect diagnostics and draft a problem report, even offline | Reporting a bug | [commands/triage.md](commands/triage.md) |
| `doctor` | Run local health checks | Diagnosing Orchestrator setup problems | [commands/doctor.md](commands/doctor.md) |
| `import` | Import projects from a legacy Orchestrator install | Migrating from the old flat-file store | [commands/import.md](commands/import.md) |
| `version` | Print version information | Checking installed version | - |
| `completion` | Generate shell completion scripts | Setting up tab completion | - |

## Conventions

- When the user asks you to set up Orchestrator, add their first project, or get them started, read [commands/setup.md](commands/setup.md) first and follow it: install the CLI with `curl -fsSL https://orchestrator.inc/cli/install.sh | sh` if `ao` is missing, then run `ao setup`.
- For importing existing agent conversations from outside Orchestrator, read [commands/import.md](commands/import.md). This includes Claude Code and Codex terminal sessions.
- Every `ao` command accepts `--json`: it prints one JSON value on stdout (`ao serve --foreground` can exit with none; use `ao serve --json`), and a failure prints `{"error": {"message", "code", "requestId", "exitCode", "hint", "suggestions"}}` on one line of stderr. Interactive commands, command groups and internal processes refuse it with exit 2.
- The `ao` tool server gives a Chat session commands as tools: `subagent_start`, `session_spawn`, `session_wait`, `session_read`, `session_send`, `session_list`, `pending_list`, `pending_respond`, `pr_status`, `pr_watch` (only while Background CI is on), `report`, and others. Each does what the matching `ao` command does, and works when the shell cannot reach the daemon. The `actions` and `call` tools reach the catalog actions that have no named tool, as `ao actions` and `ao call` do. After `session_spawn`, call `session_wait` rather than polling `ao session ls`. After you give a Chat session a task, `session_wait` with `until: "done"` waits until the task and its workers finished and returns its `reply`. `subagent_start` and `session_spawn` run in any mode except plan mode, and what they start is held to this session's permission mode. Other tools that change another session run only when this session has full access and is not in plan mode, except on a subagent this session started, and an orchestrator answering its own workers' questions. When one refuses, run the matching `ao` command if the shell can reach the daemon; it asks the user for approval as any command does. Otherwise ask the user to do that step in Orchestrator, or to set this session to full access.
- When you need the user to choose or decide, call the `ao` tool server's `ask_user` tool instead of asking in plain text or with your own question tool. Ask one short sentence the user understands without knowing the code, with any background in `context` as one or two short sentences. A far too long question comes back once for you to shorten; call again and it is shown. The tool shows up to four questions, each with options and an "Other" answer, in the chat's question card, waits for the answers and returns them. If the user has not answered after a while, it says the question is still open: end your turn, and the answer arrives as the user's next message. An Orchestrator V2 orchestrator also has `suggest_replies`, for a question that can wait and has 2 to 4 concrete answers: called right before the reply that asks it, it shows them under that reply as one-click replies, returns at once and notifies nobody itself. If an Orchestrator V2 orchestrator started you, it sees the question first and may answer it, unless it is about work the user asked you for in your chat.
- To wait for another session, run `ao session wait <id>` once after `ao spawn`, not a loop of `ao session get`. To message a session and wait for its reply, run `ao send --wait --json` on a session that is idle (the result holds the reply as `reply`): if the session is in the middle of a turn, the command refuses with exit 1 and sends nothing, so run `ao session wait <id>` first or add `--steer`. Exit 3 means the session waits for an answer, 4 that it is still working when the wait ended, and 1 that it failed or was terminated.
- Exit 5 with `GRANT_REFUSED` means your grant does not allow the call. Do not retry it and do not look for another route: tell the user what was refused. `ao whoami` shows the grant.
- When you need an MCP server, connector, skill, model or effort level that appeared after you started, run `ao session reload` (or the `session_reload` tool) and end your turn: you restart on this conversation with fresh configuration (a Codex Chat session whose connectors and shared skills are unchanged reloads its MCP servers in place instead; Unreal Agent in Chat, and a Terminal UI agent that has not reported its conversation id, cannot reload), and a note says when you are back. A reload still blocked after six hours (a turn, a terminal draft, a command left running) is dropped without a note; run it again once that clears. If you did restart but got no note, a terminal draft held the note back and the reload happened: check for what you needed before reloading again. See [commands/session.md](commands/session.md).
- A failed command prints its error on stderr, then `Did you mean this?` with the closest command or flag names when you mistyped one, and, when the next step is known, a `hint:` line with the command to run (for example `ao session ls` after an unknown session id). When there is a hint, follow it before retrying.
- `-p` is short for `--project` on every command that takes it; on session subcommands it scopes the lookup to one project.
- Session and project ids are shown by `ao session ls` and `ao project ls`.
- Never give the user a session's ID or number. Wherever they read about a
  session, write its bare link `ao://sessions/{project-id}/{session-id}`, with no
  link text or backticks. If Orchestrator did not start you, your chat can't open
  that link: write the session's title instead. Read [commands/session.md](commands/session.md) for
  where the IDs come from and what to write when you can't link one.
- To point the user at a place in the app (a Settings page, Artifacts, Automations,
  a project's board or settings, or one section of a page), link it, for example
  `ao://settings/mobile`. Read [commands/links.md](commands/links.md) for every link.
- When the user asks to bring a repository's Conductor settings (scripts, environment variables, prompt) into Orchestrator, read [commands/conductor.md](commands/conductor.md) first.
- `--agent` is an alias for `--harness` on `ao spawn`.
- Every command accepts `-h / --help` for the full flag list.
- For frontend launch or preview selection, read
  [commands/preview.md](commands/preview.md) before acting. Its static-file,
  project-runtime, and artifact rules are load-bearing: artifacts render in the
  Artifacts tab after `ao artifact add`, never through `ao preview` unless the
  user explicitly asks to see one in the Browser panel.
- For page inspection, interaction, or request diagnosis, read
  [commands/browser.md](commands/browser.md). It defines shared-tab behavior
  and the opt-in network policy.

Use [references.md](references.md) only when a natural-language request does
not map clearly to a command above.
