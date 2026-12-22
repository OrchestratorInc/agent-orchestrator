# Local security boundary

Baseline audit before implementation, 2026-12-20, main at
012ea0f765d539dc39ebf6402dd6b45116e4f893, clean tree including untracked
files. macOS arm64, Git 2.45.2, Node 23.6.1, npm 10.9.2, Go 1.26.5
with the module toolchain 1.27.4. The table states the target boundary.
The verification column names checks, not pass results.

| Component | Purpose | Trigger | Data | Removed or retained | Verification |
|---|---|---|---|---|---|
| Electron main and preload | supervise daemon and mediate requests | launch, explicit UI actions | local discovery and session commands | retain private IPC and authenticated numeric loopback only | sender, schema, redirect and package tests |
| React renderer and preview | projects, history, terminal, review, dev server | user selection | untrusted text and local content | retain bundled assets and separately isolated, explicitly selected loopback origin | CSP, navigation and IPC tests |
| Go daemon, CLI and terminal mux | local state, sessions, HTTP and WS | launch and commands | private handshake, PTY, session facts | retain 127.0.0.1, no DNS, no proxy or redirects | client auth, hostile origins and connection tracing |
| Git worktrees and workers | local branches, diff, installed agent CLIs | explicit task | repo files, prompt, model | retain local refs, scoped inputs, interactive permissions | fake Git, agents, secrets and restart |
| AO Cloud, login, WorkOS, sharing, feedback, provider gateways | hosted services and callbacks | login, deep links and background refresh | tokens, project data and artifacts | remove, including old aoagents, useao, Untrivial and Orchestrator endpoints | old profile, absent routes and bundle scan |
| Mobile, LAN, tunnels, remote computers, browser relays | remote control | pairing, reconnect and startup | device keys and app data | remove from fork | listener and restart tests |
| PostHog, Sentry, attribution, usage and crash workers | analytics, diagnostics | startup, events, retries and shutdown | identifiers, queues and errors | remove, local cleanup of known fork files only | migration twice and release flags |
| GitHub, SCM, trackers, bots, notifications, scheduled jobs | sync, actions and CI | startup, polling and webhooks | credentials, refs, issues and PRs | remove remote actions and ambient tasks | no gh, with and without origin |
| Updater, packaging, standalone clients and CI | downloads, feeds, publish and upload | build, startup and timers | binaries, manifests and release secrets | remove upstream paths, retain package manager dependencies and local build/test | inspect source and actual package separately |

Claude Code and Codex chats in a single repository normally share the
registered checkout, including the index and uncommitted files. Each chat
retains its own session authorization, history and private attachments. The daemon
checks the registered folder on launch and skips worktree setup, branch
renaming, stashing and removal for this checkout. Separate worktrees share
Git metadata and the OS account. Independent provider CLIs, explicit terminal commands and
user-selected local programs have their own permissions and network behavior.

## Restoration and execution plan

The first implementation is archived outside this checkout. After checking its
patch and all 193 file hashes, the full baseline was restored with a clean
index and worktree (10,797 entries). Retain the original supervisor, board,
chat, adapters, local automation editor, terminal, Git and daemon contracts.
Apply the boundary above at the original trust boundaries. Review changes in
each area, then exercise local fixtures and examine the resulting product.
The previous reduced build and its test counts do not certify this build.

## Current implementation and evidence

See the [acceptance report](security-verification.uk.md) for the status of each
area. The previous table records design intent. Disabled legacy code remains in
parts of the tree. The active route registry and the executable build inputs
determine the available features. TypeScript compatibility declarations in
`frontend/src/api/historical.d.ts` describe historical DTOs and paths. They do
not establish that any HTTP endpoint exists. Never use them to infer access.

* The Desktop main process checks the private discovery file. The renderer
  talks through the preload bridge. Browser origins, partition policies and
  IPC sender checks constrain access. A locally hosted development page is
  untrusted even if the user selected its origin.
* The primary daemon listens on 127.0.0.1. HTTP and WebSocket requests require
  an accepted Host and local credential. The Go default transport accepts only
  numeric loopback and locally mapped localhost. Managed clients disable
  proxy inheritance and redirect following where credentials are attached.
  The session key authenticates the caller ID. Authorization also checks live
  session state and target relationship. The operator can approve a request.
  A report or a review verdict cannot grant that approval.
* The trusted component builds the provider command. Agent-controlled fields
  must pass the mode and command checks at launch and restore. Keep prompts
  in the data channel. Treat the contents of README files, Git diffs, logs,
  previews and agent reports as proposals. Check actual repository state,
  failing and passing tests and the target session before returning feedback.
  The enforced checks cover AO actions. They cannot guarantee that the model
  interprets a prompt correctly or that a provider honors its own settings.
* For two independent Opus tasks create two new Claude Code conversations.
  For the Astra role select the corresponding ID exposed by the local Codex
  adapter. Use only models present and authorized on this machine. Verify the
  selected model before sending work. A model refusal, timeout, queued approval
  or partial response is not evidence of completion. The fixture deliberately
  uses simulated providers and does not verify vendor model availability.
