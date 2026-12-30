# Self-hosted remote hosts (experimental)

Sessions stay on the machine that started them. Desktop and mobile are clients.
AO account sign-in is required for desktop remote hosts; Cloud sandbox execution is separate.

## Set up a VM

You need a fresh Ubuntu 24.04 or Amazon Linux 2023 machine, x64 or arm64 (for
example an AWS Graviton instance), with outbound internet and a non-root user
with `sudo`. Other Linux works too with glibc 2.34 or newer and `apt-get` or
`dnf`. No inbound ports: devices reach the VM through a Cloudflare tunnel.

1. SSH in:

   ```bash
   ssh -i /path/to/private-key USER@HOST_ADDRESS
   ```

2. Install AO:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh | bash
   ```

   This installs the prerequisites, the latest stable AO, a user service that
   keeps running after you log out, and the tunnel. For the newest nightly
   instead, end the command with `bash -s -- --nightly`. On an image without
   curl, install it first (`sudo apt-get install -y curl` or
   `sudo dnf install -y curl`).

   On arm64, if the installer stops with `No verified release asset:
   ao-host-linux-arm64.tar.gz`, that release predates arm64 support. Build
   from the main branch instead (this takes several minutes):

   ```bash
   curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh | bash -s -- --source-ref main
   ```

3. Sign in. The installer ends with a sign-in link and a QR code. Open the link
   on any device, or scan the QR code with your phone, check that the page
   shows the same code as the terminal, and sign in to your AO account. The
   link expires after 5 minutes; run `~/.local/bin/ao remote on` for a new one. Press Ctrl-C to skip signing in; the installer then prints the
   address and a one-time pairing code for pairing by hand.

4. Check on the VM:

   ```bash
   ~/.local/bin/ao remote
   ```

   It shows `Fixed address: it stays the same after restarts.` and an
   `https://h-….useao.dev` address. To pair a device by hand, run
   `~/.local/bin/ao remote pair` for a one-time code.

5. On your laptop or phone, sign in to the same AO account. The VM appears
   within about 30 seconds, under the VM's hostname. The desktop app looks for
   new machines only while its window is open.

The VM keeps your sign-in, so `ao hosts` and `--host` work there;
`~/.local/bin/ao logout` removes it and the VM stays on your account. Re-run the install command to upgrade without deleting sessions; a
linked VM stays linked and skips the sign-in. The
installer uses `~/.ao/host`; it does not copy agent or GitHub credentials from
your laptop.

Use the same channel on the VM and your desktop: stable with stable, nightly
with nightly. Updating your laptop alone does not update the VM, but the
desktop shows each host's version and flags a host that runs an older build of
its channel. Click **Update** next to the host in **Settings → Remote hosts**
to install the newest release of the VM's channel and restart its service;
sessions keep running. Turn on **Auto update remote hosts** there to have the
desktop start that update by itself whenever a saved host runs an older version
than this computer. On the VM this runs
`setup-self-hosted.sh --upgrade` in the `ao-self-hosted-update` user unit;
read its output with
`journalctl --user -u ao-self-hosted-update.service --no-pager`. On a Mac
installed with the setup script it runs as the
`dev.aoagents.self-hosted-update` launchd job and logs to
`~/.ao/host/logs/update.log`. A remote Mac running the Orchestrator desktop
app updates after you confirm: your desktop first asks that Mac which version
its own update channel installs and names it in the confirm, then the app there
downloads the update, closes and relaunches. It refuses while a chat there has
an unsent message that Orchestrator couldn't save, or files still attaching to
one, so the relaunch doesn't lose them. Auto update updates these computers
too, without the confirm.
A host on a release from before desktop updates has to be updated by hand
once. Releases before `ao remote` name its commands `ao remote-host status`,
`enable`, `disable`, `link`, `pair`, `devices` and
`require-device-credentials`, and have no `ao login` or `ao hosts`. A release without `ao remote-host link` prints an address and password
instead of the sign-in link; pair it by hand, or install nightly. A release without
`ao remote-host pair` prints the pairing password where a newer one prints a
pairing code.

### Other install options

**Nightly** (the newest published nightly; experimental):

