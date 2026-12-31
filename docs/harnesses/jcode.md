# jcode Adapter

[jcode](https://github.com/1jehuang/jcode) is integrated as a Terminal UI
harness. AO launches `jcode` (the copy AO installed, else yours) in the session worktree. AO
does not register jcode for Chat or code review yet (see Limits).

The behaviour below was verified against jcode v0.99.1. The first-run page, empty composer, lifecycle hooks, saved session layout, Kill, Restore, `/clear` and the move from v0.99.1 were also checked on v1.11.7.

## Install and sign in

The Harness page's Install button runs jcode's official installer, which
downloads the release archive and refuses it unless its SHA-256 matches the
release's `SHA256SUMS`. On macOS and Linux that script always adds `PATH`
lines to your shell profiles, runs `jcode setup-hotkey`, and reloads a running
jcode server, so AO runs it into a release folder of its own (under AO's data
dir) with a private `HOME`, `JCODE_SKIP_SERVER_RELOAD=1` and
`JCODE_NO_TELEMETRY=1`: your profiles and your jcode server are not touched,
and AO sessions use that copy. On Windows AO runs `install.ps1` with
`-SkipHotkeySetup -SkipAlacrittySetup` and the same two variables; that script
still adds its folder to your user `PATH`.

```bash
curl -fsSL https://jcode.sh/install | bash        # macOS, Linux (manual install)
irm https://jcode.sh/install.ps1 | iex             # Windows
jcode --version                                    # jcode v0.99.1 (…)
```

AO resolves `jcode` from its own installed copy first, then `PATH`, `~/.local/bin/jcode`, or
`%LOCALAPPDATA%\jcode\bin\jcode.exe`, and only accepts a binary whose
`--version` output starts with `jcode v<semver>`.

**Log in** opens `jcode login`, jcode's own provider chooser (Claude or ChatGPT
OAuth, GitHub Copilot, Gemini, an API key, or importing an existing login).

## Connected state

`jcode auth status` only checks that credentials exist, so AO never shows
Connected from it alone. AO reads which provider jcode will use for new
sessions (`jcode provider current --json`), then runs `jcode usage --json`,
which asks that provider's usage API with the stored credential and spends no
model tokens:

| Result | Harness page |
| --- | --- |
| No provider configured | Not signed in |
| Configured, the active provider's usage report has no error and any `Key status` it carries is `valid` | Connected |
| The active provider is jcode's keyless local Ollama mode (`jcode login ollama`, no key stored) and the loopback Ollama server jcode reports lists jcode's selected model as installed (`GET /api/tags`) | Connected; the diagnostic says the local provider is available and that no credential was involved |
| Configured, but the usage check failed (quota, rejected key or login, timeout) or the active provider has no usage API (most third-party API-key providers) | Credentials configured, not verified |

For Anthropic and OpenAI API keys the report has no error even when the key is
rejected; jcode puts the result of its free model-list request in `Key status`,
so AO requires `valid` there.

For keyless Ollama AO reads the endpoint `jcode auth status` reports, only
when it is `localhost`, `127.0.0.1` or `::1` at Ollama's `/v1` path, and asks
the same server's read-only model inventory. It sends no credential and runs
no model. An Ollama entry with a stored (possibly cloud) API key, a remote
endpoint, or another local provider stays configured. In this mode the model
list is the jcode-listed models that Ollama has installed: jcode's list also
carries its built-in hosted model names, which a local server does not serve.

AO does not use `jcode auth-test`: its refresh step rotates OAuth refresh
tokens and its smoke steps send prompts.

## Sessions

