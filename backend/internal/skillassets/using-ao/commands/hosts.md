<!-- test suite: on -->
# ao login, ao hosts, ao remote, ao config
<!-- test suite: off -->
# ao login, ao hosts, ao remote
<!-- test suite: end -->

<!-- test suite: on -->
Set up another machine over SSH, sign this machine in to the user's
Orchestrator account, list the account's machines, run commands on one of them,
let the user's other devices reach this machine, and copy its settings.
<!-- test suite: off -->
Sign this machine in to the user's Orchestrator account, list the account's
machines, run commands on one of them, and let the user's other devices reach
this machine.
<!-- test suite: end -->

## Syntax

```
ao login [--no-qr]
ao logout
ao hosts
ao <task|session|project|send|orchestrator|pr|review|automation|search|artifact> ... --host NAME
ao <session|spawn|send|task|project|folder|artifact> ... --host cloud [--org ORG]
<!-- test suite: on -->
ao remote setup USER@HOST [-i KEYFILE] [--port N] [--project PATH]... [--json]
ao config export [FILE]
ao config import FILE|- [--dry-run]
<!-- test suite: end -->
ao remote [--show-password]
ao remote on [--lan | --lan-only] [--label NAME] [--no-qr]
ao remote off
ao remote pair
ao remote devices
ao remote devices revoke <ID> | --all
ao remote view-only on|off
```

## Commands

| Command | What it does |
|---|---|
| `login` | Print a sign-in link and a QR code, and wait up to 5 minutes for the user to sign in from any device. Then `hosts` and `--host` work. It does not add this machine to the account; `remote on` does. |
| `logout` | Forget this machine's sign-in and unlink it: the account's other devices and Cloud agents can no longer open it until `remote on` runs again. Devices paired with a code or link stay paired. It stays linked while the app on it is signed in to the same account, or when another account holds it. With the daemon stopped it only signs out, and says so. |
| `hosts` | List the account's machines with `online` or `offline`. Needs `login` first. |
| `--host NAME` | Run the command on one of the account's machines, by name or ID from `hosts`. |
| `--host cloud` | Run the command on Orchestrator Cloud with the `login` sign-in: session `ls`, `get` (with `--transcript`), `history`, `wait`, `interrupt`, `answer` and `kill`; subagent `start` (with `--session`), `ls` and `wait`; `send` (no `--recover-only`); orchestrator `ls`; `spawn` for a worker (`--project` required; no `--base`, `--account`, `--issue`, `--claim-pr`, `--attach` or `--standalone`); folder `list` and, outside an agent session, its changes; task `start` (`--project` required, no `--base`), `status` and `wait`; project `ls` and `get`; artifact `ls` and `get`. Other actions fail with "not available on Orchestrator Cloud yet". `artifact add` runs only on this machine, with any `--host` it fails with "AO_SESSION_ID is required". `--org` picks the organization by ID, slug or name; the default is the one the desktop uses. |
<!-- test suite: on -->
| `remote setup` | Run on the user's own computer: make a Linux machine ready over SSH. See [below](#set-up-a-machine-over-ssh). |
| `config export` | Write this machine's settings and its projects' settings as JSON, to a file or to standard output. Never sign-ins, stored tokens or keys, the values of environment variables, connectors or automations. A setup command with text that looks like a secret is left out too, but an unusual secret can pass: read the file before you share it. `notCopied` in the file names what was left out. |
| `config import` | Apply such a file, or standard input with `-`. It sets only what differs and matches a project by its repository, so add the project first. `--dry-run` shows the changes and writes nothing. Import only a file the user made: a project's setup commands in it run on this machine. |
<!-- test suite: end -->
| `remote` | Show whether remote access is on, this machine's host ID and addresses, and whether the address is fixed. `--show-password` also prints the pairing password. |
| `remote on` | Serve this machine through a Cloudflare tunnel and add it to the account with a fixed `https://h-….useao.dev` address. Signs in first when needed, like `login`. `--lan` also opens it on the local network; `--lan-only` opens only the local network and needs no account. Both are refused while **Use Tailscale** keeps the machine off the local network; the user turns it off first in Settings → Mobile. `--label` names the machine on the user's devices. Prints a one-time pairing code. Safe to run again. |
| `remote off` | Turn off remote access. Sessions keep running, and the sign-in stays. |
| `remote pair` | Print the address and a one-time pairing code. One device can use the code, within 10 minutes; it gets its own token. |
| `remote devices` | List what can reach this machine: devices with their own token, phones still on the pairing password, and the linked account's devices as one shared row. |
| `remote devices revoke` | Revoke one device by its ID, or with `--all` every device and the pairing password. After `--all`, a signed-in machine is added back to the account. |
| `remote view-only` | `on` lets the user's devices and the account's other machines see this machine's projects, sessions and terminals but not send, start, stop, type or change anything. Orchestrator Cloud agents also cannot start or message sessions here. `off` gives them full access again. Changing it is allowed only on this machine. |