```bash
curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh | bash -s -- --nightly
```

**An unreleased branch** (builds from that branch): replace both
`codex/your-pr-branch` with the branch name published on GitHub.

```bash
curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/codex/your-pr-branch/scripts/bootstrap-self-hosted.sh | bash -s -- --source-ref codex/your-pr-branch
```

**A trusted LAN/VPN** instead of the tunnel: append `--lan` to the script
arguments (`bash -s -- --lan`, or `bash -s -- --nightly --lan`). This uses plaintext HTTP and pairing
by hand; never expose the port publicly. The VM must stay powered on.

## Set up a VM as an agent

An agent that runs commands over SSH has no terminal, so the installer skips
the sign-in step and prints pairing details instead. The sign-in link needs
the user, and `ao remote on` waits up to 5 minutes for them, so run it
in the background and read its output.

Check the machine first:

```bash
ssh USER@HOST 'uname -m; getconf GNU_LIBC_VERSION; command -v apt-get dnf; sudo -n true && echo sudo ok'
```

It needs `x86_64` or `aarch64`, glibc 2.34 or newer, `apt-get` or `dnf`, and
`sudo ok`. Without `sudo ok`, `sudo` needs a password the agent cannot type, so
the user runs the step 1 command (without `ssh USER@HOST`) in their own SSH
session.

1. Install:

   ```bash
   ssh USER@HOST 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh | bash'
   ```

   For nightly, end it with `bash -s -- --nightly`.

   `pipefail` makes a failed download exit non-zero. The output ends with a
   `Pairing code:` line (`Password:` from an older release). Do not write it
   anywhere.

2. Start the sign-in and read the link:

   ```bash
   ssh USER@HOST 'nohup ~/.local/bin/ao remote on --no-qr > ~/.ao/link.log 2>&1 < /dev/null & sleep 5; cat ~/.ao/link.log'
   ```

   Add `--label "Name"` to choose the name devices show; the default is the
   name the account already has for the VM, else its hostname.

3. Give the user the `https://…/device?user_code=…` link and its code. Ask them
   to open it, check the code, and sign in within 5 minutes.

4. When they confirm, run `ssh USER@HOST 'cat ~/.ao/link.log'` again. Success
   reads `Linked "<name>" to <email>.` (or `already linked`) followed by
   `Address: https://h-….useao.dev`. Do not repeat its `Pairing code:` line.
   If it says the link expired, repeat step 2.

5. Remove the log: `ssh USER@HOST 'rm -f ~/.ao/link.log'`.

