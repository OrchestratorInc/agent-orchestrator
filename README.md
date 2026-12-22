# Orchestrator Local Desktop

This fork uses the original Electron and React application, the Go daemon and
the `ao` CLI. Work with local folders, branches, worktrees, conversations and
automations without an AO login, a Git remote or a GitHub account. Built-in
hosted projects, pairing, GitHub workflows, analytics and automatic updates
are unavailable in this build. Installed model providers remain separate
programs and may require their own accounts and internet connections.

**Verification status** is tracked in the [Ukrainian acceptance report](docs/security-verification.uk.md).
Use a dedicated test profile before adopting this development build.
Read the [privacy notice](PRIVACY.md) and [security boundary](docs/local-security.md)
before pointing an agent at sensitive work.

In local Codex and Claude Code chats, **Ask for approval** is the default.
Choose **Approve for me** in the chat's permissions menu to let the provider
review requests on your behalf. Some actions may still need your approval.
Claude Code can restrict Auto by model or settings. Use **Remember for this
project** only if you want the choice to apply to future chats there.

## Build from this checkout

Use Git, Go 1.27.5, Node.js with npm, Python 3 and a C compiler.
On macOS install the Xcode command line tools with Swift. Install tmux locally
for workflows that need a terminal multiplexer. No AO release credentials,
private submodules, global configuration changes or remote Git setup are required.

Prepare dependencies on a development machine. These commands may contact
Go and npm registries. Electron uses a local archive supplied separately. Set `ELECTRON_ZIP_DIR` to the directory
containing the official runtime archive for the exact version in
`frontend/package.json`, for example `electron-v44.13.3-darwin-arm64.zip`.
The build verifies it against the pinned package's checksums.

```sh
export GOWORK=off GOTELEMETRY=off
(cd backend && go mod download)
npm ci --ignore-scripts --no-fund --no-audit
npm --prefix packages/product-ui ci --ignore-scripts --no-fund --no-audit
npm --prefix frontend ci --ignore-scripts --no-fund --no-audit
npm --prefix frontend/acp-runtime ci --ignore-scripts --no-fund --no-audit
export ELECTRON_ZIP_DIR="$PWD/frontend/out/dependencies"
AO_REACT_COMPILER=0 npm --prefix frontend run package
```