Releases before these commands name them `ao remote-host status`, `enable`,
`disable`, `link`, `pair` and `devices`, and have no `ao login` or `ao hosts`.
On a machine where `ao remote --help` fails, use those names; there
`remote-host link` also turns on tunnel-only access. Newer releases still accept
`ao remote-host` for now and print the new name.

## Rules

- Never write anywhere the `Pairing code:` line from `remote on`, `pair` or the
  installer, or a `Password:` line from an older release. Give a pairing code
  only to the user who asked to pair a device. `status` does not print the
  password; do not pass `--show-password`.
- The user must open the sign-in link themselves. Give them the link and the
  code it shows; never sign in for them.
- `login` and `remote on` block until the sign-in finishes. Without a terminal,
  run them in the background and read the log.

<!-- test suite: on -->
## Set up a machine over SSH
<!-- test suite: off -->
## Set up a fresh VM over SSH
<!-- test suite: end -->

<!-- test suite: on -->
The machine needs Linux on x64 or arm64 with glibc 2.34 or newer and `apt-get`
or `dnf` (for example Ubuntu 24.04 or Amazon Linux 2023), outbound internet, and a
non-root user with `sudo`. No inbound ports except SSH.

Run this on the user's own computer, in the repository they want there:

```bash
ao remote setup USER@HOST -i /path/to/key.pem
```

It installs Docker with Compose, a browser that records tests and Orchestrator, links the machine to the
user's account, signs `gh` in, gives Git the user's name and email when it has none, clones and
adds the project, copies the settings of `ao config export`, and ends with what
is left for the user. It copies no sign-in, stored token, key or password. A project's setup commands
are copied unless one of them looks like it holds a secret or names a folder of this computer. Setup
ends with how many it copied for each project and with what it left out. Tell the
user both, and to check those commands in the project's settings; do not repeat
the commands yourself. `-i` takes only the key's path: never
read the key.

Before you run it, tell the user that it adds their user on the machine to the
`docker` group, which equals root on that machine, and that everything that runs
there shares that user, its GitHub sign-in and the agents' sign-ins.

Without a terminal it does not wait. Exit code 10 means a person must act:

- **Links and codes**: give the user both links with their codes. They open each
  one, check or enter the code, and approve. The account link lasts 5 minutes,
  the GitHub code 15. When they confirm, run the same command again; it goes on
  from there and shows a new link for one that expired.
- **sudo asks for a password**: ask the user to run the command in their own
  terminal.

Any other failure names its step. Fix it and run the same command again: it
skips what is done. If this computer does not trust the machine's SSH key yet,
the user runs the `ssh` command that setup prints, with its port and key file,
once in a terminal and accepts the key; never turn off host key checking.

A coding agent is the one thing it cannot sign in. Ask the user to open
**Settings → Agents** in the desktop app, select the machine, install the agent
and sign in there. The machine appears in the app within about 30 seconds.

It installs stable from a stable `ao` and nightly from a nightly one, and keeps an
Orchestrator that already runs there. For an unreleased branch, or a machine
that may not use a Cloudflare tunnel, use the steps below.

