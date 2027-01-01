<div align="center">

<h1><a href="https://orchestrator.inc"><img src="docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="64" height="64" valign="middle" /></a> Orchestrator.inc</h1>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<sub>[简体中文](translations/README.zh-CN.md) · [日本語](translations/README.ja.md) · [한국어](translations/README.ko.md) · [Español](translations/README.es.md) · [Français](translations/README.fr.md) · [Deutsch](translations/README.de.md) · [Português (Brasil)](translations/README.pt-BR.md)</sub>

<h2>Stop babysitting agents. Start shipping real work.</h2>

Open source. Run a fleet of coding agents on your machine or in the cloud, with the subscriptions you already pay for. They plan, build, fix their own CI, and call you when it matters.

<h3><a href="https://orchestrator.inc/download/"><ins>Download Orchestrator</ins></a> &nbsp;·&nbsp; <a href="https://docs.orchestrator.inc"><ins>Read the docs →</ins></a></h3>

<img src="docs/assets/readme/readme-hero.jpg" alt="The Orchestrator desktop app with an orchestrator chat and its workers, and the mobile app in front listing workers on every machine" width="960" />

</div>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Orchestrate a Fleet

Tell the orchestrator what you want built. It splits the work, starts an agent on each piece in its own branch and worktree, and comes back only when something needs you.

