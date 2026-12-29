<div align="center">

<img src="../docs/assets/readme/logo.png" alt="Orchestrator.inc logo" width="96" height="96" />

### Orchestrator.inc

<h4>Pare de vigiar agentes. Comece a fazer merge de trabalho de verdade.</h4>

<p>
  Execute uma frota de agentes de programação mantendo branches, revisões e falhas de CI sob controle.
</p>

[![GitHub stars](https://img.shields.io/github/stars/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/OrchestratorInc/agent-orchestrator?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/OrchestratorInc/agent-orchestrator/total?style=flat&logo=github&color=1A9BF0)](https://github.com/OrchestratorInc/agent-orchestrator/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-0B1A33?style=flat)](../LICENSE)
[![X](https://img.shields.io/badge/@useOrchestrator-0B1A33?style=flat&logo=x&logoColor=white)](https://x.com/useOrchestrator)
[![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.com/invite/UZv7JjxbwG)

<br />

[**Baixar o Orchestrator.inc**](https://orchestrator.inc/download/) &nbsp;&bull;&nbsp; [Início rápido](#início-rápido)<br />
[Documentação](https://docs.orchestrator.inc) · [Versões](https://github.com/OrchestratorInc/agent-orchestrator/releases) · [Como contribuir](../CONTRIBUTING.md) · [Discord](https://discord.com/invite/UZv7JjxbwG)

[English](../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Português (Brasil)**

<br />

<img src="../docs/assets/readme/hero.png" alt="Kanban do Orchestrator.inc com sessões de workers agrupadas por status em tempo real" width="100%" />

</div>

<br />

## Por que o Orchestrator.inc

Um agente de programação dá conta de uma tarefa. Rodar vários significa dividir o trabalho, evitar conflitos entre branches e acompanhar cada mudança pela CI, pela revisão e pelo merge. O Orchestrator.inc é um workspace desktop feito para isso. Em projetos locais, cada worker trabalha em uma worktree Git separada na sua máquina.

## Início rápido

Inicie um worker local e confira o primeiro diff. Você precisa do Git 2.25 ou superior. Escolha um clone local em que a branch base do worker (geralmente a branch padrão do repositório remoto) já contenha o arquivo `README.md`. Commits apenas locais podem não aparecer na worktree do worker.

1. **[Baixe o aplicativo desktop](https://orchestrator.inc/download/)** para macOS, Windows ou Linux, instale-o e abra o Orchestrator. O aplicativo inicia o daemon local, então você não precisa usar a CLI `ao`.
2. **Conecte um agente de programação.** Instale um [agente compatível](#agentes-compatíveis) como Claude Code ou Codex e faça login em **Harnesses** durante a configuração ou em **Settings → Agents**.
3. **Adicione o repositório.** Use a janela que aparece após a configuração ou clique em **+** ao lado de **Projects** ou **Orchestrators**. Escolha **On this computer** se essa opção aparecer. Se **New orchestrator** não oferecer **Start from scratch**, use **New project** se estiver disponível ou atualize o aplicativo para desktop.

   - **New project** — Escolha **Open a local folder** (**Abrir repositório local**) e selecione seu clone. Clique em **Create and start** se o aplicativo solicitar.
   - **New orchestrator** — Selecione **Start from scratch** e clique em **Continue**. Confira o nome e o objetivo e clique em **Continue** novamente. Escolha **Add a local folder** (**Adicionar uma pasta local**). Deixe apenas seu clone selecionado e clique em **Continue**.

   **New orchestrator** exige um repositório remoto chamado `origin`. Se o aplicativo sugerir criar um repositório no GitHub e enviar seu código, escolha **Pick another repo** para evitar a publicação.

4. **Inicie um único worker.** Na barra lateral, clique com o botão direito no projeto ou no orquestrador e escolha **New task** (**+ Task** no quadro do projeto). Confira o destino e o agente e envie esta mensagem.

   > Se REPOS.md indicar uma pasta do repositório, trabalhe dentro dela. Adicione uma frase perto do início do README.md explicando o que o projeto faz. Altere apenas esse arquivo. Não faça commit nem push e não abra um pull request.

5. **Confira o diff.** Na sessão do worker, abra **Files → Changes → Uncommitted** e selecione o `README.md` do repositório. O diff deve mostrar uma frase nova. Sua cópia de trabalho original deve permanecer intacta.

**Acesso opcional ao GitHub.** Para que o agente possa ler issues ou abrir pull requests no GitHub, instale a [CLI do GitHub](https://cli.github.com/) e faça login com `gh auth login`.

Veja os links de download direto em [Instalação](#instalação) ou siga o [guia completo de início rápido](https://docs.orchestrator.inc/quickstart/) para acompanhar uma tarefa até a revisão do pull request.

## Recursos

### O orquestrador comanda a frota

Diga ao agente principal do projeto o que você quer construir. Ele planeja o trabalho, inicia um worker para cada parte em seu próprio worktree e só volta quando algo precisa de você.

<img src="../docs/assets/readme/site/orchestrator.jpg" alt="O orquestrador dividindo um recurso de cobrança entre três workers, cada um em seu próprio worktree com um agente de programação diferente" width="100%" />

### Um quadro para todas as sessões

As sessões se organizam sozinhas em colunas com base no agente, no PR, na CI e nas revisões, para que o que precisa de você fique no topo.

<img src="../docs/assets/readme/site/board.jpg" alt="O quadro Kanban com as colunas Working, Needs you, In review e Ready to merge" width="100%" />

### A CI falha, o agente certo corrige

Verificações com falha, comentários de revisão e conflitos de merge voltam para o worker responsável pela branch até o PR ser aprovado. Um agente revisor pode ler cada PR antes de uma pessoa.

<img src="../docs/assets/readme/site/feedback.jpg" alt="Linha do tempo de um pull request em que uma verificação com falha e um comentário de revisão são devolvidos ao Claude Code, que envia uma correção" width="100%" />

### Use o agente em que você já confia

Escolha o agente e o modelo para cada tarefa e trabalhe pelo Chat estruturado ou pela interface de terminal do próprio agente. Cada worker também ganha um navegador para visualizar e testar seu aplicativo.

#### Agentes compatíveis

A tabela lista os agentes que você pode usar como workers. Consulte os [guias de configuração dos agentes](https://docs.orchestrator.inc/plugins/agents) para saber quais oferecem suporte a Terminal UI, Chat e revisão de código.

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

Controle pelo celular os agentes que rodam no seu desktop. Instale o app para [iPhone](https://apps.apple.com/app/ao-mobile/id6792552173) ou [Android](https://play.google.com/store/apps/details?id=aoagents.dev). No app desktop, abra **Settings → Mobile**, clique em **Generate** se necessário e escaneie o QR code com o celular. Fora de casa, é preciso ter acesso remoto ao computador.

- **Receba alertas.** Uma notificação push avisa quando um agente tem uma pergunta ou precisa de aprovação.
- **Responda.** Responda no chat, aprove a solicitação ou abra o terminal do agente.
- **Comece um trabalho.** Crie um novo worker e escolha o agente e o modelo.
- **Revise.** Confira pull requests e resultados do revisor.

<img src="../docs/assets/readme/site/mobile.jpg" alt="O aplicativo móvel mostrando um agente perguntando qual provedor de e-mail usar e a resposta enviada pelo celular" width="100%" />

### Cloud Agents

Você também pode rodar workers em espaços de trabalho hospedados. Se a opção estiver disponível, abra **New project** e escolha **Cloud** ou **Orchestrator Cloud**. Entre na sua conta e selecione um repositório autorizado do GitHub.

- **Continua rodando.** As tarefas seguem mesmo com o notebook fechado.
- **Acompanhe.** Abra o chat, os arquivos e o terminal pelo app desktop.
- **Nada na sua máquina.** O código, as worktrees e os agentes ficam todos na nuvem.

Veja o [guia do Cloud](https://docs.orchestrator.inc/guides/cloud) para a configuração.

## Instalação

Baixe em [orchestrator.inc/download](https://orchestrator.inc/download/) ou nas [Releases do GitHub](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest). O aplicativo se atualiza sozinho.

| Plataforma | Download |
| :-- | :-- |
| **macOS** (Apple silicon) | [`Orchestrator-darwin-arm64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg) |
| **macOS** (Intel) | [`Orchestrator-darwin-x64.dmg`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-x64.dmg) |
| **Windows** | [`agent-orchestrator-win32-x64.exe`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-win32-x64.exe) |
| **Linux** (AppImage) | [`agent-orchestrator-linux-x64.AppImage`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.AppImage) |
| **Linux** (Debian/Ubuntu) | [`agent-orchestrator-linux-x64.deb`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.deb) |
| **Linux** (Fedora/RHEL) | [`agent-orchestrator-linux-x64.rpm`](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/agent-orchestrator-linux-x64.rpm) |

Abra o aplicativo e [inicie seu primeiro worker](#início-rápido). O [guia de instalação](https://docs.orchestrator.inc/installation/) explica como configurar os agentes e solucionar problemas.

### Instalação com um gerenciador de pacotes

Estes comandos instalam o mesmo aplicativo para desktop.

```bash
# macOS – instala o aplicativo e adiciona `ao` ao `PATH`
brew install --cask agent-orchestrator
```

```powershell
# Windows
winget install --id OrchestratorInc.AgentOrchestrator -e
```

### Instalação com seu agente de programação

Para configurar a CLI, peça ao seu agente de programação que configure o Orchestrator e envie a ele [orchestrator.inc/install.md](https://orchestrator.inc/install.md) ou o [guia de configuração para agentes](https://docs.orchestrator.inc/agent-setup/). Se for necessário fazer login, faça isso pessoalmente.

O aplicativo para desktop inclui a CLI `ao` e, quando possível, adiciona o comando ao `PATH` na primeira execução. No macOS, se você instalou o aplicativo na pasta Aplicativos, o executável fica em `/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao`. Para outras instalações, veja [onde encontrar `ao`](https://docs.orchestrator.inc/installation/#where-ao-is).

No macOS e no Linux, você pode instalar o `ao` sem o aplicativo para desktop.

```bash
curl -fsSL https://orchestrator.inc/cli/install.sh | sh
```

O instalador coloca a CLI em `~/.ao/host` e cria `~/.local/bin/ao`, a menos que outro programa já use esse caminho. Se `~/.local/bin` não estiver no `PATH` ou se outro `ao` tiver prioridade, substitua `ao` nos comandos a seguir pelo caminho completo exibido pelo instalador.

Fora de uma sessão do Orchestrator, execute este comando no diretório do seu repositório.

```bash
ao setup --json
```

O comando `ao setup` inicia o daemon ou reutiliza o que já está em execução, verifica suas ferramentas, seleciona um agente e registra o projeto. Só inicie a tarefa depois que a configuração for concluída com sucesso (`"ready": true`). Substitua a tarefa de exemplo pela sua.

```bash
ao task start "Corrija o teste de login que falha de forma intermitente" --worker --wait
```

Assim como **New task** no quadro, `--worker` envia a tarefa diretamente a um único worker. Se você omitir `--worker`, o orquestrador do projeto receberá a tarefa e poderá dividi-la entre vários workers. A opção `--wait` aguarda a confirmação de que a tarefa começou. Ela ainda pode estar em andamento.

Se você trocar de repositório durante uma sessão do Orchestrator, `AO_PROJECT_ID` terá prioridade sobre o diretório atual. Execute `ao setup --path /absolute/path/to/repo --json` com o caminho absoluto do novo repositório, como indicado em `install.md`. Após a configuração bem-sucedida, adicione `--project <project-id>` a `ao task start` e substitua `<project-id>` pelo valor de `project.id` retornado na configuração.

## Documentação

| Documento | Comece aqui quando precisar de |
| :-- | :-- |
| [Documentação do produto](https://docs.orchestrator.inc) | Instalação, configuração de agentes e uso cotidiano do produto. |
| [docs/documentation-map.md](../docs/documentation-map.md) | Quais documentos são voltados a pessoas, quais são contratos legíveis por máquina e qual prevalece em caso de divergência. |
| [docs/architecture.md](../docs/architecture.md) | Modelo mental do backend, ciclo de vida, persistência, CDC, derivação de status e limites do daemon. |
| [docs/backend-code-structure.md](../docs/backend-code-structure.md) | Responsabilidade dos pacotes e onde cada aspecto do backend deve ficar. |
| [docs/cli/README.md](../docs/cli/README.md) | Comportamento da CLI e mapeamento das rotas do daemon. |
| [docs/development.md](../docs/development.md) | Pré-requisitos, etapas de build, execução de testes e solução de problemas no desenvolvimento local. |
| [docs/STATUS.md](../docs/STATUS.md) | O que está disponível atualmente em `main` e o que ainda está em desenvolvimento. |

## Como contribuir

Comece pelo [guia de desenvolvimento](../docs/development.md) para ver pré-requisitos, configuração local e comandos de teste. Leia [CONTRIBUTING.md](../CONTRIBUTING.md) antes de abrir um pull request e use as [Issues do GitHub](https://github.com/OrchestratorInc/agent-orchestrator/issues) para bugs e solicitações de recursos.

### Relatar um bug

[Abra um relatório de bug](https://github.com/OrchestratorInc/agent-orchestrator/issues/new?template=bug_report.yml) usando sua própria conta do GitHub. Algumas frases sobre o que você fez e o que deu errado são suficientes; versão, sistema operacional e etapas para reproduzir ajudam, se você tiver.

Um agente de programação local pode ajudar a reunir evidências com a [skill de triagem de bugs](../.agents/skills/bug-triage/SKILL.md); mantenha os logs e as notas dele em anexos e revise o rascunho antes de enviá-lo você mesmo. Não peça a um bot para abrir issues em seu nome.

Para obter ajuda ao descrever um problema, participe do [canal de triagem de bugs no Discord](https://discord.com/channels/1476302178913357958/1491735678156013588). Consulte o [guia de contribuição](../CONTRIBUTING.md#bugs-and-features) para mais detalhes.

## Comunidade

Participe do [Discord](https://discord.com/invite/UZv7JjxbwG) para receber ajuda e conversar com outros colaboradores, siga [@useOrchestrator](https://x.com/useOrchestrator) para acompanhar as novidades ou inicie uma conversa nas [Issues do GitHub](https://github.com/OrchestratorInc/agent-orchestrator/issues).

## Histórico de estrelas

<a href="https://www.star-history.com/#OrchestratorInc/agent-orchestrator&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date&theme=dark" />
    <img src="https://api.star-history.com/svg?repos=OrchestratorInc/agent-orchestrator&type=Date" alt="Gráfico do histórico de estrelas de OrchestratorInc/agent-orchestrator" width="100%" />
  </picture>
</a>

## Telemetria do produto

O Orchestrator.inc coleta telemetria limitada de uso e confiabilidade, nunca seu código, prompts, conversas com agentes ou credenciais. Ela inclui um ID de instalação e seu nome de usuário do GitHub; se você entrar no AO Cloud, também inclui seu ID de usuário do AO Cloud e o endereço de e-mail dessa conta, registrado como propriedade de pessoa no PostHog (nunca lido da configuração do Git). Em Settings > General > Privacy, desative **Share usage analytics** para interromper o compartilhamento de dados de uso do desktop e do daemon. Na próxima conexão, o celular pareado deixará de enviar tanto dados de uso quanto relatórios de erro. Para interromper o envio de relatórios de erro do desktop e do daemon, desative **Share error events**. [Saiba exatamente o que coletamos e como desativar](../docs/telemetry.md).

## Licença

O Orchestrator.inc está disponível sob a [Licença Apache 2.0](../LICENSE).