| Area | How AO drives jcode |
| --- | --- |
| Launch | `jcode --no-update [--model <id>]`, with `JCODE_NO_AUTO_UPDATE=1` so jcode never updates itself mid-session. A chosen model is also set as `JCODE_MODEL`, because the TUI opens new sessions on its own default despite `--model` |
| First prompt | jcode's TUI takes no prompt argument. AO waits for the empty `1>` composer to hold for two seconds with the server connected, then types the task. Multi-line and long (over 512 characters) tasks and later messages are sent as one bracketed paste, because a typed newline is jcode's Ctrl+J shortcut and would be dropped |
| Instructions | jcode has no system-prompt flag. AO writes its instructions to `.jcode/prompt-overlay.md` in the worktree (git-ignored, unless the project has its own `.jcode/.gitignore`; add `prompt-overlay.md` to that file), which jcode appends to its assembled system prompt. A project `.jcode/system-prompt.md` replaces only jcode's base prompt, so AO's instructions still apply. AO refuses to replace an overlay file it did not create, or to write through a symlinked `.jcode` folder |
| Daemon | jcode's TUI is a client of a background `jcode serve`. Each AO session gets its own daemon (`JCODE_RUNTIME_DIR` and `JCODE_SOCKET` under AO's data dir), so its hooks run with that session's AO environment. Kill and **Exit agent** quit the TUI, then stop that daemon with `jcode server stop --force` and any command it was still running, which jcode v1.11.7 would leave behind; the saved conversation stays resumable. The daemon outlives a TUI you quit yourself, so AO stops a leftover one before each launch |
| Status | AO sets jcode's lifecycle hook variables: `session_start` → idle (and captures the session id), `turn_start` → working, `turn_end` → idle. It does not use `session_end`, which also fires on `/clear` and during a resume; AO sees the exit from the process itself. Hooks you configured for the same events in `config.toml` or the environment run first. AO accepts messages only after the first `session_start`, because jcode v0.99.1 drops anything typed while it starts |
| Token usage | jcode saves `token_usage` on every assistant message of `~/.jcode/sessions/<id>.json`, a file it rewrites on each save. On every jcode hook and when the session ends, AO appends the messages it has not exported yet, keyed by their message id, to its own ledger under the AO data dir, and reads usage from there. `prompt_tokens` is the whole prompt, so cached tokens count once, and a resumed session does not add earlier messages again |
| Restore | `jcode --resume <id>` with the captured id. While it resumes, jcode also opens one or two empty sessions; AO ignores the ones created in the first 5 seconds. AO resumes only an exact `session_…` id whose saved `working_dir` is this worktree; a missing, foreign or ambiguous id starts a fresh session instead, because jcode would otherwise reopen a session in its own saved folder |
| Models | `jcode model list --json` for the active provider, with the provider's selected model as the default. Models whose every route jcode reports unavailable (no login for that provider) are left out. A model ID can also be typed in |

## Usage collection

Usage collection resolves a project's JCODE_HOME for each session, including
hook collection, startup backfill and finalization. Native title probes accept
the same override through SessionRef.Env. AO's exported usage ledgers stay under
its own data directory.

The usage reader streams snapshot messages and retains only usage metadata.
Unchanged snapshots are cached, journals are read from the last complete entry,
and checkpoints or truncation reset the journal cursor. There is no 64 MiB
cutoff on snapshots or journals; long tool output does not disable collection.

## Permissions

jcode runs tools without asking for approval and has no approval modes, so AO
passes no permission flag in any mode (as for Pi and Amp). AO tool allow/deny
lists and reasoning effort are rejected rather than silently ignored.

AO refuses to start a jcode worker, or to switch a worker to jcode, when the
strictest approval mode that applies is `default` or `accept-edits`, since jcode
would not ask. `auto`, the usual mode, and `bypass-permissions` start it. AO
checks three modes, and one that allows more never overrides one that asks:

- the worker's own: the mode requested for it, or your default for jcode when
  neither the request nor the project sets one. A switch keeps the session's
  current mode unless you pick another;
- the project's, where the worker role's setting replaces the general one;
- the parent session's. A Codex parent on `default` counts as
  `bypass-permissions`, because that is what Codex's `default` allows.

