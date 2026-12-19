# Running Orchestrator with WSL2 on Windows

Use the Windows desktop app as your UI while running coding agents natively
inside WSL2 next to your Linux code and toolchains (ROS, Docker, Python venvs,
build systems, etc.).

## How it works

On Windows, the desktop app runs local agents as Windows processes. Pointing a
local Windows project at `\\wsl.localhost\<distro>\...` still runs agents on
Windows, so they cannot use Linux tools and hit slow cross-filesystem I/O.

Instead, run Orchestrator's Linux host inside WSL2 and connect your Windows
desktop app to it as a [self-hosted remote host](self-hosted-remote.md):

- **Your existing Windows projects stay on This computer** and keep running
  natively on Windows, untouched.
- **Only projects added on the WSL2 host** run inside Linux.
- Both hosts appear side by side in the same Orchestrator desktop window.

## Prerequisites

- **Windows desktop app** installed and signed in to your AO account (AO account
  sign-in is required to add remote hosts in the desktop app).
- **WSL2** with a supported Linux distro (`x86_64` or `aarch64`, glibc 2.34 or
  newer, and `apt-get` or `dnf` — for example Ubuntu 22.04 or 24.04).
- **systemd enabled in WSL2** (required for the background `ao-self-hosted.service`
  user unit).

Check your distro from a WSL2 terminal:

```bash
uname -m
getconf GNU_LIBC_VERSION
systemctl --user show-environment >/dev/null && echo "systemd ok"
```

If `systemd` is not enabled yet, add the following to `/etc/wsl.conf` inside
WSL2:

```ini
[boot]
systemd=true
```

Then restart WSL from Windows PowerShell:

```powershell
wsl --shutdown
```

Re-open your WSL2 terminal and re-run the check above.

## 1. Install Orchestrator inside WSL2

From a WSL2 terminal, install Orchestrator in LAN-only mode (`--lan` skips the
Cloudflare tunnel since the host is on the same PC):

```bash
curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh \
  | PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" bash -s -- --lan
```

**Note:** `--lan` uses plaintext HTTP, so use it only on a trusted LAN or VPN
and never expose port `3011` publicly. Under default WSL2 NAT networking,
reaching the listener from outside this PC requires extra configuration (such
as a Windows port proxy, a firewall opening, or mirrored networking). See
[Self-hosted remote hosts](self-hosted-remote.md#security-and-limits) for
details.

> **Why set `PATH` here?** By default, WSL2 appends your Windows `PATH`
> (`/mnt/c/...` or `/c/...`) to Linux `PATH`, and the installer snapshots
> `$PATH` into `~/.ao/host/run-daemon.sh`. Running the install with a Linux-only
> `PATH` prevents the WSL2 daemon from detecting Windows shims (such as Windows
> `npm`, `amp`, `gemini`, or `copilot`) as Linux agents.
>
> If you also need extra Linux directories on the daemon's `PATH` (for example
> `/opt/ros/humble/bin` or `/snap/bin`), include them in that `PATH=...` prefix
> or edit `~/.ao/host/run-daemon.sh` afterward.

At the end of the install, note the printed **address** (port `3011`) and the
one-time **pairing code**.

> **Alternative — account linking:** If you also want to reach your WSL2 host
> from mobile or other machines, omit `--lan` (or run `~/.local/bin/ao remote on`
> afterward) to link it to your AO account over a Cloudflare tunnel. See
> [Self-hosted remote hosts](self-hosted-remote.md) for details.

## 2. Connect WSL2 from the Windows desktop app

1. Open the Windows Orchestrator desktop app and go to **Settings → Remote
   hosts → Add host**.
2. Enter a name (for example `WSL2 Ubuntu`).
3. For the **Address**, use `http://localhost:3011` (replace `3011` only if the
   installer printed a different port).
   - **No port conflict with Windows:** Orchestrator's local daemon uses port
     `3001` on loopback, while the remote-host listener uses port `3011`.
   - **Prefer `localhost` over the `172.x` WSL IP:** WSL2 forwards `localhost`
     ports to Windows automatically, whereas WSL's `172.x` address changes
     after a reboot.
4. Paste the one-time **pairing code** and save.

Pairing codes expire after 10 minutes. To generate a fresh code inside WSL2:

```bash
~/.local/bin/ao remote pair
```

*(On older releases before `ao remote`, use `~/.local/bin/ao remote-host pair`.)*

## 3. Install and sign in to Linux agents

Agents inside WSL2 are separate from your Windows agent installations:

