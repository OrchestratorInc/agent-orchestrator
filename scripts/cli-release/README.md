# ao, the Orchestrator CLI

This archive holds the standalone `ao` command, without the desktop app. Use it
for Orchestrator Cloud, for your account's other machines, and in scripts and CI.

## Install

Put `ao` (`ao.exe` on Windows) in a folder on your `PATH`, for example:

```sh
mkdir -p ~/.local/bin && mv ao ~/.local/bin/
ao version
```

On macOS and Linux, the release's `install.sh` does the same for you and checks
the download's SHA-256 first.

## What works without the desktop app

- Orchestrator Cloud: sign in with `ao login`, then run `ao cloud --help`. In CI,
  set `AO_API_KEY` to an organization service key instead of signing in.
- Your account's machines: `ao hosts`, and any command with `--host NAME`.
- `ao start` downloads and opens the desktop app when you want it.

## What needs more than this archive

Sessions on this machine need a running daemon, the agent CLIs you use (such as
Claude Code or Codex) and, on macOS, tmux. `ao serve` starts the daemon from
this binary, but the desktop app ships extra pieces this archive leaves out: the
runtime behind the Chat view for Claude, a bundled tmux, the browser bridge, and
the macOS helpers.

- On a desktop, install the app: https://orchestrator.inc/download/
- On a headless Linux server, use the self-hosted install, which ships those
  pieces: https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/self-hosted-remote.md

The desktop app includes its own `ao`, so you do not need this archive as well.