Packaging prepares the locked ACP runtime through npm. For a disconnected
rebuild, first populate its package cache on the same platform, then set
`npm_config_offline=true` and `GOPROXY=off`. The macOS output under
`frontend/out/Orchestrator Local Desktop-darwin-arm64/` is ad hoc signed for
local use. It has no notarization or update feed. Keep the old application
and a consistent profile backup when [updating manually](docs/local-security.md#manual-update-and-rollback).

## Offline check with simulated agents

With dependencies cached, run from the repository root. This starts a
disposable daemon and simulated Codex and Claude Code peers. It uses its own
HOME, temporary repositories and local sockets. No model subscription is needed.

```sh
npm run security:check
```

To also exercise a macOS arm64 package and check the local seal, use

```sh
APP="$PWD/frontend/out/Orchestrator Local Desktop-darwin-arm64/Orchestrator Local Desktop.app"
bash frontend/scripts/verify-mac-artifact.sh --local "$APP"
npm run security:check -- --binary "$APP/Contents/MacOS/Orchestrator Local Desktop"
```

The [network observer](test/network/README.md) reports intercepted attempts by
process and has a positive control. Its visibility is limited.

## Run locally

Open the built app, skip agent setup if appropriate, and choose a local folder.
For a separate profile, launch the executable with `AO_DATA_DIR` set to an
absolute, private directory. Use the same variable in each CLI shell. The
default is `~/.ao/local`. Never use the original application's data directory.

For CLI-only operation, build the three executables together. Start the
daemon in one terminal, then use the same profile from another terminal.

```sh
(cd backend && go build -o ../frontend/daemon/ ./cmd/ao ./cmd/ao-chat-host ./cmd/ao-mcp)
frontend/daemon/ao serve --foreground
```

```sh
frontend/daemon/ao project add --path /absolute/path/to/repo --worker-agent codex
frontend/daemon/ao spawn --project PROJECT_ID --agent codex --mode chat --model EXACT_PROVIDER_ID --prompt 'Review local changes'
```

For real agents, choose an installed adapter and an available model identifier.
Review the actual files, diff and test results. Return corrections to the same
task session, and start a new conversation for each independent task.

### Shared Git checkout

In a single-repository project, new Claude Code and Codex chats use the
registered project folder and its current branch. A manual branch switch,
staging and uncommitted edits affect every chat using that folder. Coordinate
edits to the same files. Review the whole diff before committing or undoing
changes. Closing or archiving a chat leaves the checkout in place.

An imported chat with no assigned workspace uses the registered checkout
when it came from that folder or one of its subdirectories. Existing separate
worktrees stay attached to their chats. A requested new branch or base branch,
an isolated subagent, a fork or an automation can still use a separate worktree.
Setup and cleanup scripts for managed worktrees do not run in the shared folder.

Review setup, cleanup, environment and links before trusting the saved project
configuration. Use the interactive `ao project trust-scripts PROJECT_ID` if
needed. Worktrees share the operating system account and Git metadata.

### Project trust for Codex and Claude Code

When adding a single-repository folder, including through Earlier chats,
AO asks **Do you trust this project?** Check the folder and review the
[execution risks](docs/local-security.md#project-trust) before choosing
**Trust this project**. Choose **Keep restricted** to finish importing without
granting access. For an existing project, use **Project settings → General →
Project trust** to grant or revoke trust. Restart existing agents to apply
the change. AO worktree scripts require separate approval.

Use the same folder and local provider profile as your CLI. The provider
loads its settings, instructions, enabled memory, skills, agents and tools
under its own policies. A managed account or a different `CODEX_HOME` or
`CLAUDE_CONFIG_DIR` can have separate history and memory. AO filters process
environment variables. With full project trust and default permissions,
Codex and interactive Claude Code use their native permission settings.
Review those settings before trusting a folder. Explicit read-only
restrictions and AO authorization checks still apply. To check Codex memory,
run `codex features list` in that profile. Enabling memories does not create
a project memory file immediately.

Astra starts in Chat on a persistent Codex thread. It can edit the project
and delegate. Use Chat for automatic follow-ups. After the first turn,
switch to Terminal to use the native Codex interface, including `codex_tui`.
Switching back continues the same thread. Review any hooks Codex presents
in Terminal. Skipping the AO hooks can leave the activity indicator stale.

A new Claude Code worker delegated by the orchestrator starts an interactive
CLI session in the same folder, even when the spawn request specifies Chat.
Each worker has its own UUID. The orchestrator can follow up with its direct
worker via `ao send` when the terminal shows an empty, idle prompt. Handle
provider prompts in the terminal first. A manually selected Claude Chat
session still uses the SDK.

The older `ao project trust-claude PROJECT_ID` option grants only Claude Code
worker Chat access. Use Project settings for the combined grant.

### Continue a local conversation in another client

To bring existing local Codex or Claude Code conversations into AO, finish
the active turn, close the original client and choose **Project settings →
General → Earlier chats → Import chats…**. Select the conversations to import.

To continue from AO in a terminal, wait for the worker to finish its turn.
Pause any further delegation to that worker. Use the AO session ID below.

```sh
ao session ls
ao session get SESSION_ID
ao session exit-agent SESSION_ID
```

After the managed agent exits, open the same provider CLI in the same folder
and profile and use `/resume`. The provider must have saved the conversation.
If the picker omits it, use the native command from `get` when available,
`claude --resume UUID` or `codex resume UUID`. [Claude Code](https://code.claude.com/docs/en/sessions)
omits SDK and print-mode sessions from the picker. Granting trust does not
convert earlier chats to interactive sessions. Close the CLI before running
`ao session resume-agent SESSION_ID`. Use one writer at a time. The AO
timeline and the provider's history do not continuously sync.

## License

Orchestrator.inc is available under the [Apache License 2.0](LICENSE).
This local fork retains the original copyright and third-party notices.