* Review project configuration at import. Setup and cleanup trust is bound to
  the project ID, path and saved configuration. A change requires a new
  decision. Review the actual scripts they invoke as well. A command that
  runs a tracked script can change behavior when that file changes even if
  the saved command text is unchanged. Check symlinks, environment mappings
  and include rules. Never keep credentials in a worktree. Review existing
  local schedules before running an imported fork profile.
* Operator discovery and session-key material live in the same user's private
  profile. This separates HTTP callers. An unrestricted process running as
  the owner could still read those files or control another process. Keep
  provider sandboxes enabled. Git worktrees share refs, configuration, object
  storage, hooks, network and operating system permissions.
* An approved terminal command, external Git process, agent CLI, tool server,
  build dependency or local preview server can initiate its own network
  activity. These are outside the HTTP policy of the fork. The policy does
  not configure a machine-wide firewall or change any provider profile.

## Project trust

Only the authenticated local operator can grant or revoke project trust.
New folders start restricted. The import prompt and **Project settings →
General → Project trust** apply to the registered single-repository folder.
Trust allows Codex to load trusted project configuration and Claude Code to
use project and local settings and configured MCP servers alongside AO tools.
The Codex orchestrator can edit the shared checkout. With default permissions,
Codex and interactive Claude Code inherit the provider's permission settings,
including configured edit approvals and sandbox access. Check those settings
before granting trust. Explicit read-only sessions retain their restrictions.
Trusted Codex Chat can check session lists and status through the local AO
server without an extra approval prompt. The daemon still verifies the
session and the caller's scope. Other AO tools still request approval.
Hooks and servers can run commands and contact other systems with your
account's permissions. Review the folder, global settings, plugins and
programs they invoke before approval. AO worktree script trust and tool
approval mode are separate.

At launch the daemon checks the project ID, registered and resolved paths,
AO setup, cleanup, symlinks and environment, and the contents or absence of
`.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`,
`.codex/config.toml` and `.codex/hooks.json`.
Changes or unreadable settings fall back to restricted settings. Each file
must be regular and at most 2 MiB. Symlinks for these files or the `.claude`
or `.codex` directory prevent approval. Separate worktrees and reviewers do
not inherit the grant. The legacy `ao project trust-claude` grant covers only
Claude Code worker Chat in this folder and checks only the Claude settings
and MCP files in addition to the AO configuration.

The check does not cover global configuration, instructions, skills, agent
definitions or the contents of invoked scripts. Recheck those after branch
changes. Revocation and file checks affect future process launches. Stop an
existing agent with `ao session exit-agent SESSION_ID` before changing trust
if it must lose access immediately. Changing AO trust leaves the provider's
own trust records and settings intact. A separately launched provider CLI
uses its own permissions and settings.

## Building and checking

Follow the [build procedure](../README.md#build-from-this-checkout). Use a clean
dependency cache prepared with the lockfiles. Electron's zip must match the
pinned package checksum. The manual build workflow expects a private runner
labelled `local-electron-cache` with `ELECTRON_ZIP_DIR` set in its environment.
It does not publish. Do not run untrusted contributions on such a runner.

For the offline fixture, run `npm run security:check` after the dependencies
are present. A local C compiler and permission to open loopback sockets are
required. The runner builds the three Go binaries, checks policy and migration
behavior, uses synthetic provider peers and runs the network observer.
Supply the packaged executable with `-- --binary` as shown in the README.
For independent daemon observation with the default path, run

```sh
python3 test/network/observe.py --ao "$APP/Contents/Resources/daemon/ao" --default-daemon-profile
```

The injected observer is scoped to the child processes. See
[method and limits](../test/network/README.md). Inspect the positive control
and per-process records. A source search, an offline connection failure or
an HTTP mock alone cannot establish the network result.

## Manual update and rollback

1. Check the provenance of the new checkout and locked inputs. Build locally
   in a separate directory. Keep the current binary and its dependencies.
2. Stop starting jobs, save unsaved editor buffers, let operations settle,
   close Desktop and stop its daemon. Verify all writers have stopped. Keep
   the original repositories, every registered worktree and all untracked or
   modified files. Take a consistent private backup of the entire fork
   profile, databases and sidecars, repositories and working directories.
   Preserve links, permissions and paths. Check the backup before proceeding.
3. Test the new binary against disposable data first. The default root is
   `~/.ao/local`. With a custom absolute `AO_DATA_DIR`, use that directory
   consistently for every process. Leave `AO_RUN_FILE` unset. Never select
   the original AO profile. A profile copy may still refer to real repository
   paths. Avoid executing its agents or automations until reviewed.
4. Switch binaries manually. The privacy migration removes known telemetry
   rows and identifiers. Its down migration cannot restore those rows.
   The migration does not move old cloud data, log out remotely or recover
   conversations that were never present locally.
5. For rollback, stop the new version and take a second snapshot of all
   post-update data and worktrees. Restore the matched pre-update profile
   and binary at their original paths. Preserve newer working copies and
   reconcile changes explicitly. Do not point an older binary at a migrated
   database, force-remove a dirty worktree or overwrite newer unsaved files.
