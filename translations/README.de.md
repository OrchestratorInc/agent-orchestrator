<div align="center">

<img src="../docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="96" height="96" />

### Orchestrator.inc

<h4>Schluss mit dem Babysitten von Agenten. Echte Arbeit mergen.</h4>

<p>
  Betreibe eine ganze Flotte von Coding-Agenten und behalte Branches, Reviews und CI-Fehler trotzdem im Griff.
</p>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](../LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<br />

[**Orchestrator.inc holen**](https://orchestrator.inc/download/) &nbsp;&bull;&nbsp; [Schnellstart](#schnellstart)<br />
[Dokumentation](https://docs.orchestrator.inc) · [Releases](https://github.com/OrchestratorInc/agent-orchestrator/releases) · [Mitwirken](../CONTRIBUTING.md) · [Discord](https://discord.com/invite/UZv7JjxbwG)

[English](../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Français](README.fr.md) · **Deutsch** · [Português (Brasil)](README.pt-BR.md)

<br />

<img src="../docs/assets/readme/hero.png" alt="Orchestrator.inc-Kanban mit Worker-Sessions, gruppiert nach ihrem Live-Status" width="100%" />

</div>

<br />

## Warum Orchestrator.inc

Ein Coding-Agent kann eine Aufgabe erledigen. Mehrere parallel zu betreiben heißt: die Arbeit aufteilen, Branch-Konflikte vermeiden und jede Änderung durch CI, Review und Merge begleiten. Orchestrator.inc bietet dafür einen Desktop-Workspace. Bei lokalen Projekten arbeiten die Worker in separaten Git-Worktrees auf deinem Rechner.

## Schnellstart

Starte einen lokalen Worker und prüfe seinen ersten Diff. Du brauchst Git ab Version 2.25. Wähle einen lokalen Klon, bei dem der Basisbranch des Workers (meist der Standardbranch des Remotes) bereits die Datei `README.md` enthält. Rein lokale Commits können im Worktree des Workers fehlen.

1. **[Lade die Desktop-App herunter](https://orchestrator.inc/download/)** (macOS, Windows oder Linux), installiere sie und öffne Orchestrator. Die App startet den lokalen Daemon. Die CLI `ao` brauchst du dafür nicht.
2. **Verbinde einen Coding-Agenten.** Installiere einen [unterstützten Agenten](#unterstützte-agenten) wie Claude Code oder Codex und melde dich bei ihm an. Das geht bei der Einrichtung unter **Harnesses** oder später unter **Settings → Agents**.
3. **Füge dein Repository hinzu.** Nutze den Dialog, der sich nach der Einrichtung öffnet, oder klicke auf **+** neben **Projects** oder **Orchestrators**. Wähle **On this computer**, falls die Option erscheint. Fehlt bei **New orchestrator** die Option **Start from scratch**, nutze **New project**, falls verfügbar, oder aktualisiere die Desktop-App.

   - **New project** — Wähle **Open a local folder** (**Lokales Repository öffnen**) und dann deinen Klon. Klicke auf **Create and start**, wenn du dazu aufgefordert wirst.
   - **New orchestrator** — Wähle **Start from scratch** und klicke auf **Continue**. Prüfe den Namen und das Ziel und klicke erneut auf **Continue**. Wähle **Add a local folder** (**Lokalen Ordner hinzufügen**). Lass nur deinen Klon ausgewählt und klicke auf **Continue**.

   Für **New orchestrator** brauchst du ein Remote namens `origin`. Wenn Orchestrator anbietet, ein GitHub-Repository zu erstellen und deinen Code dorthin zu pushen, wähle **Pick another repo**, damit du nichts veröffentlichst.

4. **Starte einen einzelnen Worker.** Klicke in der Seitenleiste mit der rechten Maustaste auf dein Projekt oder deinen Orchestrator und wähle **New task** (auf dem Projektboard **+ Task**). Prüfe das Ziel und den Agenten und sende dann diesen Prompt.

   > Wenn REPOS.md einen Repository-Ordner auflistet, arbeite in diesem Ordner. Ergänze am Anfang der README.md einen Satz, der erklärt, was dieses Projekt macht. Ändere nur diese Datei. Erstelle keinen Commit, pushe nichts und öffne keinen Pull Request.

5. **Prüfe den Diff.** Öffne in der Session des Workers **Files → Changes → Uncommitted** und wähle die `README.md` deines Repositorys. Der Diff sollte einen neuen Satz zeigen. Dein ursprünglicher Checkout sollte unverändert sein.

**Optionaler GitHub-Zugriff.** Damit dein Agent auf GitHub Issues lesen oder Pull Requests öffnen kann, installiere die [GitHub CLI](https://cli.github.com/) und melde dich mit `gh auth login` an.

Direkte Downloads findest du unter [Installation](#installation). Der [ausführliche Schnellstart](https://docs.orchestrator.inc/quickstart/) führt dich bis zum Review des Pull Requests.

## Funktionen

### Der Orchestrator steuert die Flotte

Sag dem Hauptagenten eines Projekts, was gebaut werden soll. Er plant die Arbeit, startet für jeden Teil einen Worker in einem eigenen Worktree und meldet sich nur, wenn er dich braucht.

<img src="../docs/assets/readme/site/orchestrator.jpg" alt="Der Orchestrator teilt ein Billing-Feature auf drei Worker auf, jeder in einem eigenen Worktree mit einem anderen Coding-Agenten" width="100%" />

### Ein Board für jede Session

Sessions ordnen sich anhand von Agent, PR, CI und Reviews selbst in Spalten ein, sodass alles, was dich braucht, oben steht.

<img src="../docs/assets/readme/site/board.jpg" alt="Das Kanban-Board mit den Spalten Working, Needs you, In review und Ready to merge" width="100%" />

### CI schlägt fehl, der richtige Agent behebt es

Fehlgeschlagene Checks, Review-Kommentare und Merge-Konflikte gehen an den Worker zurück, dem der Branch gehört, bis der PR genehmigt ist. Ein Reviewer-Agent kann jeden PR lesen, bevor ein Mensch es tut.

<img src="../docs/assets/readme/site/feedback.jpg" alt="Eine Pull-Request-Timeline, in der ein fehlgeschlagener Check und ein Review-Kommentar an Claude Code zurückgehen, das einen Fix pusht" width="100%" />

### Nutze den Agenten, dem du schon vertraust

Wähle Agent und Modell pro Aufgabe und arbeite dann im strukturierten Chat oder in der nativen Terminal-Oberfläche des Agenten. Jeder Worker erhält außerdem einen Browser, um seine App anzuzeigen und zu testen.

#### Unterstützte Agenten

Die Tabelle zeigt, welche Agenten du als Worker einsetzen kannst. In den [Einrichtungsanleitungen für Agenten](https://docs.orchestrator.inc/plugins/agents) erfährst du, welche davon Terminal UI, Chat und Code-Reviews unterstützen.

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

Steuere die Agenten auf deinem Desktop vom Smartphone aus. Installiere die App für [iPhone](https://apps.apple.com/app/ao-mobile/id6792552173) oder [Android](https://play.google.com/store/apps/details?id=aoagents.dev). Öffne **Settings → Mobile** auf dem Desktop, klicke bei Bedarf auf **Generate** und scanne den QR-Code mit dem Smartphone. Unterwegs brauchst du Fernzugriff auf deinen Rechner.

- **Benachrichtigungen.** Eine Push-Nachricht meldet sich, wenn ein Agent eine Frage hat oder eine Freigabe braucht.
- **Antworten.** Antworte im Chat, gib die Anfrage frei oder öffne das Terminal des Agenten.
- **Arbeit starten.** Lege einen neuen Worker an und wähle Agent und Modell.
- **Prüfen.** Sieh dir Pull Requests und Reviewer-Ergebnisse an.

<img src="../docs/assets/readme/site/mobile.jpg" alt="Die mobile App zeigt einen Agenten, der fragt, welcher Mail-Anbieter verwendet werden soll, und die vom Smartphone gesendete Antwort" width="100%" />

### Cloud Agents

Worker können auch in gehosteten Workspaces laufen. Wenn Cloud verfügbar ist, wähle unter **New project** die Option **Cloud** oder **Orchestrator Cloud**. Melde dich an und wähle ein freigegebenes GitHub-Repository.

- **Läuft weiter.** Aufgaben laufen auch bei zugeklapptem Laptop weiter.
- **Mitverfolgen.** Öffne Chat, Dateien und Terminal in der Desktop-App.
- **Nichts auf deinem Rechner.** Code, Worktrees und Agenten liegen komplett in der Cloud.

Die Einrichtung beschreibt der [Cloud-Leitfaden](https://docs.orchestrator.inc/guides/cloud).

## Installation

Lade die App von [orchestrator.inc/download](https://orchestrator.inc/download/) oder aus den [GitHub Releases](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest) herunter. Die App aktualisiert sich selbst.

| Plattform | Download |
| :-- | :-- |
| **macOS** (Apple silicon) | [`Orchestrator-darwin-arm64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) |
| **macOS** (Intel) | [`Orchestrator-darwin-x64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) |
| **Windows** | [`agent-orchestrator-win32-x64.exe`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) |
| **Linux** (AppImage) | [`agent-orchestrator-linux-x64.AppImage`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) |
| **Linux** (Debian/Ubuntu) | [`agent-orchestrator-linux-x64.deb`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) |
| **Linux** (Fedora/RHEL) | [`agent-orchestrator-linux-x64.rpm`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) |

Öffne die App und [starte deinen ersten Worker](#schnellstart). Der [Installationsleitfaden](https://docs.orchestrator.inc/installation/) hilft dir bei der Einrichtung der Agenten und der Fehlerbehebung.

### Installation mit einem Paketmanager

Diese Befehle installieren dieselbe Desktop-App.

```bash
# macOS – installiert die App und macht `ao` über den `PATH` verfügbar
brew install --cask agent-orchestrator
```

```powershell
# Windows
winget install --id OrchestratorInc.AgentOrchestrator -e
```

### Installation mit deinem Coding-Agenten

Bitte deinen Coding-Agenten, Orchestrator einzurichten, und gib ihm für die CLI-Einrichtung [orchestrator.inc/install.md](https://orchestrator.inc/install.md) oder die [Anleitung für Agenten](https://docs.orchestrator.inc/agent-setup/). Wenn du zur Anmeldung aufgefordert wirst, melde dich selbst an.

Die Desktop-App enthält die CLI `ao` und macht sie beim ersten Start nach Möglichkeit über den `PATH` verfügbar. Wenn du die App unter macOS im Ordner „Programme“ installiert hast, findest du `ao` unter `/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao`. Für andere Installationen siehe [Speicherort von `ao`](https://docs.orchestrator.inc/installation/#where-ao-is).

Unter macOS und Linux kannst du `ao` auch ohne die Desktop-App installieren.

```bash
curl -fsSL https://orchestrator.inc/cli/install.sh | sh
```

Das Installationsskript legt die CLI unter `~/.ao/host` ab und erstellt `~/.local/bin/ao`, sofern dieser Pfad nicht schon von einem anderen Programm belegt ist. Fehlt `~/.local/bin` im `PATH` oder hat ein anderes `ao` Vorrang, ersetze `ao` in den folgenden Befehlen durch den vollständigen Pfad, den das Skript ausgibt.

Führe außerhalb einer Orchestrator-Sitzung diesen Befehl im Repository aus.

```bash
ao setup --json
```

`ao setup` startet den Daemon oder nutzt einen bereits laufenden Daemon, prüft deine Werkzeuge, wählt einen Agenten aus und registriert das Projekt. Starte die Aufgabe erst, wenn die Einrichtung erfolgreich war (`"ready": true`). Ersetze die Beispielaufgabe durch deine eigene.

```bash
ao task start "Behebe den sporadischen Fehler im Anmeldetest" --worker --wait
```

Wie **New task** auf dem Board übergibt `--worker` die Aufgabe direkt an einen einzelnen Worker. Ohne `--worker` erhält sie der Orchestrator des Projekts und kann sie auf mehrere Worker verteilen. `--wait` wartet auf die Bestätigung, dass die Aufgabe gestartet wurde. Sie kann danach noch laufen.

Wenn du innerhalb einer Orchestrator-Sitzung das Repository wechselst, hat `AO_PROJECT_ID` Vorrang vor dem aktuellen Verzeichnis. Führe für das neue Repository wie in `install.md` beschrieben `ao setup --path /absolute/path/to/repo --json` mit dessen absolutem Pfad aus. Füge nach erfolgreicher Einrichtung `--project <project-id>` zu `ao task start` hinzu und ersetze `<project-id>` durch den Wert von `project.id` aus der Ausgabe.

## Dokumentation

| Dokument | Hier beginnen, wenn du Folgendes brauchst |
| :-- | :-- |
| [Produktdokumentation](https://docs.orchestrator.inc) | Installation, Einrichtung von Agenten und tägliche Produktnutzung. |
| [docs/documentation-map.md](../docs/documentation-map.md) | Welche Dokumente sich an Menschen richten, welche maschinenlesbare Verträge sind und welche bei Abweichungen Vorrang haben. |
| [docs/architecture.md](../docs/architecture.md) | Backend-Mentalmodell, Lifecycle, Persistenz, CDC, Statusableitung und Daemon-Grenzen. |
| [docs/backend-code-structure.md](../docs/backend-code-structure.md) | Paketverantwortung und Zuordnung der einzelnen Backend-Bereiche. |
| [docs/cli/README.md](../docs/cli/README.md) | CLI-Verhalten und Zuordnung der Daemon-Routen. |
| [docs/development.md](../docs/development.md) | Voraussetzungen, Build-Schritte, Testausführung und Fehlerbehebung für lokale Entwicklung. |
| [docs/STATUS.md](../docs/STATUS.md) | Was aktuell auf `main` ausgeliefert wird und woran noch gearbeitet wird. |

## Mitwirken

Der [Entwicklungsleitfaden](../docs/development.md) erklärt Voraussetzungen, lokale Einrichtung und Testbefehle. Lies [CONTRIBUTING.md](../CONTRIBUTING.md), bevor du einen Pull Request öffnest, und nutze [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues) für Bugs und Funktionswünsche.

### Einen Bug melden

[Melde einen Bug](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml) über dein eigenes GitHub-Konto. Ein paar Sätze dazu, was du getan hast und was schiefgelaufen ist, reichen aus; Version, Betriebssystem und Schritte zur Reproduktion helfen, falls du sie hast.

Ein lokaler Coding-Agent kann mit dem [Bug-Triage-Skill](../.agents/skills/bug-triage/SKILL.md) beim Sammeln von Belegen helfen; lege seine Logs und Notizen in Anhängen ab und prüfe den Entwurf, bevor du ihn selbst einreichst. Bitte lass keinen Bot Issues für dich einreichen.

Wenn du Hilfe beim Beschreiben eines Problems brauchst, komm in den [Bug-Triage-Kanal auf Discord](https://discord.com/channels/1476302178913357958/1491735678156013588). Weitere Hinweise findest du in den [Beitragsrichtlinien](../CONTRIBUTING.md#bugs-and-features).

## Community

Komm auf unseren [Discord](https://discord.com/invite/UZv7JjxbwG), wenn du Hilfe suchst oder dich mit anderen Mitwirkenden austauschen möchtest, folge [@useOrchestrator](https://x.com/useOrchestrator) für Neuigkeiten oder starte eine Diskussion in den [GitHub Issues](https://github.com/OrchestratorInc/agent-orchestrator/issues).

## Sternverlauf

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="Diagramm des Sternverlaufs für OrchestratorInc/agent-orchestrator" width="100%" />
  </picture>
</a>

## Produkttelemetrie

Orchestrator.inc erfasst begrenzte Nutzungs- und Zuverlässigkeitstelemetrie, niemals deinen Code, deine Prompts, Agenten-Konversationen oder Zugangsdaten. Sie umfasst eine Installations-ID und deinen GitHub-Benutzernamen; wenn du dich bei AO Cloud anmeldest, zusätzlich deine AO-Cloud-Benutzer-ID und die E-Mail-Adresse dieses Kontos, die als PostHog-Personeneigenschaft gespeichert wird (niemals aus der Git-Konfiguration gelesen). Unter Settings > General > Privacy deaktivierst du mit **Share usage analytics** die Nutzungsanalyse für Desktop und Daemon. Sobald sich dein gekoppeltes Smartphone wieder verbindet, sendet es weder Nutzungsdaten noch Fehlerberichte. Fehlerberichte von Desktop und Daemon schaltest du separat über **Share error events** ab. [Genau nachlesen, was wir erfassen und wie du widersprichst](../docs/telemetry.md).

## Lizenz

Orchestrator.inc steht unter der [Apache License 2.0](../LICENSE) zur Verfügung.
