---
name: ao-desktop-dev
description: Launch, restart, or troubleshoot the real AO Electron desktop app from this repository when a change requires real Electron, native OS behavior, or a live daemon/PTY; run a checkout against isolated or real local AO data; combine PR branches for local UI review; and diagnose stale Electron processes, port conflicts, or preload bridge mismatches. For renderer-only screenshots, GIFs, and visual checks, use `npm run web:capture` / `npm run web:preview` in `frontend/` first and fall back to this skill only when Electron is required.
---

# AO Desktop Dev

Run the real Electron app from this checkout and check it in its own window. Always know which checkout, daemon and data you are looking at.

## Do you need it?

For screenshots, GIFs and ordinary UI work, don't launch Electron. Use `npm run web:capture` or `npm run web:preview` in `frontend/`: see [frontend/README.md](../../../frontend/README.md#see-the-ui-in-a-browser). Stop a preview only with `npm run web:preview -- --stop`, or Ctrl+C in its terminal on Windows.

Use this skill only for:

- **Main, preload or IPC:** `src/main.ts`, `src/main/*`, `src/preload.ts`, Forge config, the updater.
- **The window itself:** translucency, traffic lights, titlebar dragging, fullscreen, menus, tray, dock badges, system notifications and sounds.
- **The Browser panel:** how `WebContentsView` sits in the window.
- **Live terminals.**
- **A live daemon or files:** requests that change data, migrations, event streams, Go API changes, file pickers, editor handoff, `localFile`, `cloudShare` or `vault`.
- **Sign-in and hardware:** Cloud sign-in, dictation, remote hosts.

## Choose the data

| Mode | Use it | Data |
| --- | --- | --- |
| **Isolated** | By default | `~/.ao/dev/run-<checkout>/`, on a free port from 3500 to 3599 |
| **Real data** | Only when the user asks to see their own projects or sessions | Their real data directory, with a separate dev daemon |

Ask only if the request doesn't make it clear.

Rules for real data:

- **Quit the installed app first.** Only one daemon can own the data. Otherwise the dev daemon waits for it, for more than six minutes by default, and then exits with code 75.
- Opening and looking is fine. Warn before you create, end, rename or change a session.
- Never set `AO_ALLOW_NEWER_SCHEMA`. It lets an older checkout open data that a newer app has already upgraded.
- It's a separate daemon. Don't call it the installed app's, and never try to attach this app to that one. It refuses a daemon that doesn't match.

## Before you launch

1. At the repository root, run `git status --short --branch`.
2. In `frontend/`, run `npm run dev:warm`. It ends with `ready for npm run dev`. If it fails, report the error and run `npm ci`.
3. Check whether this checkout already has an app running:

   ```bash
   ps -axo pid=,ppid=,pgid=,lstart=,command= | rg 'frontend/(node_modules/.bin/electron-forge|node_modules/electron/dist/Electron)'
   ```

   Use the full paths and start times to tell checkouts apart. On Windows, use `Get-CimInstance Win32_Process` and `Get-NetTCPConnection`.

If this page and `frontend/package.json`, `frontend/src/main.ts` or `frontend/forge.config.ts` disagree, the code is right.

## Launch

Keep Forge's output and input within reach. Use tmux as below, or a foreground terminal. Don't use `&` or a detached shell.

### Isolated

On macOS or Linux, from the repository root:

```bash
NAME=$(basename "$(git rev-parse --show-toplevel)" | tr ".:" "--")
BASE=$HOME/.ao/dev/run-$NAME
PORT=$(for p in $(seq 3500 3599); do lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null || { echo $p; break; }; done)
mkdir -p "$BASE"
cd frontend
tmux -L ao-dev new-session -d -s "$NAME" \
  "env -u AO_SESSION_ID AO_DATA_DIR=$BASE/data AO_RUN_FILE=$BASE/running.json AO_DEV_ELECTRON_DIR=$BASE/electron AO_PORT=$PORT AO_DEV_SKIP_INTRO=1 npm run dev 2>&1 | tee $BASE.log"
```

Wait for `Launched Electron app` and `daemon listening` on `$PORT` in `$BASE.log`. That takes about 25 seconds.

`AO_DEV_SKIP_INTRO=1` skips onboarding, tips, offers and update cards. **Leave it out when you work on one of those.** Errors, permissions, confirmations, sign-in and the empty Add Project page still show. Changing it needs a relaunch, not `rs`.

Without tmux, run it in the foreground. This uses the shared dev data in `~/.ao/dev` and port 3002:

```bash
cd frontend
env -u AO_DATA_DIR -u AO_RUN_FILE -u AO_PORT AO_DEV_SKIP_INTRO=1 npm run dev
```

On Windows:

```powershell
Set-Location frontend
Remove-Item Env:AO_DATA_DIR, Env:AO_RUN_FILE, Env:AO_PORT -ErrorAction SilentlyContinue
$env:AO_DEV_SKIP_INTRO = "1"
npm run dev
```