[Docs →](https://docs.orchestrator.inc/guides/parallel-issues)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/parallel-issues"><img src="docs/assets/readme/features/orchestrate.webp" alt="The orchestrator splitting one request into three tasks and starting a different agent on each" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Open a PR and Forget It

Failing checks, review comments, and merge conflicts go straight back to the agent that owns the branch. It fixes them, pushes, and replies on the thread.

[CI recovery](https://docs.orchestrator.inc/guides/ci-recovery) · [Review loop](https://docs.orchestrator.inc/guides/review-loop)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/review-loop"><img src="docs/assets/readme/features/pull-requests.webp" alt="An agent fixing failing checks, a review comment, and a merge conflict on the same pull request" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### One Board for Everything

Every session on one live board, placed by its agent, PR, CI, and reviews. See at a glance what is building, in review, or ready.

[Docs →](https://docs.orchestrator.inc/dashboard)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/dashboard"><img src="docs/assets/readme/features/board.jpg" alt="The board with Building, Validating, and In review lanes" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Merge Without Leaving

Read the PR, check its CI, and merge it beside the chat. The session tidies itself away once the PR lands.

[Docs →](https://docs.orchestrator.inc/dashboard)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/dashboard"><img src="docs/assets/readme/features/merge.webp" alt="Merging a pull request from the panel next to the agent chat" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Switch Agents Mid-Chat

Start on Codex, finish on Claude Code. Change the agent, model, or effort in the same conversation, in chat or the terminal.

[Docs →](https://docs.orchestrator.inc/guides/per-role-agents)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/per-role-agents"><img src="docs/assets/readme/features/switch-agents.webp" alt="Switching a conversation from Codex to Claude Code in the message box" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Agents That Use the Browser

Agents click through the app they just built, and stop to ask before they pay, post, or delete anything.

[Docs →](https://docs.orchestrator.inc/dashboard)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/dashboard"><img src="docs/assets/readme/features/browser.webp" alt="An agent testing a store checkout and asking before it places the order" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Run in the Cloud

Close your laptop and the work keeps going. Start cloud agents from the same app. Local agents stay free; cloud needs a paid plan.

[Docs →](https://docs.orchestrator.inc/guides/cloud) · [Pricing](https://orchestrator.inc/#pricing)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/cloud"><img src="docs/assets/readme/features/cloud.webp" alt="Starting a cloud task and watching cloud workers move across the board" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Your Fleet in Your Pocket

Get pinged when an agent needs you. Reply, approve, or send it a screenshot of the bug, from wherever you are.

[App Store](https://apps.apple.com/app/ao-mobile/id6792552173) · [Google Play](https://play.google.com/store/apps/details?id=aoagents.dev) · [Docs →](https://docs.orchestrator.inc/configuration/remote-access)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/configuration/remote-access"><img src="docs/assets/readme/features/mobile.webp" alt="Sharing a screenshot from a phone to a worker, which starts on the fix" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Point at What to Change

Agents turn out pages, reports, and mockups. Click the exact spot, say what is wrong, and send it back to the agent.

[Docs →](https://docs.orchestrator.inc/guides/artifacts)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/artifacts"><img src="docs/assets/readme/features/artifacts.webp" alt="Pinning a comment to a checkout button and sending it to the agent" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Build It Together

Share a live Cloud session with your team. Watch, or take turns telling the agent what to do.

[Docs →](https://docs.orchestrator.inc/guides/cloud)

</td>
<td width="50%">
  <a href="https://docs.orchestrator.inc/guides/cloud"><img src="docs/assets/readme/features/team.webp" alt="Sharing a session with teammates, one of whom asks the agent for a teaser video" width="100%" /></a>
</td>
</tr>
</table>

**Also in the box:**

- **[Built-in reviewer](https://docs.orchestrator.inc/guides/review-loop)**: a separate agent can read every PR before you do, and send its comments to the worker.
- **[Automations](https://docs.orchestrator.inc/configuration/lifecycle-automation)**: run a prompt on a schedule, like daily issue triage or weekly release notes.
- **[Session forks](https://docs.orchestrator.inc/guides/session-forks)**: branch a conversation at any turn and try another way.
- **[Side chats](https://docs.orchestrator.inc/guides/side-chats)**: ask a question with `/btw` without interrupting the agent.
- **[Import sessions](https://docs.orchestrator.inc/guides/import-sessions)**: bring over the chats you already have.
- **Computer use**: let agents click and type in native apps. Off until you turn it on.
- **Device tab**: open an iOS Simulator, an Android Emulator, or a connected Android phone beside the chat.
- **[Remote hosts](docs/self-hosted-remote.md)** (experimental): run Orchestrator on your own Linux VM and use it from your desktop and phone.
- **[`ao` CLI](docs/cli/README.md)**: start and follow tasks from a script, or let another agent do it.

---

## Supported agents

Bring your own subscription or API key, and mix agents in one project. Worker, Chat, and reviewer support differ by agent; the [setup guides](https://docs.orchestrator.inc/plugins/agents) have the current matrix.

<p>
  <a href="https://docs.orchestrator.inc/plugins/agents/claude-code"><kbd><img src="frontend/src/renderer/assets/agents/claude-code.svg" alt="Claude Code" width="16" height="16" valign="middle" /> Claude Code</kbd></a> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/codex"><kbd><img src="frontend/src/renderer/assets/agents/codex.svg" alt="Codex" width="16" height="16" valign="middle" /> Codex</kbd></a> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/cursor"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/cursor-dark.svg" /><img src="frontend/src/renderer/assets/agents/cursor-light.svg" alt="Cursor" width="16" height="16" valign="middle" /></picture> Cursor</kbd></a> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/opencode"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/opencode-dark.svg" /><img src="frontend/src/renderer/assets/agents/opencode-light.svg" alt="opencode" width="16" height="16" valign="middle" /></picture> opencode</kbd></a> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/aider"><kbd><img src="frontend/src/renderer/assets/agents/aider.svg" alt="Aider" width="16" height="16" valign="middle" /> Aider</kbd></a> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/copilot-dark.svg" /><img src="frontend/src/renderer/assets/agents/copilot-light.svg" alt="GitHub Copilot" width="16" height="16" valign="middle" /></picture> GitHub Copilot</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/grok-dark.svg" /><img src="frontend/src/renderer/assets/agents/grok-light.svg" alt="Grok Build" width="16" height="16" valign="middle" /></picture> Grok Build</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/kimi-dark.svg" /><img src="frontend/src/renderer/assets/agents/kimi-light.svg" alt="Kimi" width="16" height="16" valign="middle" /></picture> Kimi</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/pi-coding-agent.svg" alt="Pi" width="16" height="16" valign="middle" /> Pi</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/amp-dark.svg" /><img src="frontend/src/renderer/assets/agents/amp-light.svg" alt="Amp" width="16" height="16" valign="middle" /></picture> Amp</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/auggie-dark.svg" /><img src="frontend/src/renderer/assets/agents/auggie-light.svg" alt="Auggie" width="16" height="16" valign="middle" /></picture> Auggie</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/droid-dark.svg" /><img src="frontend/src/renderer/assets/agents/droid-light.svg" alt="Droid" width="16" height="16" valign="middle" /></picture> Droid</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/crush.svg" alt="Crush" width="16" height="16" valign="middle" /> Crush</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/cline-dark.svg" /><img src="frontend/src/renderer/assets/agents/cline-light.svg" alt="Cline" width="16" height="16" valign="middle" /></picture> Cline</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/goose-dark.svg" /><img src="frontend/src/renderer/assets/agents/goose-light.svg" alt="Goose" width="16" height="16" valign="middle" /></picture> Goose</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/qwen-dark.svg" /><img src="frontend/src/renderer/assets/agents/qwen-light.svg" alt="Qwen Code" width="16" height="16" valign="middle" /></picture> Qwen Code</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/continue-dark.svg" /><img src="frontend/src/renderer/assets/agents/continue-light.svg" alt="Continue" width="16" height="16" valign="middle" /></picture> Continue</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/devin-dark.svg" /><img src="frontend/src/renderer/assets/agents/devin-light.svg" alt="Devin" width="16" height="16" valign="middle" /></picture> Devin</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/kiro.svg" alt="Kiro" width="16" height="16" valign="middle" /> Kiro</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/kilocode-dark.svg" /><img src="frontend/src/renderer/assets/agents/kilocode-light.svg" alt="Kilo Code" width="16" height="16" valign="middle" /></picture> Kilo Code</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/vibe.svg" alt="Mistral Vibe" width="16" height="16" valign="middle" /> Mistral Vibe</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/muse.svg" alt="Muse Code" width="16" height="16" valign="middle" /> Muse Code</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/agy.svg" alt="Agy" width="16" height="16" valign="middle" /> Agy</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/agents/autohand-stacked-dark.png" /><img src="docs/assets/readme/agents/autohand-stacked-light.png" alt="Autohand" width="16" height="16" valign="middle" /></picture> Autohand</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/kimchi.svg" alt="Kimchi" width="16" height="16" valign="middle" /> Kimchi</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/prime-agent.svg" alt="Prime Agent" width="16" height="16" valign="middle" /> Prime Agent</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/omp.svg" alt="OMP" width="16" height="16" valign="middle" /> OMP</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/fx-dark.svg" /><img src="frontend/src/renderer/assets/agents/fx-light.svg" alt="fx" width="16" height="16" valign="middle" /></picture> fx</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/unreal-agent-dark.png" /><img src="frontend/src/renderer/assets/agents/unreal-agent-light.png" alt="Unreal Agent" width="16" height="16" valign="middle" /></picture> Unreal Agent</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/mimo-code.svg" alt="MiMo Code" width="16" height="16" valign="middle" /> MiMo Code</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/gemini.svg" alt="Gemini CLI" width="16" height="16" valign="middle" /> Gemini CLI</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/deepseek-harness-dark.svg" /><img src="frontend/src/renderer/assets/agents/deepseek-harness-light.svg" alt="DeepSeek" width="16" height="16" valign="middle" /></picture> DeepSeek</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/opencode-dark.svg" /><img src="frontend/src/renderer/assets/agents/opencode-light.svg" alt="OpenCode 2" width="16" height="16" valign="middle" /></picture> OpenCode 2</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/codewhale-dark.svg" /><img src="frontend/src/renderer/assets/agents/codewhale-light.svg" alt="Codewhale" width="16" height="16" valign="middle" /></picture> Codewhale</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/command-code-dark.svg" /><img src="frontend/src/renderer/assets/agents/command-code-light.svg" alt="Command Code" width="16" height="16" valign="middle" /></picture> Command Code</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/openhands-dark.svg" /><img src="frontend/src/renderer/assets/agents/openhands-light.svg" alt="OpenHands" width="16" height="16" valign="middle" /></picture> OpenHands</kbd> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/hermes"><kbd><img src="frontend/src/renderer/assets/agents/hermes.png" alt="Hermes Agent" width="16" height="16" valign="middle" /> Hermes Agent</kbd></a> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/tau.png" alt="Tau" width="16" height="16" valign="middle" /> Tau</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/mastra-code.svg" alt="Mastra Code" width="16" height="16" valign="middle" /> Mastra Code</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/open-interpreter-dark.svg" /><img src="frontend/src/renderer/assets/agents/open-interpreter.svg" alt="Open Interpreter" width="16" height="16" valign="middle" /></picture> Open Interpreter</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/minimax-code.svg" alt="MiniMax Code" width="16" height="16" valign="middle" /> MiniMax Code</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/memcode.png" alt="memcode" width="16" height="16" valign="middle" /> memcode</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/renderer/assets/agents/docker-agent-dark.svg" /><img src="frontend/src/renderer/assets/agents/docker-agent-light.svg" alt="Docker Agent" width="16" height="16" valign="middle" /></picture> Docker Agent</kbd> &nbsp;
  <kbd><img src="frontend/src/renderer/assets/agents/stakpak.png" alt="Stakpak" width="16" height="16" valign="middle" /> Stakpak</kbd> &nbsp;
  <a href="https://docs.orchestrator.inc/plugins/agents/perplexity"><kbd><img src="frontend/src/renderer/assets/agents/perplexity.svg" alt="Perplexity" width="16" height="16" valign="middle" /> Perplexity</kbd></a> &nbsp;
</p>

---

## Install

### Desktop: macOS, Windows, Linux

- **[Download from orchestrator.inc](https://orchestrator.inc/download/)**. The app updates itself.
- Or grab a build directly: [macOS Apple silicon](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) · [macOS Intel](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) · [Windows (.exe)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) · [Linux AppImage](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) · [.deb](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) · [.rpm](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) · [All builds](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)

_Or with a package manager:_

```bash
# macOS: installs the app and puts `ao` on your PATH
brew install --cask agent-orchestrator
```

```powershell
# Windows
winget install --id OrchestratorInc.AgentOrchestrator -e
```

Open Orchestrator.inc and point it at the repository you want it to manage. The desktop app runs the daemon for you, so no CLI is required. See the [installation guide](https://docs.orchestrator.inc/installation) for agent CLI setup and troubleshooting.

### Install with your coding agent

Ask your coding agent to "set up Orchestrator" and point it at [orchestrator.inc/install.md](https://orchestrator.inc/install.md), or at [Use Orchestrator from your coding agent](https://docs.orchestrator.inc/agent-setup) in the docs. On macOS and Linux it needs no desktop app:

```bash
curl -fsSL https://orchestrator.inc/cli/install.sh | sh
ao setup --json
ao task start "Fix the flaky login test" --wait
```

The installer puts the CLI under `~/.ao/host` and writes `~/.local/bin/ao`, unless another program's `ao` is already there. It ends by printing the `ao` command to use. If that is a full path, because `~/.local/bin` isn't on your `PATH` or a different `ao` is in the way, use that path in place of `ao` in the next two commands. `ao setup` starts the daemon, picks your agent and registers the repository; `ao task start --wait` hands over the work and confirms it started.

The app bundles the `ao` CLI and links it onto your `PATH` on first launch when it can; otherwise, on macOS it is at `/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao`. Signing in to a coding agent and to GitHub (`gh auth login`) still needs a person.

## Documentation

| Document | Start here when you need |
| :-- | :-- |
| [Product documentation](https://docs.orchestrator.inc) | Installation, agent setup, and day-to-day product usage. |
| [docs/documentation-map.md](docs/documentation-map.md) | Which docs are human-facing, which are machine-readable contracts, and which wins on drift. |
| [docs/architecture.md](docs/architecture.md) | Backend mental model, lifecycle, persistence, CDC, status derivation, and daemon boundaries. |
| [docs/backend-code-structure.md](docs/backend-code-structure.md) | Package ownership and where each backend concern belongs. |
| [docs/cli/README.md](docs/cli/README.md) | CLI behavior and daemon route mapping. |
| [docs/development.md](docs/development.md) | Prerequisites, build steps, running tests, and troubleshooting for local development. |
| [docs/STATUS.md](docs/STATUS.md) | What currently ships on `main` and what remains in flight. |

## Contributing

Start with the [development guide](docs/development.md) for prerequisites, local setup, and test commands. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and use [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) for bugs and feature requests.

### Report a bug

[Open a bug report](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml) from your own GitHub account. A few sentences on what you did and what went wrong are enough; version, OS, and repro steps help if you have them.

A local coding agent can help gather evidence with the [bug-triage skill](.agents/skills/bug-triage/SKILL.md); keep its logs and notes in attachments, and review the draft before submitting it yourself. Please don't have a bot file issues for you.

For help describing a problem, join the [bug-triaging channel on Discord](https://discord.com/channels/1476302178913357958/1491735678156013588). See [contribution guidance](CONTRIBUTING.md#bugs-and-features) for more detail.

## Community

Join [Discord](https://discord.com/invite/UZv7JjxbwG) for help and contributor discussion, follow [@useOrchestrator](https://x.com/useOrchestrator) for updates, or start a conversation in [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues).

## Star history

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="Star history chart for OrchestratorInc/agent-orchestrator" width="100%" />
  </picture>
</a>

## Product telemetry

Orchestrator.inc collects limited usage and reliability telemetry, never your code, prompts, agent conversations, or credentials. It includes an installation ID and your GitHub username; if you sign in to AO Cloud it also includes your AO Cloud user ID and the email address of that account, set once as a PostHog person property (never read from git config). Turn it all off in Settings > General > Privacy > Share usage analytics, which covers the desktop, the daemon, and a paired phone. [Learn exactly what we collect and how to opt out](docs/telemetry.md).

## License

Orchestrator.inc is available under the [Apache License 2.0](LICENSE).