1. In the Windows desktop app, open **Settings → Agents**.
2. Use the host selector dropdown at the top (it appears once a remote host is
   connected) to switch from **This computer** to your **WSL2 host**.
   - This dropdown only selects which host's agents you are managing; it does
     not move your Windows projects to WSL2.
3. Click **Install** and sign in for each agent you want to run inside WSL2
   (for example Claude Code, Codex, or Agy).

## 4. Configure Git / GitHub auth inside WSL2

Pairing does not copy GitHub credentials from Windows. Inside your WSL2
terminal, sign in so Linux agents can clone private repos, push branches, and
open pull requests:

```bash
gh auth login
gh auth setup-git
gh auth status
```

## 5. Add your Linux project

In the Windows desktop app, click **Projects +** and select your **WSL2 host**.
Use **absolute Linux paths**: the remote directory picker does not expand `~`,
but you can leave the path empty to start in your WSL2 home directory.

- **Add an existing repository:** select the repository directory itself (for
  example `/home/you/ros2_ws/src/my_robot` or `/home/you/projects/my-app`).
- **Clone a repository:** in **Clone into**, select the parent directory (for
  example `/home/you/projects`). Orchestrator appends the repository name, so
  cloning `my-app` there creates `/home/you/projects/my-app`.

Sessions started in that project now execute inside WSL2, while projects on
**This computer** continue running natively on Windows.

## Things to keep in mind

- **WSL2 stops when idle.** If no WSL2 terminal or process is holding the VM
  open, Windows may shut down WSL2 and the host will appear offline until WSL
  starts again. Keep a WSL2 terminal open while working, or adjust
  `vmIdleTimeout` in `%USERPROFILE%\.wslconfig`.
- **Background services do not source `~/.bashrc`.** Toolchains initialized in
  `~/.bashrc` (such as ROS `setup.bash`, `nvm`, `pyenv`, or Conda) may not be on
  an agent's environment automatically. Document the required setup command in
  your repository's `AGENTS.md` / `CLAUDE.md` (for example: *"run
  `source /opt/ros/humble/setup.bash` before `colcon` or `ros2`"*), or install
  shared runtimes like Node.js under `/usr/bin`.
- **Git worktrees:** Each worker session gets its own Git worktree under
  `~/.ao/data/worktrees/`. Verify that your build layout (such as `colcon` or
  CMake paths) works from an alternate checkout directory.
- **GUI applications (WSLg):** Headless builds and tests work best under the
  systemd service, because background services may not inherit the `DISPLAY` /
  `WAYLAND_DISPLAY` variables of an interactive WSLg shell.
- **Keep channels matched:** Use the same release channel (stable or nightly) on
  both Windows and WSL2. You can update the WSL2 host from **Settings → Remote
  hosts** in the desktop app.

## Troubleshooting

| Symptom | Cause & fix |
| --- | --- |
| Agent crashes immediately referencing `/mnt/c/...` or `/c/...` (e.g., `Cannot find module '.../amp.js'`) | The WSL2 daemon's `PATH` includes Windows directories via WSL interop, so it detected a Windows shim as a Linux agent. Edit `~/.ao/host/run-daemon.sh` to keep only Linux directories in `PATH` (for example `/home/$USER/.local/bin:/home/$USER/.ao/bin:/home/$USER/.ao/host/current/resources/acp-runtime/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), then run `systemctl --user restart ao-self-hosted.service`. Switch the project's agent in **Project settings** to a Linux agent installed in step 3. |
| `systemd user services are unavailable` during install | Enable `[boot] systemd=true` in `/etc/wsl.conf`, run `wsl --shutdown` from PowerShell, and re-open WSL2. |
| Host selector does not appear in **Settings → Agents** | The dropdown only appears after at least one remote host is added in **Settings → Remote hosts**. |
| `http://172.x.x.x:3011` stops connecting after a reboot | WSL2 assigns a new IP after restart. Update the host address to `http://localhost:3011` (or link it with `~/.local/bin/ao remote on`). |
| `npx` / `npm` inside WSL2 prints `CMD.EXE was started with the above path... UNC paths are not supported` | Linux Node.js is not installed in WSL2, so WSL fell back to Windows `npx.cmd`. Install Linux Node.js (e.g., Node 22 via NodeSource) so `/usr/bin/node` and `/usr/bin/npx` exist inside WSL2. |
| Check daemon health and service logs | Run `~/.local/bin/ao status`, `systemctl --user status ao-self-hosted.service --no-pager`, or `journalctl --user -u ao-self-hosted.service -n 100 --no-pager`. |