Then make the VM ready for work, as in [Use the VM](#use-the-vm). Over SSH,
`~/.local/bin/ao agent ls --refresh` must show the user's coding agent installed
(or `built in`, for an agent that ships with Orchestrator) and signed in (they do that in **Settings → Agents** with the VM selected), and
`gh auth status` must show GitHub signed in (they run `gh auth login` and
`gh auth setup-git` themselves). Then clone the project on the VM and add it
with `~/.local/bin/ao project add`.

To check the host later, run `~/.local/bin/ao remote`. It does
not print the password unless you add `--show-password`.

## Pair and revoke devices

Each device that pairs by hand gets its own token, which you can revoke
without touching the others.

| Command | What it does |
| --- | --- |
| `ao remote pair` | Prints the address and a pairing code. One device can use the code, within 10 minutes. |
| `ao remote devices` | Lists the devices that can reach the host. Devices signed in to the linked account share one token and show as one row. |
| `ao remote devices revoke <ID>` | Revokes one device and closes its connections. |
| `ao remote devices revoke --all` | Revokes every device and rotates the pairing password. A host signed in with `ao login` stays on the account; otherwise the account is unlinked too. |

A device paired before pairing codes holds the pairing password. A current
desktop or phone swaps it for its own token the next time it connects, and
keeps the password in case the host goes back to an older release. A revoked
device that still holds the password can pair again until you run
`ao remote devices revoke --all`.

## Linux session desktops (experimental)

The Desktop tab can run graphical apps on a saved **native Linux** machine. The selected host supplies the CPU, RAM, disk and network. No monitor, graphical login, VM, Cloud relay or incoming desktop port is needed. AO never captures the host console. This pilot is for trusted code on a single-owner machine.

### Enable on the remote host

1. Use a non-root AO user with an absolute data directory. Keep the path including `/screens` within 65 bytes for Unix sockets. On Ubuntu 24.04 the package prerequisites are `xvfb xauth openbox xdotool imagemagick util-linux fonts-dejavu-core`. AO checks for the tools under `/usr/bin`. Install a sandbox-capable Chrome or Chromium there for the browser. A confined wrapper that cannot open the temporary profile may fail. AO installs nothing.
2. Enable **Use Tailscale** and Full access on the host. A headless operator can set the same preference with a local `POST /api/v1/mobile/tailscale` and JSON `{"enabled":true}` on the host daemon. This changes remote routing for all clients. Use AO’s Tailscale Serve HTTPS address on port 443 from an untagged Tailscale user device. A valid certificate, tailnet access and an individually paired AO device are required. Pair manually using `ao remote pair` and **Remote hosts → Add host**. LAN HTTP, public tunnels, shared password and shared account credentials cannot open this screen.
3. Run `ao remote devices` on the host. Choose the viewer row marked **own token**. Set `AO_LINUX_DESKTOP_DEVICE` to that single ID in the host daemon’s launch environment. Restart AO and start a fresh session so the agent receives its scoped access. This allows that full-access device to open any eligible session desktop on the host. Unset the variable and restart to disable or revoke the device to end its access.

### Watch and interact

In the chosen remote session open **+ → Desktop → Start desktop**. A new desktop starts with a blank background. Choose **Take control → Browser** and click the browser to type. **Give back** leaves the agent paused. Choose **Allow agent** separately for this desktop. The agent can use `ao desktop launch /usr/bin/xterm` if xterm is installed, or `ao desktop browser`. **Take control** blocks all of the agent’s `ao desktop` calls, including screenshots. Control lapses after two idle minutes. The agent must be allowed again after takeover or reconnect.

- **Existing logins.** Claude, Codex and GitHub CLI in the original agent shell retain their usual user, account selection and configuration. Missing or expired logins still need attention there. No credentials, profiles, keyring or session bus are imported into the GUI. Apps started through `ao desktop` get a temporary HOME, clean environment and the session workspace as their starting directory when available. They can still access that Linux user’s files.
- **Browser.** Sign in separately inside the desktop. Its private profile survives a brief disconnect. Closing the viewer pauses agent access. Reopen within two minutes to reconnect. Stop, session termination, hibernation, revocation or disconnect timeout closes apps and removes the temporary profile. Save work to the workspace first. A crash can leave private files under `AO_DATA_DIR/screens`. A new desktop always starts fresh.
- **Boundaries.** Each session has a separate X server, cursor and Xauthority cookie. This prevents accidental input collisions. Same-user code can read files, watch typing or bypass AO controls. Takeover cannot stop arbitrary programs already running. Use test accounts and separate machines for untrusted jobs. Do not expose the authenticated listener through another proxy.
- **Limits.** Two live desktops per daemon, one viewer each, 1280×720 JPEG frames at about five per second, eight directly launched apps each. Launched processes get 4,096 file descriptors and a 256 MiB limit per file. There is no aggregate memory or CPU quota. Apply service-level limits on shared infrastructure. Basic clicks, wheel, typing and key combinations are supported. Apps requiring a desktop bus, advanced input methods or GPU acceleration may fail.

### Verify on a disposable Linux host

With the prerequisites above and xterm available, run `AO_TEST_LINUX_DESKTOP=1 go test -race -count=1 ./internal/sessiondesktop` from `backend/`. This opens two real virtual screens using a loopback test viewer. It checks cross-session input, display cookies, takeover, disconnect, reconnect, termination and revocation. Test paired access separately before rollout. Confirm an unapproved device cannot start a desktop and revoking the approved device closes both screens. Use only disposable accounts.

## Use the VM

To link a VM that is already installed, run `~/.local/bin/ao remote on` on the
VM and sign in as above. To move it to another account, first run
`~/.local/bin/ao login` and sign in to that account.

For private Git clones, pushes, or PRs, authenticate on the VM as the AO user:

```bash
gh auth login
gh auth setup-git
gh auth status
```

Pairing does not copy GitHub credentials from your laptop.

1. Link the VM with `ao remote on` as above. To pair by hand instead,
   sign in to AO on one laptop and in **Settings → Remote hosts → Add host**
   enter the VM's name, exact `Address:` and the code from
   `ao remote pair`; or sign in on mobile
   under **Settings → Account** and pair it once under **Settings → Machines**.
2. Sign in to the same AO account on your other laptops and phones. Hosts,
   projects, and sessions load automatically. A running client may take up to
   30 seconds to find a newly linked host.
3. Use **Projects +** to clone or import a project on the VM. In desktop
   **Settings → Agents**, select the VM to install/sign in to an agent there.

The host publishes a changed quick-tunnel address to AO Cloud automatically.
Desktop connections saved before account linking keep their own credential
and are not attributed to whichever account signs in next. Re-pair
only if you want to replace that local credential with an account-scoped one.

## If the VM does not show up

| Symptom | Check |
| --- | --- |
| Not listed on the laptop | Open the AO window: the desktop looks for new machines only while it is visible. Sign in to the same AO account as the VM. On the VM, `ao remote` shows `Fixed address`. |
| Listed but does not connect, after you paired it by hand | That desktop keeps the credential it paired with. If the VM revoked it or its password changed since, remove the host in **Settings → Remote hosts**; it comes back with the account's credential within 30 seconds. |
| The sign-in link expired | Run `~/.local/bin/ao remote on` again. |
| No sign-in link at the end of the install | You ran it without a terminal, pressed Ctrl-C, or used `--lan`. Run `~/.local/bin/ao remote on`; on a `--lan` machine it adds a Cloudflare tunnel next to the LAN listener. A release without `ao remote` or `ao remote-host link` needs an update, or nightly. |

## Status and other hosts

On the host, use `~/.local/bin/ao status` for daemon status,
`systemctl --user status ao-self-hosted.service --no-pager` for the service,
or `journalctl --user -u ao-self-hosted.service -n 100 --no-pager` for logs.
Run `~/.local/bin/ao remote off` to stop remote access.

For macOS or another service manager, use the
[lower-level installer](../scripts/setup-self-hosted.sh); pass `--nightly` to
select the nightly channel. On macOS it installs
a LaunchAgent that runs only while the user is logged in; for a container,
use `--install-only` and supervise `ao daemon` yourself. Windows is not a
native host. Projects still need their own build dependencies on the host.

Removing a saved connection on desktop/mobile does not stop the host or its
sessions.

## Security and limits

- AO's unauthenticated listener stays on `127.0.0.1`. The opt-in remote
  endpoint requires a credential: a device's own token, the linked account's
  token, or the pairing password, which `ao remote devices revoke --all`
  rotates.
  `--lan` is plain HTTP, so use only a trusted LAN/VPN and never expose its
  port publicly.
- AO sign-in gates desktop discovery, not the VM's direct pairing endpoint.
  Pairing on one device issues a separate 256-bit host credential that AO Cloud
  stores encrypted and shares only with the signed-in account's devices. The
  original VM password is not uploaded. AO Cloud and signed-in devices can use
  the scoped credential to reach the VM; removing a saved host from an account
  does not invalidate a credential already imported on another device until it
  syncs. Pairing the VM to another account rotates the scoped credential.
  Revoking all devices rotates the VM connection password and revokes the
  scoped credential, so re-pair the host with the account afterward. Every
  device signed in to the account holds the same scoped credential, so one of
  them cannot be revoked alone; sign it out of the account.
- Host-ID checks prevent connecting to the wrong host, but not an active
  network attacker or a copied AO data directory. Desktop credentials are stored
  in `~/.ao/remotes.json` (or `AO_DATA_DIR/remotes.json`) with owner-only
  access, encrypted with the OS keychain where one is available.
- Cloudflare terminates tunnel TLS and can see traffic. Quick tunnels have no
  uptime guarantee and change hostname on restart.
- AO can edit host files; opening them in a client-side external editor needs
  a separate remote workspace connection.
