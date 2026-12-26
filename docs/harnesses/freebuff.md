# Freebuff Adapter

[Freebuff](https://freebuff.com) is a free, ad-supported terminal coding agent
built on Codebuff. AO runs the user's own `freebuff` binary as an interactive
Terminal UI harness inside the session worktree.

## Install

```bash
npm install -g freebuff
freebuff --version
```

AO's one-click installer uses the same npm package. AO resolves the binary from
`PATH`, `/usr/local/bin`, `/opt/homebrew/bin`, Node-managed global bin
directories, and `freebuff.cmd`/`freebuff.exe` under `%APPDATA%\npm` on Windows.

## Sign in

Settings → Harnesses → Freebuff → **Log in** runs `freebuff login` in an AO
terminal. It prints a login URL (and opens the browser), then waits until the
account is linked.

AO reports credentials as **configured**, without claiming provider verification,
when the `default` profile in
`credentials.json` holds a token or a keychain pointer, or when
`CODEBUFF_API_KEY` is set. Credentials live in Freebuff's config directory:
`$FREEBUFF_CONFIG_DIR` when set (it must be absolute), otherwise
`~/.config/manicode`. Freebuff has no logout subcommand; use `/logout` inside a
Freebuff session.

## Launch

```bash
freebuff --cwd <worktree>
```

Freebuff has no prompt argument, so AO types the first turn once the composer
shows `Enter a coding task`. A model queue can delay that, so AO waits up to 60
seconds.

Freebuff has no system-prompt input. AO writes its standing instructions (worker
and orchestrator role, project rules) to
`.agents/skills/ao-standing-instructions/SKILL.md` in the worktree, which Git
ignores. Freebuff offers that skill to its model, and AO's first turn starts with
a line asking the agent to load it. The skill's description asks for the same,
which covers a session that starts without a task. The instructions themselves
are never typed into the conversation: Freebuff's own `/skill:<name>` command is
not used because it puts the whole skill in the visible user turn. The model
loads the skill itself, so this is weaker than a system prompt: in a live test of
0.2.39, two models loaded it, but Solar Pro 4 then ignored a project rule in it. AO refuses to
start when a file it did not write is at that path.

AO terminal messages, including follow-ups and lifecycle notifications, use
Freebuff's native bracketed paste handler to preserve multiline text. Large
messages appear as a native pasted-text attachment. Terminal escape sequences
in message text are rejected before writing to the terminal.
AO confirms that Freebuff saved the complete user turn before reporting a
successful spawn. A visible draft alone does not establish delivery; bounded
Enter retries require a matching draft in the current native composer.

Freebuff has no approval prompts, so every AO permission mode launches the same
command.

## Models and reasoning effort

AO's model list is Freebuff 0.2.30's regular `/model` picker: MiMo v2.6 Flash Fast
(Freebuff's default), GLM 5.3 Flash, DeepSeek V4.1 Flash, DeepSeek V4.1 Flash
Fast, GPT-6 Luna, MiMo 2.6 Pro, Solar Mini 4, Solar Pro 4, Gemini 3.8 Flash,
Muse Spark 1.3, Gemini 4 Argon and GPT-6.1 Sol. Each row offers only its own
reasoning ladder.

Freebuff has no `--model` flag. AO never edits Freebuff's own settings
(`settings.json`): once the session's composer is ready it opens the native
`/model` picker, moves to the requested model's row, selects the requested
effort, and confirms the resulting footer before sending the task, exactly as a
user would. Freebuff may remember that pick as it does for any user choice.
Launches share no AO state, so concurrent Freebuff sessions do not wait on each
other. Native credentials and chat history keep their original paths. Project
`FREEBUFF_CONFIG_DIR` overrides apply to fresh launches and exact-chat restore.

An explicit reasoning effort needs a current saved model catalog that lists the
model; otherwise the spawn fails with `MODEL_CAPABILITIES_UNAVAILABLE`. An
inherited project or role effort is dropped instead.

Freebuff's server now decides which models an account sees, so AO's list can name
one that the account does not have. The start then fails and names the models
Freebuff does offer.

Free usage comes in hours tied to one model. When a start would change the model
of the account's current Freebuff session, Freebuff asks first, because that
takes hours from the balance and ends that session. AO does not answer for the
user: the start fails with Freebuff's question. A start without a model keeps
Freebuff's own choice.

Paid-plan and region-limited models stay locked in Freebuff, as they are in its
picker. An unavailable selection or unrecognized native screen fails startup
instead of reporting that a different model was selected.

## Activity

Freebuff has no hooks. AO recognizes its complete current composer and native
model/chat footer. An anchored running status with its stop control reports
**active**; the native task placeholder reports **idle**. Transcript quotations,
draft text and partial screens do not establish activity. Styled cursor evidence
is required before AO treats the composer as empty.

AO's process supervisor detects when the TUI exits.

## Restore

Freebuff stores each conversation under
`<config>/projects/<worktree-name>/chats/<chat-id>/`, and records the project
root in `run-state.json`. On restore AO resumes the chat id it recorded for
the session. If that chat is gone, restore fails with an error rather than
attaching a different conversation. With no recorded chat, AO resumes only when
exactly one chat's project root is the session worktree, and runs:

```bash
freebuff --cwd <worktree> --continue <chat-id>
```

With no chat, or several, AO starts a fresh session instead of guessing. Freebuff does not support
unattended terminal refresh on a new release.

## Not supported

- Chat (ACP) mode and reviewer sessions.
- Per-session tool allow/deny lists: Freebuff has no such input.
