# ACP Chat bindings

Chat is opt-in per harness. The registry
(`backend/internal/adapters/chatdriver/registry/registry.go`) is the whole
capability gate: a harness with no driver returns `ErrChatUnsupported`, and the
desktop never offers the TUI ⇄ Chat toggle for it. This page records each
binding's launch shape, how AO maps its permission and standing-instruction
policy. Every user-selectable harness now has a Chat driver.

## Shipped bindings

Every binding below launches the executable resolved by that harness's existing
agent plugin. AO never downloads, packages, or substitutes the provider CLI.

| Harness | Launch | Model | Permissions | Standing instructions |
| --- | --- | --- | --- | --- |
| Auggie | `auggie --acp` | `--model` at launch and `session/set_model` | ACP requests; `accept-edits`/`bypass` auto-resolve | session-private `--rules` file |
| Autohand | `autohand --acp` | `session/set_config_option` or legacy `session/set_model` (catalog `provider/model` matched to the listed id; an unlisted optional opening model keeps the provider default and logs a warning) | Interactive launch baseline; Ask mode raises ACP requests; `accept-edits` auto-approves file changes only; `auto`/`bypass` auto-approve requests | first-prompt preamble (ACP ignores `--sys-prompt`/`--append-system-prompt`) |
| Cline | `cline --acp` | `CLINE_MODEL`/`CLINE_PROVIDER` env (saved model forwarded) and `session/set_config_option` | `--auto-approve true` for `auto`/`bypass`; `accept-edits` auto-resolves edit tools | not injectable (ACP ignores `--system`) |
| Goose | `goose acp` | session-advertised model options | `GOOSE_MODE` env (`approve`/`smart_approve`/`auto`) | not injectable |
| Kilo Code | `kilocode acp` | `session/set_config_option` (`model`, `effort`) | `KILO_CONFIG_CONTENT` permission map | `KILO_CONFIG_CONTENT` generated primary agent |
| Kiro | `kiro-cli acp --agent ao` | `session/set_model` | ACP requests; `accept-edits`/`auto`/`bypass` auto-resolve | workspace-local `ao` custom agent |
| Vibe | `vibe-acp` | `session/set_config_option` (`model`) | ACP requests; `auto`/`bypass` use per-call approval, `accept-edits` prompts | not injectable |

Autohand needs its own account sign-in before either surface runs: the CLI
stops with "Not signed in" until `autohand login` has stored an account token
in its config file. Provider keys choose the model, not the AO account sign-in.
AO reports a usable local account token as signed in unless its recorded expiry
is parseable and in the past; durable `ahc_` tokens carry no expiry. Missing or
unparseable expiry is inconclusive, and the provider decides whether sign-in
is still valid. A missing or known-expired token offers **Log in to Autohand**. Chat runs
the CLI's built-in ACP server (`autohand --acp`, 0.9.8 or newer). The uncached
Chat admission probe checks the daemon's account config before project launch
environment overrides; a project-specific
`AUTOHAND_CONFIG` alone cannot satisfy that admission check. The separate
`@autohandai/autohand-acp` adapter is archived and is not used: it rejects
durable tokens because it requires `auth.expiresAt`, and it lists only an
OpenRouter model. On Autohand 0.9.14, set `ui.completionReportEnabled` to
`false` in the active config (`AUTOHAND_CONFIG` if set, otherwise
`~/.autohand/config.json`) to avoid duplicate replies in Chat. Chat establishes
an interactive permission baseline with a per-run override (without changing
the saved config), so a native unrestricted baseline cannot survive an AO
approval downgrade. Autohand's explicit saved native allow/deny rules still
apply; AO handles the approval requests Autohand actually emits. Autohand cannot
serve as a restricted V2 orchestrator because these native rules may bypass
AO's file-edit and publish restrictions; choose another agent for that role. Use AO's
approval selector, not `/yolo`, `/automode` or `/settings`, to change approvals.
Standing instructions are sent again after `/new`.

Codex remains on its native app-server. Claude Code, Cursor, OpenCode, Droid,
Kimi, Kimchi, Pi, OMP, and Qwen keep the bindings they already shipped.

