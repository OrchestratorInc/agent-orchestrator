# Self-hosted remote hosts (experimental)

Sessions stay on the machine that started them. Desktop and mobile are clients.
Desktop remote hosts work without an account; signing in lists them on every device. Cloud sandbox execution is separate.

## Set up a VM

You need a fresh Ubuntu 24.04 or Amazon Linux 2023 machine, x64 or arm64 (for
example an AWS Graviton instance), with outbound internet and a non-root user
with `sudo`. Other Linux works too with glibc 2.34 or newer and `apt-get` or
`dnf`. No inbound ports except SSH: devices reach the VM through a Cloudflare tunnel.

`ao remote setup`, `ao config` and `ao verify` are part of Test suite, a preview. With
Developer mode on, switch on **Test suite** in Settings > General on your own
computer. Setup switches it on at the machine too. Without it, [set up the VM by
hand](#set-up-a-vm-by-hand).

On your own computer, with the Orchestrator app open, go to the repository you
want to work on there and run:

```bash
ao remote setup USER@HOST_ADDRESS -i /path/to/private-key
```

It connects with your system's `ssh`, then:

1. checks the machine
2. installs Docker with Compose, and lets the user there run it. That user joins
   the `docker` group, which equals root on that machine: see [One machine, one
   circle of trust](#one-machine-one-circle-of-trust). This Docker keeps the
   ports of a project to the machine, unless the project names an address, such
   as `0.0.0.0:3000:3000`. A Docker that was there before keeps its settings.
3. installs Google Chrome, ffmpeg and agent-browser on Ubuntu and Debian, so that
   `ao verify` can record its tests there. Without them the tests still run.
   When this is the machine that new agents start on, `ao verify` on your own
   computer sends its tests there too, and brings back the report and the video.
4. installs Orchestrator as a service, stable or nightly like yours, or updates
   it when a newer release of that channel is out. It never goes back to an older
   version. Sessions keep running. If the new version does not start, the old one
   comes back with its database as it was; setup then goes on with the old one.
5. links the machine to your account and signs in the GitHub CLI there. It shows
   a link and a code for each; approve both in a browser.
6. clones and adds the project; `--project PATH`, once per repository, chooses
   others
7. copies your settings and the project's (see [Copy your settings](#copy-your-settings))
8. lists what is left for you, such as signing in to a coding agent

No sign-in, stored token, key or password leaves your computer. A project's setup
commands are copied unless they look like they hold a secret. Setup ends with the
list of those it copied: check them, since an unusual secret can pass. If a step fails, run the same
command again: it skips what is done. Each run copies your settings again, so a
setting you changed on the machine goes back to yours. Without a terminal, for example when an
agent runs it, it prints the links and exits with code 10; run it again after you
approved them.

### One machine, one circle of trust

All sessions, tests and projects on a machine run as the same user. Whatever runs
there, also the code of a pull request under test, can use the machine's GitHub
sign-in and the sign-ins of its coding agents, read the other projects there, and
through Docker change the whole machine. So:

- test only code there that you would run on your own computer
- use another machine for work that has to stay apart
- keep passwords and keys of your live systems off it

### Copy your settings

`ao remote setup` does this for you. To copy them to any other machine yourself:

```bash
ao config export settings.json
ao config import settings.json --dry-run   # on the other machine
ao config import settings.json
```

The file holds how sessions start, default agents, models and permission modes,
notifications, and each project's branch, rules, agents, reviewers and setup
commands. It never holds sign-ins, tokens, keys, the values of environment
variables, connectors, automations or routines, nor text that looks like a secret
or names a folder of your computer. `ao config export` says how
many setup commands each project has in it, without the commands themselves, so
read those in the file. It also says what it left out, so that you can set it by
hand. A project's settings go to the project with the same repository,
so add the project first. Import only a file you made yourself: a project's setup
commands in it run on that machine.

Orchestrator Cloud does not read this file.

### Set up a VM by hand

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
`~/.local/bin/ao logout` removes it and stops your account's devices from
opening the VM until you run `ao remote on` again. Re-run the install command to upgrade without deleting sessions; a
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

Run `ao remote setup USER@HOST_ADDRESS` on the user's own computer, as in
[Set up a VM](#set-up-a-vm). Without a terminal it prints the sign-in links for
the user and exits with code 10; run it again once they approved them. The steps
below do the same by hand.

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

1. Link the VM with `ao remote on` as above. To pair by hand instead, on one
   laptop choose **Settings → Remote hosts → Add host → Enter address and code
   instead** and enter the VM's name, exact `Address:` and the code from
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
- On a computer that is signed in with `ao login`, agents can use that sign-in
  too: with `--host` they start work on the account's other machines, with
  `ao verify --on` they run a command there, and with `ao preview forward` they
  open an app there, all with the rights of the user there. `ao logout` ends
  that; it also unlinks the computer.
- Host-ID checks prevent connecting to the wrong host, but not an active
  network attacker or a copied AO data directory. Desktop credentials are stored
  in `~/.ao/remotes.json` (or `AO_DATA_DIR/remotes.json`) with owner-only
  access, encrypted with the OS keychain where one is available.
- Cloudflare terminates tunnel TLS and can see traffic. Quick tunnels have no
  uptime guarantee and change hostname on restart.
- AO can edit host files; opening them in a client-side external editor needs
  a separate remote workspace connection.
