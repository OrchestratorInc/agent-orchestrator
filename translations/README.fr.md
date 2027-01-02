<div align="center">

<img src="../docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="96" height="96" />

### Orchestrator.inc

<h4>Arrêtez de surveiller vos agents. Commencez à fusionner du vrai travail.</h4>

<p>
  Pilotez une flotte d'agents de développement tout en gardant la maîtrise des branches, des revues et des échecs de CI.
</p>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](../LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<br />

[**Télécharger Orchestrator.inc**](https://orchestrator.inc/download/) &nbsp;&bull;&nbsp; [Démarrage rapide](#démarrage-rapide)<br />
[Documentation](https://docs.orchestrator.inc) · [Versions](https://github.com/OrchestratorInc/agent-orchestrator/releases) · [Contribuer](../CONTRIBUTING.md) · [Discord](https://discord.com/invite/UZv7JjxbwG)

[English](../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · **Français** · [Deutsch](README.de.md) · [Português (Brasil)](README.pt-BR.md)

<br />

<img src="../docs/assets/readme/hero.png" alt="Kanban d'Orchestrator.inc montrant les sessions de workers regroupées selon leur état en direct" width="100%" />

</div>

<br />

## Pourquoi Orchestrator.inc

Un agent de développement peut prendre en charge une tâche. En faire tourner plusieurs implique de découper le travail, d'éviter les collisions entre branches et de suivre chaque changement à travers la CI, la revue et la fusion. Orchestrator.inc propose un espace de travail de bureau conçu pour cela. Pour les projets locaux, chaque worker travaille dans son propre worktree Git sur votre machine.

## Démarrage rapide

Lancez un worker local et vérifiez son premier diff. Il vous faut Git 2.25 ou une version ultérieure. Choisissez un clone local où la branche de base du worker (généralement la branche par défaut du dépôt distant) contient déjà `README.md`. Les commits uniquement locaux peuvent être absents du worktree du worker.

1. **[Téléchargez l'application de bureau](https://orchestrator.inc/download/)** pour macOS, Windows ou Linux, installez-la et ouvrez Orchestrator. L'application démarre le daemon local. Vous n'avez pas besoin de la CLI `ao`.
2. **Connectez un agent de développement.** Installez un [agent pris en charge](#agents-pris-en-charge) comme Claude Code ou Codex et connectez-vous à votre compte dans **Harnesses** lors de la configuration ou dans **Settings → Agents**.
3. **Ajoutez votre dépôt.** Utilisez la boîte de dialogue qui s'ouvre après la configuration ou cliquez sur **+** à côté de **Projects** ou de **Orchestrators**. Choisissez **On this computer** si cette option est proposée. Si **New orchestrator** ne propose pas **Start from scratch**, utilisez **New project** si cette option est disponible ou mettez à jour l’application de bureau.

   - **New project** — Choisissez **Open a local folder** (**Ouvrir un dépôt local**) et sélectionnez votre clone. Cliquez sur **Create and start** si l'application vous le demande.
   - **New orchestrator** — Sélectionnez **Start from scratch**, puis cliquez sur **Continue**. Vérifiez le nom et l’objectif, puis cliquez à nouveau sur **Continue**. Choisissez **Add a local folder** (**Ajouter un dossier local**). Gardez uniquement votre clone sélectionné et cliquez sur **Continue**.

   **New orchestrator** nécessite un dépôt distant nommé `origin`. Si l'application vous propose de créer un dépôt GitHub et d'y pousser votre code, choisissez **Pick another repo** pour éviter de le publier.

4. **Lancez un seul worker.** Dans la barre latérale, faites un clic droit sur votre projet ou votre orchestrateur et choisissez **New task** (**+ Task** sur le tableau du projet). Vérifiez la destination et l'agent, puis envoyez ce message.

   > Si REPOS.md indique un dossier pour le dépôt, travaille dans ce dossier. Ajoute au début de README.md une phrase qui explique ce que fait le projet. Ne modifie que ce fichier. Ne fais ni commit ni push et n'ouvre pas de pull request.

5. **Vérifiez le diff.** Dans la session du worker, ouvrez **Files → Changes → Uncommitted** et sélectionnez le fichier `README.md` de votre dépôt. Le diff devrait montrer une nouvelle phrase. Votre copie de travail d'origine devrait rester intacte.

**Accès facultatif à GitHub.** Pour que votre agent puisse lire des issues ou ouvrir des pull requests sur GitHub, installez la [CLI GitHub](https://cli.github.com/) et connectez-vous avec `gh auth login`.

Consultez la section [Installation](#installation) pour les téléchargements directs ou suivez le [guide de démarrage rapide complet](https://docs.orchestrator.inc/quickstart/) pour mener une tâche jusqu'à la revue de la pull request.

## Fonctionnalités

### L'orchestrateur pilote la flotte

Dites à l'agent principal d'un projet ce que vous voulez construire. Il planifie le travail, lance un worker pour chaque partie dans son propre worktree et ne revient vers vous que lorsque quelque chose requiert votre attention.

<img src="../docs/assets/readme/site/orchestrator.jpg" alt="L'orchestrateur découpe une fonctionnalité de facturation en trois workers, chacun dans son propre worktree avec un agent de développement différent" width="100%" />

### Un seul tableau pour toutes les sessions

Les sessions se rangent d'elles-mêmes dans des colonnes en fonction de l'agent, de sa PR, de la CI et des revues, pour que tout ce qui vous attend reste en haut.

<img src="../docs/assets/readme/site/board.jpg" alt="Le tableau Kanban avec les colonnes Working, Needs you, In review et Ready to merge" width="100%" />

### La CI échoue, le bon agent corrige

Les vérifications en échec, les commentaires de revue et les conflits de fusion sont renvoyés au worker propriétaire de la branche jusqu'à l'approbation de la PR. Un agent relecteur peut lire chaque PR avant qu'un humain ne s'en charge.

<img src="../docs/assets/readme/site/feedback.jpg" alt="La chronologie d'une pull request où une vérification en échec et un commentaire de revue sont renvoyés à Claude Code, qui pousse un correctif" width="100%" />

### Utilisez l'agent en qui vous avez déjà confiance

Choisissez l'agent et le modèle pour chaque tâche, puis travaillez dans le Chat structuré ou dans l'interface de terminal native de l'agent. Chaque worker dispose aussi d'un navigateur pour prévisualiser et tester son application.

#### Agents pris en charge

Le tableau présente les agents que vous pouvez utiliser comme workers. Consultez les [guides de configuration des agents](https://docs.orchestrator.inc/plugins/agents) pour savoir lesquels prennent en charge Terminal UI, Chat et la revue de code.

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

Pilotez depuis votre téléphone les agents qui tournent sur votre ordinateur. Installez l'application pour [iPhone](https://apps.apple.com/app/ao-mobile/id6792552173) ou [Android](https://play.google.com/store/apps/details?id=aoagents.dev). Dans l'application de bureau, ouvrez **Settings → Mobile**, cliquez sur **Generate** si nécessaire et scannez le QR code avec votre téléphone. En déplacement, il vous faut un accès à distance à votre ordinateur.

- **Alertes.** Une notification push vous prévient quand un agent a une question ou attend une approbation.
- **Réponses.** Répondez dans le chat, approuvez la demande ou ouvrez le terminal de l'agent.
- **Nouveau travail.** Créez un worker et choisissez son agent et son modèle.
- **Revue.** Consultez les pull requests et les résultats du relecteur.

<img src="../docs/assets/readme/site/mobile.jpg" alt="L'application mobile montrant un agent qui demande quel fournisseur de messagerie utiliser et la réponse envoyée depuis le téléphone" width="100%" />

### Cloud Agents

Vous pouvez exécuter des workers dans des espaces de travail hébergés. Si le cloud est disponible, ouvrez **New project** et choisissez **Cloud** ou **Orchestrator Cloud**. Connectez-vous et sélectionnez un dépôt GitHub autorisé.

- **Toujours actif.** Les tâches continuent, même ordinateur portable fermé.
- **Suivi en direct.** Ouvrez le chat, les fichiers et le terminal depuis l'application de bureau.
- **Rien sur votre machine.** Le code, les worktrees et les agents se trouvent entièrement dans le cloud.

Consultez le [guide Cloud](https://docs.orchestrator.inc/guides/cloud) pour la configuration.

## Installation

Téléchargez l'application depuis [orchestrator.inc/download](https://orchestrator.inc/download/) ou les [GitHub Releases](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest). Elle se met à jour automatiquement.

| Plateforme | Téléchargement |
| :-- | :-- |
| **macOS** (Apple silicon) | [`Orchestrator-darwin-arm64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) |
| **macOS** (Intel) | [`Orchestrator-darwin-x64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) |
| **Windows** | [`agent-orchestrator-win32-x64.exe`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) |
| **Linux** (AppImage) | [`agent-orchestrator-linux-x64.AppImage`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) |
| **Linux** (Debian/Ubuntu) | [`agent-orchestrator-linux-x64.deb`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) |
| **Linux** (Fedora/RHEL) | [`agent-orchestrator-linux-x64.rpm`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) |

Ouvrez l’application et [lancez votre premier worker](#démarrage-rapide). Le [guide d’installation](https://docs.orchestrator.inc/installation/) explique comment configurer les agents et résoudre les problèmes courants.

### Installer avec un gestionnaire de paquets

Ces commandes installent la même application de bureau.

```bash
# macOS – installe l’application et ajoute `ao` au `PATH`
brew install --cask agent-orchestrator
```

```powershell
# Windows
winget install --id OrchestratorInc.AgentOrchestrator -e
```

### Installer avec votre agent de développement

Pour configurer la CLI, demandez à votre agent de développement de configurer Orchestrator et indiquez-lui [orchestrator.inc/install.md](https://orchestrator.inc/install.md) ou le [guide de configuration pour les agents](https://docs.orchestrator.inc/agent-setup/). Si une connexion est requise, authentifiez-vous vous-même.

L’application de bureau inclut la CLI `ao` et l’ajoute si possible au `PATH` au premier lancement. Sous macOS, si vous avez installé l’application dans Applications, l’exécutable se trouve dans `/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao`. Pour les autres installations, consultez la section [Où trouver `ao`](https://docs.orchestrator.inc/installation/#where-ao-is).

Sous macOS et Linux, vous pouvez installer `ao` sans l’application de bureau.

```bash
curl -fsSL https://orchestrator.inc/cli/install.sh | sh
```

Le programme d’installation place la CLI dans `~/.ao/host` et crée `~/.local/bin/ao` sauf si un autre programme occupe déjà ce chemin. Si `~/.local/bin` ne figure pas dans le `PATH` ou si un autre `ao` est prioritaire, remplacez `ao` dans les commandes suivantes par le chemin complet affiché par le programme d’installation.

En dehors d’une session Orchestrator, exécutez cette commande depuis votre dépôt.

```bash
ao setup --json
```

`ao setup` démarre le daemon ou réutilise celui qui est déjà en cours d’exécution, vérifie vos outils, sélectionne un agent et enregistre le projet. Ne lancez la tâche qu’une fois la configuration réussie (`"ready": true`). Remplacez la tâche d’exemple par la vôtre.

```bash
ao task start "Corrige le test de connexion qui échoue par intermittence" --worker --wait
```

Comme **New task** sur le tableau, `--worker` confie la tâche directement à un seul worker. Sans `--worker`, l’orchestrateur du projet reçoit la tâche et peut la répartir entre plusieurs workers. `--wait` attend la confirmation du démarrage de la tâche. Celle-ci peut encore être en cours.

Si vous changez de dépôt pendant une session Orchestrator, `AO_PROJECT_ID` a priorité sur le répertoire courant. Exécutez `ao setup --path /absolute/path/to/repo --json` avec le chemin absolu du nouveau dépôt comme indiqué dans `install.md`. Une fois la configuration réussie, ajoutez `--project <project-id>` à `ao task start` et remplacez `<project-id>` par la valeur de `project.id` renvoyée par la commande de configuration.

## Documentation

| Document | Commencez ici pour |
| :-- | :-- |
| [Documentation produit](https://docs.orchestrator.inc) | Installation, configuration des agents et utilisation quotidienne du produit. |
| [docs/documentation-map.md](../docs/documentation-map.md) | Quels documents s'adressent aux humains, lesquels sont des contrats lisibles par machine, et lequel fait foi en cas de divergence. |
| [docs/architecture.md](../docs/architecture.md) | Modèle mental du backend, cycle de vie, persistance, CDC, dérivation de l'état et limites du daemon. |
| [docs/backend-code-structure.md](../docs/backend-code-structure.md) | Responsabilité des paquets et emplacement de chaque domaine du backend. |
| [docs/cli/README.md](../docs/cli/README.md) | Comportement de la CLI et correspondance avec les routes du daemon. |
| [docs/development.md](../docs/development.md) | Prérequis, étapes de compilation, exécution des tests et dépannage pour le développement local. |
| [docs/STATUS.md](../docs/STATUS.md) | Ce qui est actuellement livré sur `main` et ce qui reste en cours. |

## Contribuer

Commencez par le [guide de développement](../docs/development.md) pour connaître les prérequis, la configuration locale et les commandes de test. Lisez [CONTRIBUTING.md](../CONTRIBUTING.md) avant d'ouvrir une pull request et utilisez les [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) pour les bugs et les demandes de fonctionnalités.

### Signaler un bug

[Ouvrez un rapport de bug](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml) depuis votre propre compte GitHub. Quelques phrases sur ce que vous avez fait et ce qui s'est mal passé suffisent ; la version, le système d'exploitation et les étapes de reproduction sont utiles si vous les avez.

Un agent de développement local peut vous aider à recueillir des éléments avec la [skill de triage des bugs](../.agents/skills/bug-triage/SKILL.md) ; placez ses journaux et ses notes en pièces jointes, et relisez le brouillon avant de l'envoyer vous-même. Merci de ne pas confier la création d'issues à un bot.

Pour obtenir de l'aide afin de décrire un problème, rejoignez le [canal de triage des bugs sur Discord](https://discord.com/channels/1476302178913357958/1491735678156013588). Consultez le [guide de contribution](../CONTRIBUTING.md#bugs-and-features) pour plus de détails.

## Communauté

Rejoignez [Discord](https://discord.com/invite/UZv7JjxbwG) pour obtenir de l'aide et échanger avec les contributeurs, suivez [@useOrchestrator](https://x.com/useOrchestrator) pour les nouveautés ou lancez une discussion dans les [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues).

## Historique des étoiles

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="Graphique de l'historique des étoiles d'OrchestratorInc/agent-orchestrator" width="100%" />
  </picture>
</a>

## Télémétrie produit

Orchestrator.inc collecte une télémétrie limitée d'usage et de fiabilité, jamais votre code, vos prompts, vos conversations avec les agents ni vos identifiants de connexion. Elle inclut un identifiant d'installation et votre nom d'utilisateur GitHub ; si vous vous connectez à AO Cloud, elle inclut aussi votre identifiant utilisateur AO Cloud et l'adresse e-mail de ce compte, enregistrée comme propriété de personne dans PostHog (jamais lue depuis la configuration Git). Dans Settings > General > Privacy, désactivez **Share usage analytics** pour arrêter le partage des données d'usage de l'application de bureau et du daemon. À sa prochaine connexion, le téléphone associé cessera d'envoyer les données d'usage et les rapports d'erreur. Pour arrêter l'envoi des rapports d'erreur de l'application de bureau et du daemon, désactivez **Share error events**. [Découvrez précisément ce que nous collectons et comment la désactiver](../docs/telemetry.md).

## Licence

Orchestrator.inc est disponible sous [licence Apache 2.0](../LICENSE).
