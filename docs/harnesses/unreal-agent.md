# Unreal Agent Adapter

AO runs the user-installed [Unreal Agent](https://github.com/unreallabsai/unreal-agent)
as a structured Chat harness on macOS and Linux. It uses the headless
`unreal-agent-runner`; there is no Terminal UI mode.

## Install

Use **Settings → Agents → Install**, or:

```bash
brew install unreallabsai/tap/unreal-agent
```

Without Homebrew, download the archive for your system from the
[releases](https://github.com/unreallabsai/unreal-agent/releases) and put
`unreal-agent-runner` on `PATH`. Keep `unreal-agent-tui` beside it: the runner has
no version flag, so AO reads the installed version from that program.

## Configure a provider

The default provider is OpenAI with model `gpt-6-astra`. Make the credential
available to the AO daemon or in the project's environment:

```bash
export OPENAI_API_KEY=...
```

AO also passes on Unreal's provider environment variables:

| Variable | Purpose |
| --- | --- |
| `UNREAL_HARNESS_LLM_PROVIDER` | `openai`, `openai-codex`, `openrouter`, `fireworks`, or `ollama` |
| `UNREAL_HARNESS_LLM_MODEL` | Provider model when AO has no model override |
| `UNREAL_HARNESS_LLM_API_KEY` | Provider-neutral API-key override |
| `UNREAL_HARNESS_LLM_BASE_URL` | Provider endpoint override |
| `UNREAL_HARNESS_LLM_MAX_ATTEMPTS` | Positive request-attempt limit |

Provider-specific keys are `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, and
`FIREWORKS_API_KEY`. `openai-codex` uses the Codex subscription environment or
auth file understood by Unreal; `ollama` needs a model but no API key.

Harness Settings classifies a missing provider credential as **Not set up** and
offers **View documentation**, which opens this provider guide. A locally present API key or
Codex auth file is **Configured**, not verified: Unreal has no non-interactive
provider probe that can prove the credential works without starting a model
request. There is no single Unreal login command because authentication belongs
to the selected provider.

### Project `.env` files

The runner loads `.env` from the workspace for every variable that is not already
set, so a repository could otherwise choose where the user's key is sent. AO
ignores these names when they appear in `.env`: `UNREAL_HARNESS_*`,
`OPENAI_CODEX_*` credentials, `CODEX_HOME`, `HTTP_PROXY`, `HTTPS_PROXY`,
`NO_PROXY`, `SSL_CERT_FILE` and `SSL_CERT_DIR`. Set them in the project's
environment in AO instead. A `.env` that sets `SANDBOX_EGRESS_PROXY` stops the
turn with an error, because the runner lets that file override the environment.

## Run

Choosing `unreal-agent` without explicit mode or approval overrides defaults the
session to Chat with `bypass-permissions`, including for `ao spawn` and delegated
tasks. AO refuses explicitly selected safer permission modes because Unreal
does not expose an interactive approval channel or a provider-enforced
read-only sandbox. For the same reason it cannot be a project's orchestrator in
Orchestrator V2, which must run without editing files; use it as a worker.

The harness supplies Bash, image inspection, and workspace skills from
`.harness/skills`. AO-supplied MCP servers, prompt attachments, additional
workspace roots, and mid-conversation model changes are not supported yet.

## Persistence

AO keeps a small provider process alive in its authenticated detached Chat host.
It starts the runner once per message and stops it when you stop the reply.
Unreal's local session log is the native conversation record; AO projects its
events into SQLite and acknowledges each event only after that projection is
durable. Unacknowledged events replay after daemon replacement or provider
restart, and a restarted provider continues an unfinished turn from Unreal's
stored session. Chats made while Unreal v0.1.1 was compiled into AO open in the
installed runner. Unreal has no fork command, so AO forks a chat by writing a new
session file in format version 2 and refuses other versions.

All Unreal-owned state remains under `AO_DATA_DIR` (normally `~/.ao`). Unreal has
no Windows build, so Windows shows it as **Not installed**.
