<div align="center">

<img src="../docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="96" height="96" />

### Orchestrator.inc

<h4>エージェントの子守りはもう終わり。本物の成果をマージしよう。</h4>

<p>
  ブランチ、レビュー、CI の失敗を管理しやすく保ちながら、複数のコーディングエージェントを一斉に動かせます。
</p>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](../LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<br />

[**Orchestrator.inc を入手**](https://orchestrator.inc/download/) &nbsp;&bull;&nbsp; [クイックスタート](#クイックスタート)<br />
[ドキュメント](https://docs.orchestrator.inc) · [リリース](https://github.com/OrchestratorInc/agent-orchestrator/releases) · [コントリビューション](../CONTRIBUTING.md) · [Discord](https://discord.com/invite/UZv7JjxbwG)

[English](../README.md) · [简体中文](README.zh-CN.md) · **日本語** · [한국어](README.ko.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português (Brasil)](README.pt-BR.md)

<br />

<img src="../docs/assets/readme/hero.png" alt="ワーカーセッションを現在の状態ごとに表示する Orchestrator.inc の Kanban" width="100%" />

</div>

<br />

## Orchestrator.inc を使う理由

1 つのコーディングエージェントなら、1 つのタスクを処理できます。しかし複数を動かすとなると、作業を分割し、ブランチの衝突を防ぎ、すべての変更を CI、レビュー、マージまで見届ける必要があります。Orchestrator.inc はそのためのデスクトップワークスペースです。ローカルプロジェクトでは、各ワーカーが手元のマシン上で専用の Git worktree を使って作業します。

## クイックスタート

ローカルでワーカーを 1 つ起動し、最初の差分を確認します。Git 2.25 以降が必要です。ワーカーのベースブランチ（通常はリモートのデフォルトブランチ）にすでに `README.md` があるローカルクローンを選んでください。ローカルにしかないコミットはワーカーの worktree に反映されないことがあります。

1. **[デスクトップアプリをダウンロード](https://orchestrator.inc/download/)** します。macOS、Windows、Linux 用のいずれかをインストールし、Orchestrator を開きます。アプリがローカルのデーモンを起動するので、`ao` CLI を使う必要はありません。
2. **コーディングエージェントを接続します。** 初期設定の **Harnesses** または **Settings → Agents** で、Claude Code や Codex などの[対応エージェント](#対応エージェント)をインストールし、サインインします。
3. **リポジトリを追加します。** 初期設定後に開くダイアログを使うか、**Projects** または **Orchestrators** の横にある **+** をクリックします。**On this computer** が表示されたら選択します。**New orchestrator** に **Start from scratch** がない場合は、**New project** があればそちらを使い、なければデスクトップアプリを更新してください。

   - **New project** — **Open a local folder**（**ローカルリポジトリを開く**）を選び、クローンしたフォルダーを指定します。必要に応じて **Create and start** をクリックします。
   - **New orchestrator** — **Start from scratch** を選び、**Continue** をクリックします。名前と目標を確認し、もう一度 **Continue** をクリックします。**Add a local folder**（**ローカルフォルダを追加**）を選び、クローンしたフォルダーだけを選択した状態で **Continue** をクリックします。

   **New orchestrator** には `origin` という名前のリモートが必要です。GitHub リポジトリを作成してコードをプッシュするよう求められたら、公開を避けるために **Pick another repo** を選びます。

4. **ワーカーを 1 つ起動します。** サイドバーでプロジェクトまたはオーケストレーターを右クリックし、**New task**（プロジェクトのボードでは **+ Task**）を選びます。実行先とエージェントを確認して、次のメッセージを送信します。

   > REPOS.md にリポジトリのフォルダーが記載されている場合は、その中で作業してください。README.md の冒頭付近に、このプロジェクトが何をするものかを説明する文を 1 文追加してください。変更するのはこのファイルだけです。コミット、プッシュ、プルリクエストの作成はしないでください。

5. **差分を確認します。** ワーカーのセッションで **Files → Changes → Uncommitted** を開き、リポジトリの `README.md` を選びます。差分に 1 文だけ追加され、元のチェックアウトに変更がないことを確認します。

**GitHub へのアクセス（任意）** エージェントが GitHub で Issue を読んだりプルリクエストを作成したりできるようにするには、[GitHub CLI](https://cli.github.com/) をインストールし、`gh auth login` でサインインしてください。

直接ダウンロードするには[インストール](#インストール)をご覧ください。タスクをプルリクエストのレビューまで進める手順は[クイックスタートの詳細版](https://docs.orchestrator.inc/quickstart/)にあります。

## 機能

### オーケストレーターがエージェント群を動かす

プロジェクトのメインエージェントに、作りたいものを伝えてください。作業を計画し、各パートごとに専用の worktree でワーカーを起動し、あなたの対応が必要なときだけ戻ってきます。

<img src="../docs/assets/readme/site/orchestrator.jpg" alt="請求機能を 3 つのワーカーに分割するオーケストレーター。各ワーカーは専用の worktree で異なるコーディングエージェントを使用" width="100%" />

### すべてのセッションをひとつのボードで

セッションはエージェント、PR、CI、レビューの状態に応じて自動でレーンに振り分けられ、あなたの対応が必要なものが常に上に来ます。

<img src="../docs/assets/readme/site/board.jpg" alt="Working、Needs you、In review、Ready to merge のレーンが並ぶ Kanban ボード" width="100%" />

### CI が失敗したら、担当のエージェントが直す

失敗したチェック、レビューコメント、マージコンフリクトは、PR が承認されるまでブランチを担当するワーカーへ戻されます。人がレビューする前に、レビュアーエージェントがすべての PR に目を通すこともできます。

<img src="../docs/assets/readme/site/feedback.jpg" alt="失敗したチェックとレビューコメントが Claude Code に戻され、修正がプッシュされるプルリクエストのタイムライン" width="100%" />

### 信頼しているエージェントをそのまま使う

タスクごとにエージェントとモデルを選び、構造化された Chat またはエージェント本来のターミナル UI で作業できます。各ワーカーには、アプリをプレビューしてテストするためのブラウザも用意されます。

#### 対応エージェント

以下の表はワーカーとして使えるエージェントの一覧です。各エージェントの Terminal UI、Chat、コードレビューへの対応状況は、[エージェントのセットアップガイド](https://docs.orchestrator.inc/plugins/agents)をご覧ください。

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
</table>

<br />

### Orchestrator for Mobile

デスクトップで動くエージェントをスマートフォンから操作できます。[iPhone](https://apps.apple.com/app/ao-mobile/id6792552173) または [Android](https://play.google.com/store/apps/details?id=aoagents.dev) 用のアプリをインストールしてください。デスクトップアプリで **Settings → Mobile** を開き、必要に応じて **Generate** を押して、スマートフォンで QR コードをスキャンします。外出先から使うには、パソコンへのリモートアクセスが必要です。

- **通知を受け取る**：エージェントに質問があるときや承認が必要なときに、プッシュ通知が届きます。
- **返信する**：チャットで答える、リクエストを承認する、またはエージェントのターミナルを開きます。
- **作業を始める**：新しいワーカーを作成し、エージェントとモデルを選びます。
- **レビューする**：プルリクエストとレビュアーの結果を確認します。

<img src="../docs/assets/readme/site/mobile.jpg" alt="どのメールプロバイダーを使うか尋ねるエージェントと、スマートフォンから送った返信を表示するモバイルアプリ" width="100%" />

### Cloud Agents

ホストされたワークスペースでもワーカーを実行できます。クラウドが利用できる場合は、**New project** で **Cloud** または **Orchestrator Cloud** を選びます。サインインして、アクセスが許可された GitHub リポジトリを選択します。

- **動き続ける**：ノート PC を閉じてもタスクは続きます。
- **進捗を追う**：デスクトップアプリからチャット、ファイル、ターミナルを開けます。
- **マシンには何も置かない**：コード、ワークツリー、エージェントはすべてクラウド上にあります。

セットアップは [Cloud ガイド](https://docs.orchestrator.inc/guides/cloud)を参照してください。

## インストール

[orchestrator.inc/download](https://orchestrator.inc/download/) または [GitHub Releases](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest) からダウンロードしてください。アプリは自動で更新されます。

| プラットフォーム | ダウンロード |
| :-- | :-- |
| **macOS** (Apple silicon) | [`Orchestrator-darwin-arm64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) |
| **macOS** (Intel) | [`Orchestrator-darwin-x64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) |
| **Windows** | [`agent-orchestrator-win32-x64.exe`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) |
| **Linux** (AppImage) | [`agent-orchestrator-linux-x64.AppImage`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) |
| **Linux** (Debian/Ubuntu) | [`agent-orchestrator-linux-x64.deb`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) |
| **Linux** (Fedora/RHEL) | [`agent-orchestrator-linux-x64.rpm`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) |

アプリを開いたら、[最初のワーカーを起動](#クイックスタート)しましょう。エージェントの設定方法やトラブルシューティングについては、[インストールガイド](https://docs.orchestrator.inc/installation/)をご覧ください。

### パッケージマネージャーでインストールする

以下のコマンドでも同じデスクトップアプリをインストールできます。

```bash
# macOS ではアプリをインストールし、`ao` にパスを通します
brew install --cask agent-orchestrator
```

```powershell
# Windows
winget install --id OrchestratorInc.AgentOrchestrator -e
```

### コーディングエージェントにインストールを依頼する

CLI を設定するには、コーディングエージェントに「Orchestrator をセットアップして」と頼み、[orchestrator.inc/install.md](https://orchestrator.inc/install.md) または[エージェント向けのセットアップガイド](https://docs.orchestrator.inc/agent-setup/)を渡します。サインインを求められたら、自分で行ってください。

デスクトップアプリには `ao` CLI が同梱されています。初回起動時に、可能であれば `PATH` の通った場所に `ao` へのリンクが作成されます。macOS で「アプリケーション」フォルダにインストールした場合、実行ファイルは `/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao` にあります。それ以外の場合は、[`ao` の場所](https://docs.orchestrator.inc/installation/#where-ao-is)をご覧ください。

macOS と Linux では、デスクトップアプリなしで `ao` をインストールできます。

```bash
curl -fsSL https://orchestrator.inc/cli/install.sh | sh
```

インストーラーは CLI を `~/.ao/host` に配置し、ほかのプログラムが使用していなければ `~/.local/bin/ao` を作成します。`~/.local/bin` が `PATH` に含まれていない場合や別の `ao` が優先される場合は、以降のコマンドの `ao` をインストーラーが表示したフルパスに置き換えてください。

Orchestrator のセッション外で、リポジトリのディレクトリから次のコマンドを実行します。

```bash
ao setup --json
```

`ao setup` はデーモンを起動します。すでに起動している場合はそのまま利用します。続いてツールを確認し、エージェントを選び、プロジェクトを登録します。セットアップの成功（`"ready": true`）を確認してから、次の例の依頼文を自分のタスクに書き換えて実行してください。

```bash
ao task start "ときどき失敗するログインテストを修正してください" --worker --wait
```

ボードの **New task** と同様に、`--worker` を付けると、1 つのワーカーに直接タスクを渡します。省略するとプロジェクトのオーケストレーターがタスクを受け取り、必要に応じて複数のワーカーに分担させます。`--wait` はタスクの開始を確認するまで待ちます。タスクの完了までは待ちません。

Orchestrator のセッション内でリポジトリを切り替えても、カレントディレクトリより `AO_PROJECT_ID` が優先されます。`install.md` の例に従い、新しいリポジトリの絶対パスを指定して `ao setup --path /absolute/path/to/repo --json` を実行します。成功したら、`ao task start` に `--project <project-id>` を追加し、`<project-id>` を出力の `project.id` の値に置き換えてください。

## ドキュメント

| ドキュメント | 次の情報が必要な場合 |
| :-- | :-- |
| [プロダクトドキュメント](https://docs.orchestrator.inc) | インストール、エージェントのセットアップ、日常的な製品の使い方。 |
| [docs/documentation-map.md](../docs/documentation-map.md) | どのドキュメントが人向けで、どれが機械可読な契約か、内容が食い違ったときにどちらが優先されるか。 |
| [docs/architecture.md](../docs/architecture.md) | バックエンドのメンタルモデル、ライフサイクル、永続化、CDC、ステータス導出、デーモン境界。 |
| [docs/backend-code-structure.md](../docs/backend-code-structure.md) | パッケージの所有範囲と、バックエンドの各関心事を配置する場所。 |
| [docs/cli/README.md](../docs/cli/README.md) | CLI の動作とデーモンルートの対応関係。 |
| [docs/development.md](../docs/development.md) | ローカル開発の前提条件、ビルド手順、テスト実行、トラブルシューティング。 |
| [docs/STATUS.md](../docs/STATUS.md) | `main` で現在提供されているものと、まだ進行中のもの。 |

## コントリビューション

前提条件、ローカル環境のセットアップ、テストコマンドについては、まず[開発ガイド](../docs/development.md)を確認してください。プルリクエストを作成する前に [CONTRIBUTING.md](../CONTRIBUTING.md) を読み、バグや機能リクエストには [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) を利用してください。

### バグを報告する

自分の GitHub アカウントから[バグ報告を作成](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml)してください。何をして何が起きたのかを数文書けば十分です。バージョン、OS、再現手順があればさらに役立ちます。

ローカルのコーディングエージェントに [bug-triage skill](../.agents/skills/bug-triage/SKILL.md) を使って証拠集めを手伝ってもらえます。エージェントのログやメモは添付ファイルにまとめ、自分で送信する前に下書きを確認してください。ボットに代理で Issue を登録させないでください。

問題の説明について助けが必要な場合は、[Discord の bug-triaging チャンネル](https://discord.com/channels/1476302178913357958/1491735678156013588)に参加してください。詳しくは[コントリビューションガイド](../CONTRIBUTING.md#bugs-and-features)を参照してください。

## コミュニティ

サポートやコントリビューター同士の議論には [Discord](https://discord.com/invite/UZv7JjxbwG) に参加し、最新情報は [@useOrchestrator](https://x.com/useOrchestrator) をフォローしてください。[GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) から会話を始めることもできます。

## Star 履歴

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="OrchestratorInc/agent-orchestrator の Star 履歴チャート" width="100%" />
  </picture>
</a>

## 製品テレメトリ

Orchestrator.inc は限定的な利用状況と信頼性のテレメトリを収集しますが、コード、プロンプト、エージェントとの会話、認証情報を収集することはありません。収集対象にはインストール ID と GitHub ユーザー名が含まれます。AO Cloud にサインインしている場合は、AO Cloud のユーザー ID とそのアカウントのメールアドレスも含まれます。メールアドレスは PostHog の person プロパティとして設定されます（Git の設定から読み取ることはありません）。Settings > General > Privacy で **Share usage analytics** をオフにすると、デスクトップとデーモンの利用状況の共有が停止します。ペアリングしたスマートフォンでは、次回の接続時に利用状況とエラー報告の送信が停止します。デスクトップとデーモンのエラー報告を停止するには、**Share error events** もオフにしてください。[収集内容とオプトアウト方法の詳細](../docs/telemetry.md)。

## ライセンス

Orchestrator.inc は [Apache License 2.0](../LICENSE) のもとで提供されています。