PowerShell keeps the variable for the next launch. Remove it with `Remove-Item Env:AO_DEV_SKIP_INTRO`.

### Real data

Find the data directory first and report it. In a session it's `AO_DATA_DIR`, and otherwise `~/.ao/data`. Keep that, and drop the port and run file so that the dev app gets its own:

```bash
cd frontend
env -u AO_RUN_FILE -u AO_PORT AO_DATA_DIR="${AO_DATA_DIR:-$HOME/.ao/data}" npm run dev
```

On Windows:

```powershell
Set-Location frontend
$realAoData = if ($env:AO_DATA_DIR) { $env:AO_DATA_DIR } else { Join-Path $HOME ".ao/data" }
Remove-Item Env:AO_RUN_FILE, Env:AO_PORT, Env:AO_DEV_SKIP_INTRO -ErrorAction SilentlyContinue
$env:AO_DATA_DIR = $realAoData
npm run dev
```

An `AO_DATA_DIR` you inherit turns an isolated launch into a real one. Always set the mode yourself.

Don't print other environment variables, because sessions may carry credentials. `AO_DATA_DIR`, `AO_RUN_FILE` and `AO_PORT` are safe.

### Run two checkouts

The tmux launch above already keeps them apart. With plain `npm run dev`, a second checkout exits at once with code 0, because both use the same profile. Give each one its own port, profile, run file and data:

```bash
AO_PORT=<free-port> \
  AO_DEV_ELECTRON_DIR="$HOME/.ao/dev/<name>/electron" \
  AO_RUN_FILE="$HOME/.ao/dev/<name>/running.json" \
  AO_DATA_DIR="$HOME/.ao/dev/<name>/data" \
  AO_DEV_SKIP_INTRO=1 \
  npm run dev
```

Without `AO_PORT`, both use 3002, and the second one shuts down the first one's daemon.

## Check it's the right app

Wait for all of these:

- Forge says `Launched Electron app`.
- The daemon says `daemon listening` on your port.
- Requests such as `/api/v1/projects` and `/api/v1/sessions` succeed. Ignore repeated 404s for `/healthz/`.
- The window is named `Orchestrator Dev · <worktree number>`, with a `dev` badge inside and an orange Ruto marked `DEV` in the Dock.

Vite's address in a normal browser isn't the same thing, because it has no preload bridge. Use the address Forge prints, since 5173 may be taken.

With several windows open, find the newest Electron process from this checkout. To bring it forward on macOS:

```bash
osascript -e 'tell application "System Events" to set frontmost of first process whose unix id is <verified-pid> to true'
```

Don't say you're seeing real data because it looks real. Check the data directory. Don't say the UI works because it compiled. Use it, or ask for a screenshot if you can't capture the screen.

## Reload

| You changed | Do this |
| --- | --- |
| React or CSS | Nothing. It reloads |
| `src/main.ts`, preload, Forge config, IPC or shared bridge types | Send `rs`: `tmux -L ao-dev send-keys -t "$NAME" rs Enter` |
| Go code | Restart the app or its daemon |

`aoBridge.<method> is not a function` means the preload is old. Restart before you change any code. Then check that the process is new and the error is gone.

After you merge `main`, `npm run dev` updates `node_modules` by itself. If the window still says `Failed to resolve import`, stop the app, run `npm ci` and start again.

## Show several pull requests together

1. Start from a clean worktree and fetch each pull request.
2. Make a local branch with a clear name, and merge or cherry-pick them into it. Don't rewrite or push their branches.
3. Resolve conflicts, then run focused type checks and tests.
4. Restart Electron if either one changes main, preload or IPC.
5. Say that the branch is local only. Push it only if the user asks for a combined pull request.

Once one merges, rebase the other onto `main` and drop the local branch.

## Stop

Never use `kill -9`, `pkill` or `killall` on Electron, and never end its tmux session first. A killed app can leave a dead icon in the Dock until the user logs out.

1. In `frontend/`, run `npm run dev:stop`. It finds only this checkout's app, asks it to quit, and waits up to 30 seconds (`-- --timeout <seconds>`). It force-stops only what is left, and says so.
2. Then run `tmux -L ao-dev kill-session -t "$NAME"`.
3. Check that the process and the daemon's port are gone. Leave the installed app and other worktrees alone.

On a branch without `dev:stop`, send `kill -TERM` to the Electron process you identified. Older builds hide in the tray instead of quitting. Only then, after 30 seconds, use `kill -KILL` on that process.

On Windows, press Ctrl+C in Forge's terminal, or end only the process tree you identified. Never stop every Electron, Node or Go process, or whatever holds a port.

## Report

- the checkout and branch;
- isolated or real data, with the data and run file paths;
- the addresses of the renderer and daemon;
- whether you restarted Electron;
- what you tried in the window;
- anything still running, or that you couldn't check.

`ao preview` controls Orchestrator's Browser panel. It doesn't launch this app.
