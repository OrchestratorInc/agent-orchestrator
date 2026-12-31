# ao login, ao hosts, ao remote

Sign this machine in to the user's Orchestrator account, list the account's
machines, run commands on one of them, and let the user's other devices reach
this machine.

## Syntax

```
ao login [--no-qr]
ao logout
ao hosts
ao <task|session|project|send|orchestrator|pr|review|automation|search|artifact> ... --host NAME
ao <session|spawn|send|task|project|folder|artifact> ... --host cloud [--org ORG]
ao remote [--show-password]
ao remote on [--lan | --lan-only] [--label NAME] [--no-qr]
ao remote off
ao remote pair
ao remote devices
ao remote devices revoke <ID> | --all
ao remote view-only on|off
```

## Which account to use

For `--host cloud`, `ao hosts` and artifact links, try the command before asking
the user to sign in. Local agents running as the same OS user can use the
running desktop's Cloud account for the same data directory and Cloud URL.
Closing the app or signing out ends that access. `AO_TOKEN`, hosted sessions
and `--host NAME` cannot use it. Local only mode disables Cloud access.

An explicit `ao login` takes precedence. If the desktop uses another account,
check the CLI message before acting. An expired CLI login can use the desktop
only for the same account. Ask the user before changing accounts. `ao logout`
leaves the desktop signed in and can unlink this machine from the CLI account.
Where supported, `AO_API_KEY` still takes priority.

`ao hosts` cannot use an API key. If `AO_API_KEY` is set, even to an empty
value, `ao hosts` requires a CLI login. Unset `AO_API_KEY` for this command
to use the desktop sign-in.

## Commands

| Command | What it does |
|---|---|
| `login` | Print a sign-in link and a QR code, and wait up to 5 minutes for the user to sign in from any device. Then `hosts` and `--host` work. It does not add this machine to the account; `remote on` does. |
| `logout` | Forget the CLI sign-in and unlink this machine. The account's other devices and Cloud agents can no longer open it until `remote on` runs again. Devices paired with a code or link stay paired. It stays linked while the app on it is signed in to the same account, or when another account holds it. With the daemon stopped it only signs out, and says so. |
| `hosts` | List the account's machines with `online` or `offline`. Use the desktop or `login`. |
| `--host NAME` | Run the command on one of the account's machines, by name or ID from `hosts`. Requires `login`. |
| `--host cloud` | Run the command on Orchestrator Cloud: session `ls`, `get` (with `--transcript`), `history`, `wait`, `interrupt`, `answer` and `kill`; subagent `start` (with `--session`), `ls` and `wait`; `send` (no `--recover-only`); orchestrator `ls`; `spawn` for a worker (`--project` required; no `--base`, `--account`, `--issue`, `--claim-pr`, `--attach` or `--standalone`); folder `list` and, outside an agent session, its changes; task `start` (`--project` required, no `--base`), `status` and `wait`; project `ls` and `get`; artifact `ls` and `get`. Other actions fail with "not available on Orchestrator Cloud yet". `artifact add` runs only on this machine, with any `--host` it fails with "AO_SESSION_ID is required". `--org` picks the organization by ID, slug or name; the default is the one the desktop uses. |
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

## Set up a fresh VM over SSH

The VM needs Linux on x64 or arm64 with glibc 2.34 or newer and `apt-get` or
`dnf` (for example Ubuntu 24.04 or Amazon Linux 2023), outbound internet, and a
non-root user with `sudo`. No inbound ports.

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