## Set up a machine by hand
<!-- test suite: off -->
The VM needs Linux on x64 or arm64 with glibc 2.34 or newer and `apt-get` or
`dnf` (for example Ubuntu 24.04 or Amazon Linux 2023), outbound internet, and a
non-root user with `sudo`. No inbound ports.
<!-- test suite: end -->

1. Check the machine. Expect `x86_64` or `aarch64`, glibc 2.34 or newer, a
   package manager path, and `sudo ok`:

   ```bash
   ssh USER@HOST 'uname -m; getconf GNU_LIBC_VERSION; command -v apt-get dnf; sudo -n true && echo sudo ok'
   ```

   Without `sudo ok`, `sudo` needs a password you cannot type. Give the user the
   step 2 command without `ssh USER@HOST` to run in their own SSH session, then
   continue at step 3.

2. Install Orchestrator and its service. With no terminal the installer skips sign-in and
   prints pairing details; do not repeat its `Pairing code:` line. `pipefail` makes
   a failed download exit non-zero:

   ```bash
   ssh USER@HOST 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh | bash'
   ```

   This installs stable. For nightly, end it with `bash -s -- --nightly`. On
   arm64, if it stops with `No verified release asset: ao-host-linux-arm64.tar.gz`,
   that release predates arm64 support: end it with `bash -s -- --source-ref main`
   to build from the main branch (several minutes).

   If the user's network does not allow a Cloudflare tunnel, end it with
   `bash -s -- --lan` instead and skip steps 3 to 6. The user then reaches the VM
   over a VPN or trusted LAN and adds it in **Settings → Remote hosts → Add
   host** with the `Address:` and code from `~/.local/bin/ao remote pair`.

3. Start the sign-in in the background, then read the link:

   ```bash
   ssh USER@HOST 'nohup ~/.local/bin/ao remote on --no-qr > ~/.ao/link.log 2>&1 < /dev/null & sleep 5; cat ~/.ao/link.log'
   ```

4. Give the user the `https://…/device?user_code=…` link and its code. Ask them
   to open it, check that the page shows the same code, and sign in within 5
   minutes.

5. When they confirm, read the log again. Success is
   `Linked "<name>" to <email>.` or `already linked`, then
   `Address: https://h-….useao.dev`. Do not repeat its `Pairing code:` line. If
   it says the link expired, repeat step 3.

6. Remove the log: `ssh USER@HOST 'rm -f ~/.ao/link.log'`.

7. Make the VM ready for work. Run each check over SSH and fix what it reports:
   - `~/.local/bin/ao agent ls --refresh` must show the user's coding agent
     `installed` (or `built in`, for an agent that ships with Orchestrator) and
     `authorized`. `configured (unverified)` is also enough: a sign-in is saved,
     and the first task confirms it. You cannot install or sign in to an agent for
     them: ask them to open **Settings → Agents** in the desktop app, select
     the VM, and install and sign in there.
   - `gh auth status` must show a signed-in account, for private clones and pull
     requests. Otherwise ask the user to run `gh auth login` and then
     `gh auth setup-git` in their own SSH session; never handle their token.
   - Add their repository on the VM with steps 3 to 5 of [setup.md](setup.md):
     run `git clone` on the VM and each `ao` command as
     `ssh USER@HOST '~/.local/bin/ao …'`.

Tell the user that the machine appears within about 30 seconds on devices
signed in to that account, and that the desktop app looks for new machines only
while its window is open.

## If it does not show up

| Symptom | Fix |
|---|---|
| Not listed on the user's desktop | The Orchestrator window must be open and signed in to the same account. On the host, `ao remote` shows `Fixed address`. |
| `login` says to run `remote on` | `login` only signs in. Run `ao remote on` to add this machine to the account. |
| Listed but does not connect, on a desktop that paired by hand earlier | The host's password changed since. The user removes the host in **Settings → Remote hosts**; it comes back with the account's credential within 30 seconds. |
| Link expired | Run `ao remote on` again. |

Full guide: [docs/self-hosted-remote.md](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/self-hosted-remote.md).
