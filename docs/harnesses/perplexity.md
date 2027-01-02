# Perplexity Adapter

The official [Perplexity CLI](https://github.com/perplexityai/perplexity) runs
in Agent Orchestrator as an interactive Terminal UI harness and in Chat. AO
launches the user's own `perplexity` binary, and Computer works on this device
inside the session worktree. Qualified against 2026.12.23 on Linux x86_64.

## Install and log in

AO's installer runs Perplexity's own script: `https://releases.perplexity.ai/install.sh`
on macOS and Linux, `install.ps1` on Windows. Update uses `perplexity update`.
The latest version is read from the download URL in `install.sh`.
AO resolves `perplexity` from `PATH` first, then `/usr/local/bin/perplexity` and
`/opt/homebrew/bin/perplexity` on macOS and Linux, then the installer's home
locations — `~/.local/bin` and `~/.local/share/perplexity/cli/current/perplexity`
on macOS and Linux, `%LOCALAPPDATA%\perplexity\cli\current\perplexity.exe` and
`~\.local\bin\perplexity.exe` on Windows. On macOS and Linux, `install.sh`
always creates the `~/.local/bin/perplexity` link and fails if it cannot; the
versioned `current` path is a backup. On Windows, `install.ps1` links
`~\.local\bin` only when that directory exists, is already on PATH and is
trusted. It leaves PATH unchanged under `CI`, which AO sets, so the versioned
`current` entry is often the only one present. AO accepts a candidate only when
`perplexity --version` prints `perplexity <version>`.

Settings → Agents → Log in runs `perplexity login`. AO reads the result from
`perplexity account status --json`, which asks Perplexity's service, and shows
the account's email and plan. Computer has to be available on the account.

The same check runs `perplexity computer usage` twice, and a failed read never
changes the sign-in. `--json` gives the balance (`credits` for a personal
account, `seat` with the member's seat and pool for an organization) and the
weekly `included` usage of paid Pro accounts, with its reset time. The Perplexity
for Engineering bonus is only in the text output (2026.12.26). Settings shows
one row per reported allowance, in the order Perplexity spends them. When AO does
not recognize any part of the balance, including a new or renamed line, it shows
the CLI's lines unchanged. The CLI translates those lines, so AO asks for English.
The CLI does not report when the bonus expires, when monthly credits refresh, or
the size of the weekly allowance or organization pool, so AO does not either; the
notes about refresh dates come from Perplexity's
[credit](https://www.perplexity.ai/help-center/en/articles/13838041-how-credits-work-on-perplexity)
and [Enterprise](https://www.perplexity.ai/help-center/en/articles/13901321-how-credits-work-for-enterprise-organizations-member-guide)
guides. API Platform credits are a separate product the CLI does not use.

The computer AO runs on must also be connected with `perplexity connect`. It is
separate from signing in, keeps running in the background, and also lets the
account's sessions on the web use that computer. After a login started in
Settings (in the panel or its terminal) or during first-run setup, AO confirms
the sign-in and, if the computer is offline, runs it in the background; both
screens state the access while signing in, and so does Perplexity's own login
screen. AO does this only when a fresh check found the account signed out as the
login started and signed in as it ended: a login can end without approval while
a sign-in made earlier or elsewhere passes a later check. AO never runs it at any other time unasked, so a
computer you disconnected stays disconnected: **Connect** in Settings explains
the access and asks first. Both pass the home folder as `--cwd`, the default
folder for web sessions, because login terminals run in a folder AO deletes.
Signing in again
[can stop it](https://github.com/perplexityai/perplexity/blob/main/docs/troubleshooting/troubleshooting.md).
AO's login check also reads `perplexity device status --json`: when it says
`offline`, Settings shows "Not connected" with the **Connect** button. A Chat turn without
the connection fails with a message naming it too.

Perplexity does not start a saved connection whose folder was deleted. Its
`daemon.log` then says `invalid RemoteBox cwd`. The same status command names
that folder as `workspace`, so Settings says when it is gone. Logging out,
logging in and connecting replaces the saved connection and gives the computer a
new device ID. `--resume` keeps a session's device, so older Chats report
`Device ... is not connected` until they are switched to the new one.

## Terminal UI

```bash
perplexity computer --device here --no-project --cwd <worktree> [--model <model>] [--effort <level>] --prompt=<task>
perplexity computer --resume <session id>
```

- **Models** come from `perplexity computer models --efforts --json`: modes
  (Light, Standard, ...) and single models, with their Fast variants. Modes take
  no reasoning effort; Perplexity rejects the combination.
- **Standing instructions.** The CLI has no system-prompt option, so AO writes
  them to `.agents/skills/ao-standing-instructions/SKILL.md` in the worktree,
  which Git ignores, and starts the first prompt with
  `/ao-standing-instructions`. The skill's description also asks the agent to
  load it, which covers a session that starts without a prompt. The repository's
  own `AGENTS.md` still applies. `AGENTS.override.md` was not used: it replaces
  the repository's file, and long text in it is cut off.
- **Activity.** The CLI has no hooks. AO reads the status file Perplexity keeps
  for each open terminal (`runtime/*/sessions/<pid>.json`) and the prompts and
  replies in its local transcript. A question or approval card is read from the
  rendered screen and shows as blocked.
- **Stop turn** sends Escape twice as key codes (`CSI 27 u`). The CLI ignores two
  bare Escape bytes that arrive in one write. The turn stops, but a shell
  command it had already started runs on until it ends or the session is killed.
- **Session identity.** AO sets `PERPLEXITY_PANE_ID` per launch, and Perplexity
  records that terminal's session in
  `~/.perplexity/computer/runtime/*/panes.jsonl` (under `PPLX_HOME` when set).
  AO reads the entry of its own launch only. `session show last` is not used
  before the first prompt, since it then answers with another session of the
  same folder.
- **Resume** checks the session with `session show` first. An unknown session
  starts fresh; an outage fails the restore, so history is not dropped.
- **Kill.** A session belongs to Perplexity's device service and keeps working
  after its terminal closes. AO runs `session stop`, then ends the commands
  Perplexity left running in the session's folder. A command carries
  `PERPLEXITY_TASK_ID`, but that is not the session id, so AO matches the folder
  and leaves commands alone while another Perplexity terminal or
  `computer exec` run uses the same folder, or one above or below it. When Perplexity cannot be reached
  (offline, signed out, CLI removed), AO logs that and still removes the session;
  it may keep working on Perplexity's side. A stop Perplexity refuses fails Kill.

## Chat

Chat runs behind `ao chat-bridge`, one `perplexity computer exec --json` per
turn; see [acp-bindings.md](acp-bindings.md). It opens in auto and in bypass
permissions, which run the same command; with any other approval setting, a Chat
preference opens the terminal instead. `--resume` keeps a session's model and
effort, so changing either in the running Chat continues in a fork of the
session, with its history. The fork always names the model: `--effort` alone
moves it to another mode. Modes (Light, Standard, ...) show no effort. A question
from the agent ends the turn and is shown as text; the next message answers it.
Requests that need an approval are declined.

A session sends its commands to the device id it started on. Signing out retires
that id and the next sign-in gets a new one, so an older session then fails every
command with `Device '<id>' is not connected`, which the agent may describe as
being signed out, while Settings correctly shows this computer as connected.
When `perplexity device status` names an id the Chat has not been seen working
with, AO starts its message with a note asking the agent to switch to it, or to
stay put if the session runs in Cloud or on a device that is still connected. AO
cannot tell which, so those sessions get the note too. The note repeats until a
`device_switch` or `bash` step completes, so a declined or ignored switch is
asked for again. It is left out while `perplexity computer session pending`
shows a question, or cannot say, because the message may be the answer. A device
set to ask before a switch can decline it in Chat; `perplexity device edit
--switch-mode automatic` allows it.
`--resume` refuses `--device`, and `--fork --device here` kept the old id
(2026.12.26). In the terminal, `/devices here` does the same.

Switching from the terminal to Chat reads the session's whole local transcript.
Chat keeps the turns it saved itself, because the transcript never holds the
text of a question, and adds the terminal turns that came after them. The
device note is left out of what Chat shows, and the remembered device id
survives the switch.

## Plan limits

Usage → Limits and Settings → Agents → Perplexity show the plan's included
usage. AO reads it by running the user's own CLI: `perplexity account status
--json` for the email and plan, then `perplexity computer usage --json`. AO
never reads, copies or changes the CLI's saved login. The CLI may renew it
itself, as it does whenever it runs.

- The command is documented; its JSON fields are not. They were published by a
  maintainer in perplexityai/perplexity#4 for 2026.12.23 and later: `included`
  with `kind`, `percent_used`, `percent_left` and `resets_at`, optional
  `instant` and `higher_modes` objects of the same shape, and `included_error`.
- Only paid Consumer Pro includes weekly usage. For other plans `included` is
  `null`, shown as a plan without a weekly limit.
- A failed read, an unknown shape or a window past its reset is an error, never
  a number. Earlier numbers stay with the time they were read.
- Exit status 3 is signed out, 4 an expired sign-in, 6 no CLI access, and 2 or 8
  a CLI too old to report limits.
- Reads are cached for five minutes and run with `PERPLEXITY_CLI_LOG=off`,
  `DO_NOT_TRACK=1` and `PERPLEXITY_CLI_DISABLE=telemetry,update-check,browser`.
- The account only reports limits. It has no entry in `AgentHarnessFor`, so no
  session is bound to it and its state never blocks a launch.

## Limits

- **Shell commands run without asking**, in the terminal and in Chat, whatever
  AO's approval setting is, and also outside the worktree. A live test deleted a
  folder outside it unprompted. AO's menu says so for Auto-approve.
- Perplexity has no permission flags. Its own account and device settings decide
  what needs approval, whatever AO's permission mode is. Per-launch tool
  restrictions are refused.
- A restored terminal session keeps the model it started with.
- Perplexity reports credits, not tokens, so AO shows no token usage.
- Plan limits cover the included weekly usage only. Credits are the separate
  Usage line in Settings, in the CLI's own words. Limits leave them out because
  the CLI's JSON has reported 0 for accounts that still had promotional credits
  (perplexityai/perplexity#7).
- A command that changed folder more than once before it started is not found by
  Kill. macOS uses `kern.procargs2` for the lookup, which was not tested live.
- On Windows, commands already running when a session is killed run to their end.
- Set `PPLX_HOME` for the whole app, not for one project: the stop command runs
  in the daemon's environment.
- Two sessions in the same folder share the standing-instructions file, and the
  latest launch's text wins.