AO's shared ACP permission policy uses `allow_once` for automatic replies, so
changing to a stricter approval mode takes effect on subsequent requests. If a
provider offers only `allow_always`, AO asks the user instead of automatically caching a grant it
cannot revoke. Grants explicitly remembered by the user remain provider-owned.

Kilo ACP explicitly asks before edits and shell commands in Default mode.
Accept edits allows file changes but still asks before shell commands. AO layers
these settings over inherited permission config, preserving unrelated tool rules.

Goose ACP explicitly sets `GOOSE_MODE=approve` in Default mode, overriding an
inherited `GOOSE_MODE=auto`. Accept edits uses `smart_approve`; Auto and Bypass
use `auto`. Changes between different Goose modes require a Chat restart.

Kilo and Kiro keep the provider agent selected at launch. Their native mode
menus select different agents, which would drop AO's standing instructions;
AO classifies those catalogs as agent controls, hides them in the composer,
and rejects API attempts to switch agents. Model, effort, and AO approval
controls remain available. Kilo approval changes still require a Chat restart.

Cline ACP follows an explicit `CLINE_PROVIDER` override first, otherwise AO
passes the saved `lastUsedProvider` from Cline's `providers.json`. This prevents
ACP from choosing the first OAuth login when multiple accounts are configured.
Profile resolution honors `CLINE_PROVIDER_SETTINGS_PATH`, `CLINE_DATA_DIR`,
`CLINE_DIR`, and the session's home directory. AO passes only the provider ID;
Cline continues to manage credentials. With no saved selection, Cline's native
fallback applies. Invalid or stale saved selections produce an actionable error.
Cline locks its provider picker when `CLINE_PROVIDER` is set; change the saved
provider with `cline auth` and start a new Chat to use another provider.
ACP also ignores the model saved for the provider, so AO forwards it as
`CLINE_MODEL` unless the Chat has its own model choice or `CLINE_MODEL` is set.

Cline ACP authenticates only through Cline's own sign-ins (Cline account,
ClinePass, ChatGPT subscription) or `CLINE_API_KEY`. It ignores the API key
saved in `providers.json` for any other provider (bring-your-own-key providers
such as Anthropic, OpenRouter, MiniMax, or Moonshot) and would instead send
`CLINE_API_KEY` or a restored sign-in token to that provider. AO therefore
refuses a Cline Chat whose selected provider is not a sign-in provider unless
`CLINE_API_KEY` is set in Orchestrator's environment, with `CHAT_AUTH_REQUIRED`.
Set `CLINE_API_KEY` to that provider's key, switch to a sign-in provider with
`cline auth`, or run Cline as a terminal session, which reads saved keys
normally. AO does not read or forward the saved key. Agent readiness reports the
profile's credential for both session types and reads the same profile as the
launch.

Default and accept-edits launch Cline identically, as do auto and
bypass-permissions, so switching within either pair applies on the next turn.
Switching between the pairs changes `--auto-approve` and needs a new Chat.
If a Cline turn completes normally without any visible response or activity,
AO shows a notice suggesting that you check the selected provider's credits and
sign-in. It does not treat an empty response as proof that authentication failed.

### Deliberate limitations

- **Vibe** sends no tool kind on a permission request, so AO cannot tell an
  edit from a shell command and `accept-edits` prompts exactly like `default`
  rather than auto-approving a call it cannot classify. `auto` and `bypass` are
  unaffected.
- **Cline, Goose, and Vibe** expose no launch-time standing-instruction surface
  in ACP mode, so AO's role prompt is not forwarded. Cline ignores `--system`
  once `--acp` is set; `goose acp` accepts only `--with-builtin` and
  `--enable-scheduler`; `vibe-acp` accepts only setup/harness flags. The
  provider's own project rules (for example `AGENTS.md`) still apply.
- Approval changes that a binding fixes at process launch are rejected with
  `ErrACPSetterUnsupported` rather than silently ignored; the UI tells the user
  to restart Chat. Bindings that resolve approvals per ACP request instead
  (Auggie, Autohand, Kiro, Vibe) apply a mid-session change on the next ACP
  permission request and ship no such validator. Goose compares the launched `GOOSE_MODE`
  rather than the AO mode, so switching between `auto` and `bypass` -- which
  launch identically -- does not demand a restart. Cline likewise compares its
  launched `--auto-approve` value.