A jcode worker already running when the mode is tightened is not stopped, and
can still be restored.

## Limits

- **First run.** A new jcode install shows an onboarding page before its input
  box. For a signed-in user it is a one-time "How would you like to begin?"
  choice with no timeout; AO answers it with jcode's own "New session in
  <worktree>" option (Right, Enter, which does nothing on an ordinary input
  box) and types the task only once the empty input box is on screen. The
  wait matters: jcode draws that input box for a moment before the choice page
  replaces it, and keys sent then picked "Find bugs in my most active repo". When no
  provider is signed in, jcode shows its login onboarding instead; AO does not
  answer that, and the start fails with "native startup command was not
  confirmed" rather than typing the task into the login page. Sign in with
  **Log in** first.
- **Restore after Kill, Resume after Exit agent.** jcode saves a session as
  closed only when its TUI exits while the daemon still runs. Otherwise it saves
  the session as crashed, and on restore starts a turn nobody asked for ("Reload complete -
  continuing."), even after a finished turn. AO therefore quits the TUI with
  Ctrl+C before it stops the daemon. If the TUI does not exit within 5 seconds,
  or jcode is killed from outside AO, that extra turn can still happen.
  **Exit agent** and closing the desktop app quit it the same way. The extra
  turn still happens when AO moves an idle session to an updated jcode, because
  that path does not quit the TUI first.
- **Escape during a command.** Escape stops a streaming reply. While a shell
  command runs, jcode shows "Interrupted" but the command keeps running to
  completion, and jcode fires no `turn_end` hook, so AO keeps showing the
  session as working, even after the command finishes, until a later turn ends.
  Sending any message clears it; Kill is not needed. A message sent while the
  command still runs is accepted, and AO then shows idle when that turn ends
  although the command is still running. Kill does stop the command.
- **Model choice needs the model list.** jcode accepts some models only after it
  has fetched the account's model list (`jcode model list`, which AO's model
  picker runs). Without it, jcode silently uses its own default model.
- **Token usage per model switch.** jcode stores token usage on each assistant
  message but not that message's model. Each journal entry is one save and
  records the session's model and provider beside the messages it appends, so
  AO attributes every journaled message to the first entry that saved it,
  however many turns one export covers (a missed hook, backfill, a recreated
  ledger) and even when a rewritten snapshot repeats the message on a later
  model. Two cases remain approximate: a `/model` switch inside a single turn
  is attributed to the model of the save after it, and a message found only in
  the snapshot (its journal already folded in by a checkpoint) takes the
  snapshot's model, so a turn not yet exported when jcode checkpoints after a
  provider switch moves to the new provider.
- **Changing `JCODE_HOME` mid-session.** AO finds a session's saved files through
  the project's current `JCODE_HOME`. If you change it while a session runs, AO
  stops counting that session's tokens, and Restore cannot find its conversation,
  until you change it back. Change it back before you use Restore: a Restore in
  between can start a new conversation, send the original task again and replace
  the saved conversation, so changing it back later no longer finds the old one.
- **Chat.** `jcode acp` was tested live with a signed-in provider. A project
  `.jcode/prompt-overlay.md` does reach the model (an ACP session answered
  with an instruction only the overlay contained), and `session/load` replays
  the history and the model remembers it. AO still does not register Chat:
  `session/cancel` returns `stopReason: "cancelled"` while the shell command
  the turn started keeps running to completion; jcode sends no permission
  requests at all, so only a no-approval mode could be offered; and
  `session/load` succeeds for an unknown id (a new, empty conversation) or a
  different folder.
- **Code review.** Not registered: AO cannot enforce a read-only tool set.
- **Effort.** jcode sets reasoning effort per provider in its own config, not
  per launch.
- **Hooks are asynchronous.** jcode runs hooks detached; on a very short turn
  the working and idle callbacks can arrive close together.
