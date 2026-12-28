<div align="center">

<img src="../docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="96" height="96" />

### Orchestrator.inc

<h4>别再照看智能体，开始合并真正的成果。</h4>

<p>
  运行一整支编程智能体队伍，同时让分支、评审和 CI 失败始终可控。
</p>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](../LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<br />

[**获取 Orchestrator.inc**](https://orchestrator.inc/download/) &nbsp;&bull;&nbsp; [快速开始](#快速开始)<br />
[文档](https://docs.orchestrator.inc) · [版本](https://github.com/OrchestratorInc/agent-orchestrator/releases) · [参与贡献](../CONTRIBUTING.md) · [Discord](https://discord.com/invite/UZv7JjxbwG)

[English](../README.md) · **简体中文** · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português (Brasil)](README.pt-BR.md)

<br />

<img src="../docs/assets/readme/hero.png" alt="Orchestrator.inc 看板，按实时状态分组显示 worker 会话" width="100%" />

</div>

<br />

## 为什么选择 Orchestrator.inc

一个编程智能体可以完成一项任务。同时运行多个智能体，就意味着要拆分工作、避免分支冲突，并跟踪每项变更走完 CI、评审和合并。Orchestrator.inc 正是为此打造的桌面工作区。在本地项目中，每个 worker 都在你的电脑上使用独立的 Git worktree。

## 快速开始

在本地启动一个 worker，查看它的首次改动。你需要 Git 2.25 或更高版本。请选择一个本地克隆，确保 worker 的基准分支（通常是远程仓库的默认分支）中已有 `README.md`。仅存在于本地的提交可能不会出现在 worker 的 worktree 中。

1. **[下载桌面应用](https://orchestrator.inc/download/)**，选择适用于 macOS、Windows 或 Linux 的版本，安装后打开 Orchestrator。应用会启动本地守护进程，无需使用 `ao` 命令行工具。
2. **连接编程智能体。** 在初始设置的 **Harnesses** 或 **Settings → Agents** 中安装并登录[支持的智能体](#支持的智能体)，例如 Claude Code 或 Codex。
3. **添加仓库。** 使用初始设置完成后弹出的对话框，或点击 **Projects** 或 **Orchestrators** 旁的 **+**。如果看到 **On this computer**，请选择它。

   - **New project** — 选择 **Open a local folder**（**打开本地仓库**），然后选中克隆到本地的仓库。若有提示，点击 **Create and start**。
   - **New orchestrator** — 如果看到 **Start from scratch**，请选择它，完成名称和目标设置后选择 **Add a local folder**。否则，点击 **Create orchestrator**，再点击 **Open a local folder**。确保只选中了你克隆的仓库，然后点击 **Continue**。

   使用 **New orchestrator** 时，需要配置名为 `origin` 的远程仓库。如果系统提示你创建 GitHub 仓库并推送代码，请选择 **Pick another repo**，以免发布代码。

4. **启动一个 worker。** 在侧边栏中右键点击项目或编排器，选择 **New task**（在项目看板上点击 **+ Task**）。确认任务的执行位置和智能体后，发送以下提示词。

   > 如果 REPOS.md 列出了仓库目录，请在该目录中工作。在 README.md 开头附近添加一句话，说明这个项目的用途。只修改这个文件。不要提交、推送或创建拉取请求。

5. **查看差异。** 在 worker 会话中打开 **Files → Changes → Uncommitted**，选择仓库中的 `README.md`。确认只新增了一句话，并且原来的工作目录没有变化。

**访问 GitHub（可选）** 如需让智能体在 GitHub 上阅读议题或创建拉取请求，请安装 [GitHub CLI](https://cli.github.com/)，然后运行 `gh auth login` 登录。

直接下载链接见[安装](#安装)。如需将任务推进到拉取请求评审阶段，请参阅[完整的快速开始指南](https://docs.orchestrator.inc/quickstart/)。

## 功能

### 编排器统领整支队伍

告诉项目的主智能体你想构建什么。它会规划工作，为每个部分在独立的 worktree 中启动一个 worker，只在需要你时才回来找你。

<img src="../docs/assets/readme/site/orchestrator.jpg" alt="编排器将一个计费功能拆分给三个 worker，每个 worker 在各自的 worktree 中使用不同的编程智能体" width="100%" />

### 一个看板，管理所有会话

会话会根据智能体、PR、CI 和评审状态自动归入各个泳道，需要你处理的内容始终排在最上面。

<img src="../docs/assets/readme/site/board.jpg" alt="包含 Working、Needs you、In review 和 Ready to merge 泳道的看板" width="100%" />

### CI 失败，由对应的智能体修复

失败的检查、评审意见和合并冲突会交还给负责该分支的 worker，直到 PR 获得批准。评审智能体可以在人工评审之前先审阅每个 PR。

<img src="../docs/assets/readme/site/feedback.jpg" alt="拉取请求时间线：失败的检查和评审意见被交还给 Claude Code，由它推送修复" width="100%" />

### 使用你已经信任的智能体

为每项任务选择智能体和模型，然后在结构化 Chat 或智能体原生的终端界面中工作。每个 worker 还配有一个浏览器，用于预览和测试其应用。

#### 支持的智能体

各智能体对 Worker、Chat 和评审者的支持情况不同；当前的支持矩阵请查看[智能体设置指南](https://docs.orchestrator.inc/plugins/agents)。 `v0.16.3-rc.1` 新增了对 Freebuff 和 Perplexity 的支持。

<table>
  <tr valign="middle">
    <td width="33%" valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/claude-code.svg" alt="Claude Code" width="24" height="24" align="middle" /> &nbsp; <b>Claude Code</b></td>
    <td width="33%" valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/codex.svg" alt="Codex" width="24" height="24" align="middle" /> &nbsp; <b>Codex</b></td>
    <td width="33%" valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/cursor-dark.svg" /><img src="../frontend/src/renderer/assets/agents/cursor-light.svg" alt="Cursor" width="24" height="24" align="middle" /></picture> &nbsp; <b>Cursor</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/opencode-dark.svg" /><img src="../frontend/src/renderer/assets/agents/opencode-light.svg" alt="opencode" width="24" height="24" align="middle" /></picture> &nbsp; <b>opencode</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/aider.svg" alt="Aider" width="24" height="24" align="middle" /> &nbsp; <b>Aider</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/copilot-dark.svg" /><img src="../frontend/src/renderer/assets/agents/copilot-light.svg" alt="GitHub Copilot" width="24" height="24" align="middle" /></picture> &nbsp; <b>GitHub Copilot</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/grok-dark.svg" /><img src="../frontend/src/renderer/assets/agents/grok-light.svg" alt="Grok Build" width="24" height="24" align="middle" /></picture> &nbsp; <b>Grok Build</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/kimi-dark.svg" /><img src="../frontend/src/renderer/assets/agents/kimi-light.svg" alt="Kimi" width="24" height="24" align="middle" /></picture> &nbsp; <b>Kimi</b></td>
    <td valign="middle" nowrap><img src="../docs/assets/readme/agents/pi-coding-agent.svg" alt="Pi" width="24" height="24" align="middle" /> &nbsp; <b>Pi</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/amp-dark.svg" /><img src="../frontend/src/renderer/assets/agents/amp-light.svg" alt="Amp" width="24" height="24" align="middle" /></picture> &nbsp; <b>Amp</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/auggie-dark.svg" /><img src="../frontend/src/renderer/assets/agents/auggie-light.svg" alt="Auggie" width="24" height="24" align="middle" /></picture> &nbsp; <b>Auggie</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/droid-dark.svg" /><img src="../frontend/src/renderer/assets/agents/droid-light.svg" alt="Droid" width="24" height="24" align="middle" /></picture> &nbsp; <b>Droid</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/crush.svg" alt="Crush" width="24" height="24" align="middle" /> &nbsp; <b>Crush</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/cline-dark.svg" /><img src="../frontend/src/renderer/assets/agents/cline-light.svg" alt="Cline" width="24" height="24" align="middle" /></picture> &nbsp; <b>Cline</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/goose-dark.svg" /><img src="../frontend/src/renderer/assets/agents/goose-light.svg" alt="Goose" width="24" height="24" align="middle" /></picture> &nbsp; <b>Goose</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/qwen-dark.svg" /><img src="../frontend/src/renderer/assets/agents/qwen-light.svg" alt="Qwen Code" width="24" height="24" align="middle" /></picture> &nbsp; <b>Qwen Code</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/continue-dark.svg" /><img src="../frontend/src/renderer/assets/agents/continue-light.svg" alt="Continue" width="24" height="24" align="middle" /></picture> &nbsp; <b>Continue</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/devin-dark.svg" /><img src="../frontend/src/renderer/assets/agents/devin-light.svg" alt="Devin" width="24" height="24" align="middle" /></picture> &nbsp; <b>Devin</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/kiro.svg" alt="Kiro" width="24" height="24" align="middle" /> &nbsp; <b>Kiro</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/kilocode-dark.svg" /><img src="../frontend/src/renderer/assets/agents/kilocode-light.svg" alt="Kilo Code" width="24" height="24" align="middle" /></picture> &nbsp; <b>Kilo Code</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/vibe.svg" alt="Mistral Vibe" width="24" height="24" align="middle" /> &nbsp; <b>Mistral Vibe</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/muse.svg" alt="Muse Code" width="24" height="24" align="middle" /> &nbsp; <b>Muse Code</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/agy.svg" alt="Agy" width="24" height="24" align="middle" /> &nbsp; <b>Agy</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../docs/assets/readme/agents/autohand-stacked-dark.png" /><img src="../docs/assets/readme/agents/autohand-stacked-light.png" alt="Autohand" width="24" height="24" align="middle" /></picture> <b>Autohand</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/kimchi.svg" alt="Kimchi" width="24" height="24" align="middle" /> &nbsp; <b>Kimchi</b></td>
    <td valign="middle" nowrap><img src="../docs/assets/readme/agents/prime-agent.svg" alt="Prime Agent" width="24" height="24" align="middle" /> &nbsp; <b>Prime Agent</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/omp.svg" alt="OMP" width="24" height="24" align="middle" /> &nbsp; <b>OMP</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/fx-dark.svg" /><img src="../frontend/src/renderer/assets/agents/fx-light.svg" alt="fx" width="24" height="24" align="middle" /></picture> &nbsp; <b>fx</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/unreal-agent-dark.png" /><img src="../frontend/src/renderer/assets/agents/unreal-agent-light.png" alt="Unreal Agent" width="24" height="24" align="middle" /></picture> &nbsp; <b>Unreal Agent</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/mimo-code.svg" alt="MiMo Code" width="24" height="24" align="middle" /> &nbsp; <b>MiMo Code</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/gemini.svg" alt="Gemini CLI" width="24" height="24" align="middle" /> &nbsp; <b>Gemini CLI</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/deepseek-harness-dark.svg" /><img src="../frontend/src/renderer/assets/agents/deepseek-harness-light.svg" alt="DeepSeek" width="24" height="24" align="middle" /></picture> &nbsp; <b>DeepSeek</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/opencode-dark.svg" /><img src="../frontend/src/renderer/assets/agents/opencode-light.svg" alt="OpenCode 2" width="24" height="24" align="middle" /></picture> &nbsp; <b>OpenCode 2</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/codewhale-dark.svg" /><img src="../frontend/src/renderer/assets/agents/codewhale-light.svg" alt="Codewhale" width="24" height="24" align="middle" /></picture> &nbsp; <b>Codewhale</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/command-code-dark.svg" /><img src="../frontend/src/renderer/assets/agents/command-code-light.svg" alt="Command Code" width="24" height="24" align="middle" /></picture> &nbsp; <b>Command Code</b></td>
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/openhands-dark.svg" /><img src="../frontend/src/renderer/assets/agents/openhands-light.svg" alt="OpenHands" width="24" height="24" align="middle" /></picture> &nbsp; <b>OpenHands</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/hermes.png" alt="Hermes Agent" width="24" height="24" align="middle" /> &nbsp; <b>Hermes Agent</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/tau.png" alt="Tau" width="24" height="24" align="middle" /> &nbsp; <b>Tau</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/mastra-code.svg" alt="Mastra Code" width="24" height="24" align="middle" /> &nbsp; <b>Mastra Code</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/open-interpreter-dark.svg" /><img src="../frontend/src/renderer/assets/agents/open-interpreter.svg" alt="Open Interpreter" width="24" height="24" align="middle" /></picture> &nbsp; <b>Open Interpreter</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/minimax-code.svg" alt="MiniMax Code" width="24" height="24" align="middle" /> &nbsp; <b>MiniMax Code</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/memcode.png" alt="memcode" width="24" height="24" align="middle" /> &nbsp; <b>memcode</b></td>
  </tr>
  <tr valign="middle">
    <td valign="middle" nowrap><picture><source media="(prefers-color-scheme: dark)" srcset="../frontend/src/renderer/assets/agents/docker-agent-dark.svg" /><img src="../frontend/src/renderer/assets/agents/docker-agent-light.svg" alt="Docker Agent" width="24" height="24" align="middle" /></picture> &nbsp; <b>Docker Agent</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/stakpak.png" alt="Stakpak" width="24" height="24" align="middle" /> &nbsp; <b>Stakpak</b></td>
    <td valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/perplexity.svg" alt="Perplexity" width="24" height="24" align="middle" /> &nbsp; <b>Perplexity</b></td>
  </tr>
  <tr valign="middle">
    <td colspan="3" valign="middle" nowrap><img src="../frontend/src/renderer/assets/agents/freebuff.png" alt="Freebuff" width="24" height="24" align="middle" /> &nbsp; <b>Freebuff</b></td>
  </tr>
</table>

<br />

### Orchestrator for Mobile

用手机操控在桌面端运行的智能体。安装适用于 [iPhone](https://apps.apple.com/app/ao-mobile/id6792552173) 或 [Android](https://play.google.com/store/apps/details?id=aoagents.dev) 的应用。在桌面应用中打开 **Settings → Mobile**，如有需要，点击 **Generate**，然后用手机扫描二维码。外出时需要能远程访问这台电脑。

- **接收提醒**：智能体有问题或需要批准时，会收到推送通知。
- **回复**：在聊天中回答、批准请求，或打开智能体的终端。
- **开始工作**：创建新的工作者，并选择其智能体和模型。
- **评审**：查看拉取请求和评审者结果。

<img src="../docs/assets/readme/site/mobile.jpg" alt="移动应用中，一个智能体询问要使用哪家邮件服务商，以及从手机发送的回复" width="100%" />

### Cloud Agents

你也可以在托管的工作区中运行 worker。如果已开通云端功能，请在 **New project** 中选择 **Cloud** 或 **Orchestrator Cloud**，登录后选择已授权的 GitHub 仓库。

- **持续运行**：合上笔记本，任务也会继续。
- **随时跟进**：在桌面应用中打开聊天、文件和终端。
- **本机不留任何东西**：代码、工作树和智能体全部在云端。

设置方法请参阅 [Cloud 指南](https://docs.orchestrator.inc/guides/cloud)。

## 安装

从 [orchestrator.inc/download](https://orchestrator.inc/download/) 或 [GitHub Releases](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest) 下载。应用会自动更新。

| 平台 | 下载 |
| :-- | :-- |
| **macOS**（Apple 芯片） | [`Orchestrator-darwin-arm64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) |
| **macOS**（Intel） | [`Orchestrator-darwin-x64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) |
| **Windows** | [`agent-orchestrator-win32-x64.exe`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) |
| **Linux**（AppImage） | [`agent-orchestrator-linux-x64.AppImage`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) |
| **Linux**（Debian/Ubuntu） | [`agent-orchestrator-linux-x64.deb`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) |
| **Linux**（Fedora/RHEL） | [`agent-orchestrator-linux-x64.rpm`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) |

打开 Orchestrator.inc，并选择你希望它管理的仓库。桌面应用内置了 `ao` 命令行工具，会自动启动守护进程。有关智能体 CLI 的设置和故障排除，请参阅[安装指南](https://docs.orchestrator.inc/installation)。

## 文档

| 文档 | 需要以下内容时从这里开始 |
| :-- | :-- |
| [产品文档](https://docs.orchestrator.inc) | 安装、智能体设置和日常产品使用。 |
| [docs/documentation-map.md](../docs/documentation-map.md) | 哪些文档面向人阅读，哪些是机器可读的契约，以及内容不一致时以哪个为准。 |
| [docs/architecture.md](../docs/architecture.md) | 后端心智模型、生命周期、持久化、CDC、状态推导和守护进程边界。 |
| [docs/backend-code-structure.md](../docs/backend-code-structure.md) | 包职责以及各项后端关注点应归属的位置。 |
| [docs/cli/README.md](../docs/cli/README.md) | CLI 行为和守护进程路由映射。 |
| [docs/development.md](../docs/development.md) | 本地开发的先决条件、构建步骤、测试运行方法和故障排除。 |
| [docs/STATUS.md](../docs/STATUS.md) | `main` 当前已提供的功能和尚在开发中的内容。 |

## 参与贡献

请先阅读[开发指南](../docs/development.md)，了解先决条件、本地设置和测试命令。提交拉取请求前请阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)，并通过 [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) 报告 bug 和提出功能请求。

### 报告 bug

请使用你自己的 GitHub 账号[提交 bug 报告](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml)。用几句话说明你做了什么、出了什么问题即可；如果有版本、操作系统和复现步骤，也会很有帮助。

本地编程智能体可以借助 [bug-triage skill](../.agents/skills/bug-triage/SKILL.md) 帮你收集证据；请把它的日志和笔记放在附件中，并在自行提交前检查草稿。请不要让机器人代你提交 issue。

如果需要帮助描述问题，可以加入 [Discord 上的 bug-triaging 频道](https://discord.com/channels/1476302178913357958/1491735678156013588)。更多信息请参阅[贡献指南](../CONTRIBUTING.md#bugs-and-features)。

## 社区

加入 [Discord](https://discord.com/invite/UZv7JjxbwG) 获取帮助并参与贡献者讨论，关注 [@useOrchestrator](https://x.com/useOrchestrator) 了解最新动态，或在 [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) 中发起讨论。

## Star 历史

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="OrchestratorInc/agent-orchestrator 的 Star 历史图表" width="100%" />
  </picture>
</a>

## 产品遥测

Orchestrator.inc 收集有限的使用情况和可靠性遥测数据，绝不收集你的代码、提示词、智能体对话或凭据。这些数据包括安装 ID 和你的 GitHub 用户名；如果你登录了 AO Cloud，还会包括你的 AO Cloud 用户 ID 和该账号的电子邮件地址。邮箱地址会作为用户属性记录在 PostHog 中（绝不会从 Git 配置中读取）。在 Settings > General > Privacy 中关闭 **Share usage analytics**，即可停止共享桌面端和守护进程的使用数据。已配对的手机下次连接时会停止发送使用数据和错误报告。要停止发送桌面端和守护进程的错误报告，还需关闭 **Share error events**。[详细了解我们收集哪些数据以及如何选择退出](../docs/telemetry.md)。

## 许可证

Orchestrator.inc 基于 [Apache License 2.0](../LICENSE) 提供。