### Verification status

Every binding except Kiro was exercised against the provider's real ACP server
on macOS (arm64) on 2026-09-19; Kiro's CLI is not installable here and its row
says so. "Handshake" means `initialize` plus `session/new`
over stdio; several providers refuse `session/new` until their own `login` has
run, which confirms the launch shape without confirming session behavior.

| Binding | Version | Evidence |
| --- | --- | --- |
| Auggie | 0.18.1 | `auggie --acp` handshake: `loadSession: true`. `session/new` returns "Auggie does not currently support authenticating over ACP", so the driver `Probe` is the auth gate. |
| Autohand | 0.9.8, 0.9.14 | `autohand --acp` handshake: `loadSession: true`, session capabilities `list`/`resume`/`fork`, auth method `autohand-setup` (terminal). `session/new` with a durable `ahc_` sign-in lists the account's models (`fantail`, `auto`, …) and modes `default`/`plan`/`yolo`/`automode`. `--append-system-prompt` has no effect in ACP mode. 0.9.14 repeats each answer while `ui.completionReportEnabled` is on (the default); 0.9.8 does not. Probed 2026-12-12. |
| Cline | 3.0.62 | `cline --acp` handshake: `loadSession: true`. `--help` confirms `--acp` and `--auto-approve <boolean>`; `CLINE_MODEL` is present in the shipped binary. `session/new` requires login. 3.0.76: `session/new` refuses a bring-your-own-key provider without a sign-in or `CLINE_API_KEY`, and the ACP config uses `CLINE_API_KEY` (else the sign-in token) as the selected provider's key; with `CLINE_API_KEY` set, MiniMax and Moonshot turns, approvals, and `session/load` resume completed. |
| Kilo Code | 7.7.5 | `kilo acp --help` plus a full `session/new`: the session advertises selects `model`, `effort`, and `mode`, and `KILO_CONFIG_CONTENT` is present in the shipped binary. AO maps `model` and `effort`; `mode` is Kilo's agent mode, not an approval mode. `default_agent` was probed directly and is honored only for a primary agent -- see below. |
| Kiro | not installed | `kiro-cli acp` is documented with `--agent <name>` only; no launch-time trust or model flag is published for the `acp` subcommand, so permissions stay on ACP requests. |
| Goose | 1.51.0 | `goose acp` handshake: `loadSession: true`. `--help` lists exactly `--with-builtin` and `--enable-scheduler`, confirming no model or system-prompt flag; `GOOSE_MODE` and `smart_approve` are present in the shipped binary. `session/new` requires `GOOSE_PROVIDER`. |
| Vibe | 2.25.5 | `vibe-acp` handshake: `loadSession: true`. `--help` lists only `--setup`/harness flags. Its `request_permission` (`vibe/acp/agent.py`) always offers `allow_once`, `allow_always`, `allow_always_permanent`, `reject_once`, but sends no tool kind -- hence the `accept-edits` limitation above. AO uses `allow_once` so a later permission downgrade takes effect. `session/new` requires a Mistral API key. |

Kilo's `default_agent` needs `mode: "primary"` on the generated agent. Probing
`session/new` with three configs shows why, since the failure is silent:

| `KILO_CONFIG_CONTENT` | advertised session mode |
| --- | --- |
| none | `code` (Kilo's default) |
| agent + `default_agent`, no `mode` | `ask` -- `default_agent` ignored |
| agent + `default_agent` + `mode: "primary"` | `ao-<session>` |

Without it the session silently runs Kilo's read-only `ask` agent and none of
AO's standing instructions apply, so `PrepareACPConfigContent` declares the
generated agent primary. The TUI path is unaffected: it selects the agent with
`--agent`, which works for any mode.

Every binding is covered by focused unit tests over launch argv, environment,
permission mapping, and turn-setting validation. Only Auggie ships an
end-to-end live test; following the existing `cursoracp`/`opencodeacp`
convention it is env-gated with `t.Skip` (`AO_LIVE_AUGGIE_ACP=1`) rather than
build-tagged, and it requires Auggie to be installed and logged in. CI never
depends on it.

## First-party ACP bindings added after the blocker matrix

Each server below was probed with a live `initialize` on Linux x86_64; every
one advertises `loadSession`.

| Harness | Version probed | Launch | Permissions | Standing instructions |
| --- | --- | --- | --- | --- |
| Gemini CLI | 0.73.0 | `gemini --acp --skip-trust --approval-mode <mode> [--model]` | `--approval-mode` fixed at launch (`auto` is `auto_edit` like the TUI; only `bypass` is `yolo`) and chosen only with AO's permission picker, since Gemini's own mode list is suppressed; ACP requests | first-prompt preamble |
| MiniMax Code | 0.8.7 | `mcode acp` | ACP requests; `auto`/`bypass` allow once | `--append-system-prompt-file` |
| MiMo Code | 0.1.18 | `mimo acp` | ACP requests; `auto`/`bypass` allow once | first-prompt preamble |
| Devin for Terminal | 3000.16.16 | `devin acp [--model]` | `DEVIN_PERMISSION_MODE` (`normal`/`accept-edits`/`smart`/`dangerous`) fixed at launch | first-prompt preamble |
| Muse Code | 1.4.28 / 1.5.1 | `muse acp --trust-workspace [--disable-sandbox] [--model]` (`MUSE_EXPERIMENTAL_ACP=on`) | `session/set_mode` (`onRequest` for `default`/`accept-edits`, `allowAll` for `auto`/`bypass`, provider mode list suppressed); in 1.5.1 `onRequest` uses Muse's `:auto-review` profile (sandboxed workspace ops run without prompting; escalated commands defer to `session/request_permission` when the judge escalates) while `auto` (`allowAll`, sandboxed) denies unsandboxed escalation and `bypass` launches with `--disable-sandbox` (fixed at launch); ACP requests allow once (`accept-edits` for file edits, `auto`/`bypass` for any); live model switching via `SessionOptions` | first-prompt preamble |
| fx | 0.0.19 | `fx acp --permission-mode <ask\|auto\|full-access> [--model]` | fixed at launch | first-prompt preamble |
| Open Interpreter | 0.0.56 | `interpreter acp -c check_for_update_on_startup=false` | ACP requests; `auto`/`bypass` allow once | first-prompt preamble; AO drops the final chunk that repeats the streamed reply |
| Stakpak | 0.3.88 | `stakpak acp` | ACP requests; `auto`/`bypass` allow once | `--system-prompt-file` |
| Prime Agent | 0.10.8 | `prime-agent --mode acp` | ACP requests; `auto`/`bypass` allow once | `--append-system-prompt` |
| OpenHands | 1.14.0 | `openhands acp [--override-with-envs] [--llm-approve\|--always-approve]`, a selected model as `LLM_MODEL` | fixed at launch, mirroring the TUI | first-prompt preamble |

Prime Agent needs 0.10.8 or newer: older builds (0.10.2 was checked) do not
advertise `session/load`, so the driver checks `prime-agent --version` before
launch instead of starting a Chat that cannot resume after a restart.

fx refuses `initialize` until `fx login` (or `AI_GATEWAY_API_KEY`) is set; AO
surfaces that as an auth failure. Stakpak's `session/load` neither reloads nor replays
stored messages, so restoring a Stakpak Chat whose process has exited fails with
`CHAT_RESUME_FAILED` (the binding sets `LoadLosesContext`) instead of continuing
without the earlier turns in context. Reattaching to a running process is unaffected.

None of these servers can switch off its native tools, so each binding refuses
text-only background calls (`DisableTools`, used by task naming) with
`ErrChatCapabilityUnavailable` before the provider starts; naming then falls
back to the prompt slug.

## Headless bridge (`ao chat-bridge`)

Harnesses whose CLI has a non-interactive mode but no ACP server run behind
AO's own ACP agent, `ao chat-bridge`
(`backend/internal/adapters/chatdriver/bridgeacp`). AO's ACP transport launches
the bridge; the bridge runs the provider's documented headless mode once per
turn, continues the provider's own session or thread, streams what it prints as
ACP updates, and keeps a transcript under
`$AO_DATA_DIR/chat-bridge/<harness>/` so `session/load` restores the
conversation after a restart. The provider is still the exact executable the
agent plugin resolved, and the plugin still answers auth.

The prompt never travels on argv: AO's standing instructions make the first
prompt long, and Windows caps a command line at 8,191 characters for npm `.cmd`
shims. Each CLI reads it from stdin, except Aider (`--message-file`) and memcode
(its own protocol).

| Harness | Per-turn command (prompt on stdin) | Continuation | Output |
| --- | --- | --- | --- |
| Amp | `amp --stream-json --no-archive-after-execute -x` (`-x` otherwise archives the thread, which then cannot be continued) | `amp threads continue <thread>` | Claude-compatible stream-json |
| Crush | `crush run --quiet --data-dir <private>` | `--continue` in the private data dir | text |
| Continue | `cn -p --silent` | `--fork=<session>` | text (`--format json` would make the model answer in JSON) |
| Aider | `aider --message-file <file> --no-gitignore` with a private chat-history file | `--restore-chat-history` | the reply this turn appended to the history file |
| memcode | one `memcode run --protocol stream-json` process per Chat | same process; after a restart the new process gets the earlier transcript with the first turn | memcode's control protocol |
| Codewhale (0.10.4+) | `codewhale exec --output-format stream-json` | `--resume <session_capture.saved_session_id>` | JSON lines |
| Mastra Code | `mastracode --output json --prompt -` | `--thread <thread>` | JSON document |
| Tau | `tau --print --mode json --session-id <minted>` | `--session <id>` | Pi JSON events |
| Perplexity | `perplexity computer exec --json --device here -` | `--resume <thread>`, or `--fork <thread>` after a model or effort change | JSON lines |

Bridge limitations: headless modes cannot ask the user, so the bridge reports no
approvals capability, and AO's Chat admission floor
(`ports.MissingCapabilitiesForPermissions`) only opens bridged Chats in
`bypass-permissions`, as for Pi, or also in `auto` when the recipe acts without
asking there (Amp, Perplexity). Bypass selects each CLI's own most
permissive non-interactive flag: Amp `--dangerously-allow-all`, Continue `--auto`, Aider
`--yes-always`, memcode `--allow-all` (memcode still asks about catastrophic
commands, and the bridge refuses them), Codewhale `full-access`, Mastra
`--permission-mode auto`, Tau `--approve`. Perplexity has no such flag and runs with
`--on-interaction deny`. Crush takes no flag: `crush run`
approves its own permission requests, and Crush 0.98 rejects `-y` beside `run`.
Codewhale needs 0.10.4 or newer (older releases have neither stdin prompts nor
`--permission-mode`); the bridge checks `codewhale --version` before launch. The recipes also map the other AO
modes (Codewhale `ask`/`accept-edits`/`auto-review`, Mastra `deny`, Tau
`--no-approve`) should the floor ever admit them. Text-only background calls
(`DisableTools`) are refused because no recipe can switch off the CLI's tools.
A model change applies to the next launch, except for Perplexity, whose recipe
lists models and efforts and offers them in the running Chat. memcode turns stay under its 1 MiB
message limit: after a restart the restored transcript keeps the first row (the
user's first message, which carries AO's standing instructions) when it fits,
then the newest rows that fit; user messages and replies are separate rows, so
the first reply, or the first message itself, can be left out. A memcode turn that only renders a notice (such as
"no model selected") fails with that notice. A Tau session id minted for a turn
that then fails is kept only if Tau's session index already lists it.

Bridged Chats get no MCP servers. The bridge ignores `mcpServers` on
`session/new` and `session/load`, so neither AO's own tool server (`ao mcp`:
HTML render, computer use) nor the project's connectors (`sessionMCPServers` in
`session_manager/session_connectors.go`) reach the provider CLI, and the Chat
UI does not say so. For example, a project with a Linear connector gets no
Linear tools in an Amp Chat. Only the CLI's own MCP configuration applies.
Passing stdio servers through to CLIs that accept an MCP config is a follow-up.

Every recipe's argv was run against the real CLI with the prompt on stdin and
stopped only at the provider's own login or API-key check. Full turns are
covered with fake providers in `bridgeacp/server_test.go` and
`bridgeacp/live_test.go`, and the parsers with recorded Codewhale output and
Tau's and Perplexity's event shapes in `bridgeacp/parse_test.go`.
