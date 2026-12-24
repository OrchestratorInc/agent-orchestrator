# Native task pilot

This guide documents the enrolled Windows PC and Linux server deployment. The
server is called `the-closet` in this example. The [task workspace guide](task-workspace.md)
explains how to operate the desktop after enrollment.

## Chat with native agents from Windows

Open **AO Desktop** on the Windows desktop or in `%USERPROFILE%\.ao\task-pilot`. This shortcut uses the
[pilot launcher](../scripts/native-desktop.pyw) and a separate desktop profile.
Keep Tailscale connected. The PC uses its saved AO device pairing to reach
`ao-native-chat.service` on the-closet. Normal chat needs no SSH session.

1. Open a project under **Projects**. Expand a parent to see subtasks, or open a leaf
   for owner, result and evidence. Search by title, ID, host or owner and
   filter by state. The tree refreshes every ten seconds while visible.
2. Select **New agent** above the tree or the plus beside **Agents**.
   Under the composer choose **PC** or **the-closet** first. Each machine
   has its own draft and model choices. Choose Codex or Claude next to the
   attachment button and send the first message to launch. Ask the agent
   to create or claim a queue task explicitly.
3. Reopen the named chat in the sidebar to continue on its original host.
   Drag the dividers to resize. Expand chat to hide the tree, or close
   the pane to return to the tree without terminating the agent. For example, ask
   “Show me the ready tasks you can claim on this machine. Leave them open.”

**Shared tasks** retains the original `ao-native-pilot` queue and isolated
test repositories. Each chat has its own agent identity. Worktrees and
provider credentials stay on the selected machine. Queue messages and evidence
can cross hosts, files do not sync. Real chats use the selected subscription.
The PC pilot selects `gpt-6.2-sol` for Codex at project scope.

In the live handoff, Claude on the PC created T-10 restricted to the-closet.
Claude on the-closet claimed and completed it from a Windows desktop chat.
Codex on both hosts also queried the queue.

## Provision an additional pilot installation

The pilot is currently a manual deployment. Use a connected tailnet, a Linux
queue server, a Windows desktop, Git checkouts of the same repository, Go and
Node.js as specified in [Development](development.md), Python 3.11 or later,
and authenticated Codex or Claude Code on each execution host.

Build the daemon and supervisor from the repository's `backend` directory:

```sh
go build -o ao ./cmd/ao
go build -o ao-pilot ./cmd/ao-pilot
```

Use the corresponding `.exe` output names for Windows. Build the Electron app
from this fork using the [development guide](development.md), then install the
artifacts in a private pilot directory. The Windows desktop launcher expects
`desktop/app/agent-orchestrator.exe`, a local provider environment, the
worker configuration and `desktop/paired-host.txt` containing the enrolled
AO remote host ID.

The queue home expects a configuration at `home/home.json`, a public CA at
`home/ca.pem`, and its server certificate and key at `home/home.pem` and
`home/home.key`. Issue certificates from a dedicated CA. The server
certificate must cover the queue endpoint's IP address. Each worker uses an
individually issued client certificate, key and the public CA.
Each enrolled worker's entry contains:

| Field | Purpose |
| --- | --- |
| `host` | Stable task placement ID, such as `pc` or `the-closet` |
| `agent`, `session` | Unique identifiers for the enrolled machine's fixed worker |
| `peer` | Tailnet IP of the enrolled machine |
| `fingerprint` | Lowercase SHA-256 digest of its client certificate DER |
| `planner_fingerprint` | Optional separate planner certificate digest |

The home configuration contains `project`, `address` (tailnet IP and port),
and the array `workers`. Start the home with `ao-pilot home home/home.json`
and supervise that process using a user service. Each native daemon reads
`AO_QUEUE_WORKER_CONFIG`, pointing to a local `worker.json` with the original
project ID, queue address and worker session ID, alongside `ca.pem`,
`worker.pem` and `worker.key`. Set `AO_TEAM_PYTHON` to the local Python
executable and run each daemon with a separate data directory.

Pair the AO remote daemon using [the remote-host guide](self-hosted-remote.md#pair-and-revoke-devices).
Register the same original pilot project ID on both hosts, configure the Windows
launcher to reference the saved pairing, and enroll the desktop planner as
described below. Verify a read from each machine before attempting claims.

These steps describe the current deployment contract. The complete enrollment
flow has been exercised for the preconfigured PC and the-closet pair; a generic
one-command installer remains future work.

## Add projects and inspect dependencies

Use **+** beside **Projects** to name a project. Browse to an existing Git
checkout on the PC, enter the absolute path to a checkout on the-closet,
or supply both. Choose checkouts of the same repository. AO does not clone
or synchronize them. If only one machine is registered, the sidebar offers
to connect the other. If a registration fails, correct its path and retry
in the same dialog. Successful registrations remain in place.

The desktop assigns one `aoq-<uuid>` ID to both registrations. On first
access the enrolled planner initializes an independent database under
`home/teams/<id>/` on the-closet. The original queue and each new project
can reuse task numbers safely. The selected project controls the task list,
agent list, chat routes and machine picker. Subscription usage is independent.

Choose **Dependencies** above the filters to see individual tasks arranged
left to right. Arrows point from each prerequisite to the tasks that need it.
Select a card to highlight direct links and see all prerequisite IDs. Filters
hide nonmatching cards and their arrows. Use **Task tree** to see groups.

## Plan work in the desktop tree

- Select **New task** and choose **Task** for executable work or **Group**
  for a parent. Use the plus on a group to add a subtask or nested group.
- Set priority from P0 (urgent) to P3 (low). **Any machine** includes future
  hosts. An explicit selection limits claims to the named machines.
  Groups organize work and have no placement or dependency settings.
- Select prerequisites under **Depends on**. Creating a task saves its
  placement, priority, parent and prerequisites together. Agents can claim
  it only when all prerequisites are done and their machine is eligible.
- Use the pencil on an open desktop-created task or group. **Save changes**
  updates the title, [definition](task-workspace.md#write-the-task-definition), priority and placement. **Move now**, **Add** and **Remove** each
  save immediately, even if you subsequently close the form. A change to
  eligibility may allow an agent to claim the task immediately.
- With desktop planning enrolled, the pencil appears on every open task
  and group, including agent-created work. Edits preserve the original
  creator. You can change the definition only while the task is open.
  Without enrollment, the PC worker can edit only its own open plans.
- If another writer changed an item, reopen it before editing. If the
  result of a save is uncertain, use **Retry save** to reuse its request ID.

### Update the desktop app

The pilot follows the `main` branch of `georgeyhere/agent-orchestrator`. The
fork does not publish releases. Each machine builds the new version from source.
The updater is `ao-pilot update`. It needs git and Go on the machine. The
desktop app build also needs Node 22 to 24 with npm. Node 26 does not work
(`better-sqlite3` has no prebuilt file and the Electron packager stops without
an error). If the machine has a newer Node, give `--node-dir` a folder that holds
Node 24.

1. `ao-pilot update check` compares the installed commit with the branch. It
   downloads nothing.
2. `ao-pilot update build [--gui]` fetches the branch, builds `ao` and
   `ao-pilot` (and with `--gui` the desktop app) at low priority, and keeps the
   result in `~/.ao/task-pilot/update/staging/<commit>`. It checks that each
   file names the new commit and starts a smoke daemon in a separate data
   folder. It changes no installed file.
3. `ao-pilot update apply --detach` installs the staged build. Close the desktop
   app first. The command refuses to run from an agent session or an AO
   terminal. It replaces `bin/ao`, `bin/ao-pilot` and the app folder together,
   starts the pilot again and waits for `ao status` to say `ready`. It then
   checks that `bin/ao`, `bin/ao-pilot`, the daemon in the app and the running
   daemon all name the new commit. If one check fails, it puts the old files
   back, starts the old build and marks the update as failed.
4. `ao-pilot update rollback` puts back the files of the last update.
   `ao-pilot update status` shows the state.

In the desktop app, **Check for updates** in Settings runs `check`. The download
control runs `build --gui`. The restart control writes the restart settings,
starts `apply --detach` and closes the app. The app keeps the agent sessions
alive while it closes.

The updater stops only the processes that it started. On Windows it waits for
the desktop app and the pilot daemon to exit and never ends them. On Linux the
unit must have `KillMode=process` so that a restart keeps the detached chat
hosts. Use `--accept-chat-resume` to accept that chats resume instead. The result
lists the chat hosts that stopped.

Before an update, write the restart settings once with
`ao-pilot update relaunch --exe PATH --env AO_DATA_DIR=... --env AO_RUN_FILE=...`
(Windows) or `--units ao-task-pilot.service,...` (Linux). The file
`update/relaunch.json` holds paths and settings only, no secret.

On Windows the helper tries to leave the job of its parent. If the job does not
allow this, the updater makes a one-shot scheduled task for the current user.
The helper deletes the task when it ends.

The update of the server on the-closet is separate from the update of the
desktop app. The desktop control updates the local app only. Check the
compatibility before you install an update that changes the queue protocol.

### Enroll the human planning client

The optional desktop credential is separate from both worker credentials.
Generate its private key on the PC under `planner/worker.key` alongside the
pilot installation. Send only the CSR to the pilot CA and install the signed
client certificate as `planner/worker.pem`. Copy the public `ca.pem` there too.
Keep this directory private to the account running the desktop.

On the home, pin the lowercase SHA-256 digest of the planner certificate's DER
bytes as `planner_fingerprint` on the PC entry in `home/home.json`. Keep the
existing worker fingerprint unchanged. Restart `ao-task-pilot.service` with
the updated binary. Check that the original worker can still read the queue.
Write `planner/worker.json` last, using the same project and address as the PC
worker config and a distinct local relay session such as `desktop-planning`.
Refresh the tree. An invalid installed certificate fails the request.
Removing the optional config restores the PC worker view. To revoke the
credential, remove its pin at the home and restart the service.

The home checks the peer and certificate before granting the Principal
access to list, show, tree, deps, create, edit, move and dependency changes.
The principal can review a submission only if the task names the principal as reviewer.
The service refuses provider sessions, claims and cancellations with this credential. The pilot trusts the OS account on each host. Use
separate OS accounts for workloads that must not read the desktop's files.

## Run a scripted check on Windows

Open **Task Pilot** in `%USERPROFILE%\.ao\task-pilot` (the Windows shortcut).
**Refresh** reads the project tree. **Run host check** runs a fixed three-task
test. Allow about 30 seconds for the Linux worker to pick it up. A failed check
can be resumed with the same button. Keep just one launcher open during a run.

1. The PC worker creates a summary and three tasks in one request. Two tasks
   require specific machines. The third can run anywhere after both complete.
2. The PC records the native Windows runtime. The-closet receives a message,
   claims the Linux task, replies with local runtime information and submits
   evidence. Neither worker interprets a task or message as a shell command.
3. The PC verifies the Linux reply, checks that the join is blocked pending
   review, approves the evidence and finishes the join. The tree shows 3 of 3.

This is a separate project named `ao-native-pilot`. Only the pilot worker
programs use the agent CLI. They are deterministic test programs. They do not
consume a provider subscription, modify a repository, or launch model sessions.
The launcher is independent of the normal AO desktop and shows the first 100
roots. Existing projects and the existing self-hosted service are unchanged.

## What runs where

| Machine | Persistent state and process |
| --- | --- |
| the-closet | The user unit `ao-task-pilot.service` hosts independent project queues under `~/.ao/task-pilot/home/teams/<project-id>/team.sqlite3`. The original project ID is `ao-native-pilot`. A dedicated HTTPS listener uses the Tailscale address on port 17443. |
| the-closet | `ao-native-chat.service` runs the native AO daemon and holds remote agent sessions and their history. |
| PC | The AO Desktop shortcut launches an isolated desktop profile and local AO daemon. The desktop connects to the remote native daemon using saved pairing. |
| the-closet | The user unit `ao-task-pilot-worker.service` runs the fixed test worker every 20 seconds within a supervised session. Its ID is `closet-worker` and its placement ID is `the-closet`. |
| PC | `Task Pilot.lnk` starts the [Windows launcher](../scripts/Task%20Pilot.pyw) and its on-demand worker `pc-worker` with placement ID `pc`. The pending check ID survives interrupted runs. |

Both services are enabled for the Linux user's service manager. No SSH connection
is involved in normal checks. SSH provisioning on December 13 prompted for a
Tailscale SSH check. The Tailscale network must still be connected.

The [pilot supervisor](../backend/cmd/ao-pilot/main.go) gives its child an
ephemeral loopback port, run file and random credential. It checks project,
session, operation and credential before forwarding only queue arguments over
mutual TLS. The [home](../backend/internal/service/team/pilot.go) maps the
verified client certificate fingerprint and peer address to an enrolled worker.
The [queue](../backend/internal/service/team/python/aoteam/queue.py) checks the
binding, eligibility and current run under the database transaction.
It never opens a substitute local queue during a partition.

The pilot trusts the user account on each machine. The client key is accessible
to that account. Keep untrusted workloads out of the pilot. Only the scripted
checks use fixed workers. For native chats the local daemon validates the
session and forwards commands using the machine certificate. The home maps
the host, provider and session identifier to a queue actor. Per-launch
credentials at the home, recovery after reboot and transcript migration
between hosts remain outside this check.

## Maintenance

All pilot files are under `~/.ao/task-pilot` on each machine. Keep private keys,
certificates, working state and generated configuration out of the repository.
The pilot uses its own CA. The current server and worker certificates expire on
**December 13, 2027 UTC**. The PC planning certificate expires on
**December 14, 2027 UTC**. Renew before expiry. For a changed peer or replacement
certificate, verify the new device and update the corresponding peer and leaf
SHA-256 fingerprint in the home configuration. Issue a new stable host ID for a
replacement machine. Never repurpose an old ID for another machine.

- Check Linux service status with
  `systemctl --user status ao-task-pilot.service ao-native-chat.service ao-task-pilot-worker.service`.
  Inspect the respective user journal for connection or certificate errors.
- To revoke a machine, remove its entry in `home/home.json` and restart
  `ao-task-pilot.service`. Keep the original binding for recovery. A removed
  machine cannot access the queue. Existing claims stay assigned.
- To shut down the pilot, use
  `systemctl --user disable --now ao-task-pilot-worker.service ao-task-pilot.service`.
  Keep the database for later use. The main AO service runs separately.
- To resume, use
  `systemctl --user enable --now ao-task-pilot.service ao-task-pilot-worker.service`.
- To update, use `ao-pilot update` (see "Update the desktop app"). To build by
  hand, build `./cmd/ao` and `./cmd/ao-pilot` from `backend` for the target OS. The
  pilot directory contains both binaries in `bin` and the [test worker](../scripts/task-pilot.py)
  in its root. The home binary embeds the Python team runtime and requires
  Python 3.11 or later. The Windows shortcut uses the existing Python environment.
  Stop the pilot services before replacing the binaries, then start them again.

## Troubleshooting

- If the desktop shows the queue as unavailable, check Tailscale connectivity, the home service status, and certificate validity. Refresh the task pane after the connection recovers. The agent should reuse the same request ID for an uncertain mutation.
- If a chat is exited following a daemon restart, reopen it in AO and use Resume agent when available. Its existing conversation remains associated with the original host and session.
- If a project exists on only one machine, register the corresponding checkout on the other host through the project sidebar. A machine without a registered checkout cannot launch the project's native chat.
- If usage shows a dash, check the provider login and the selected host. Gemini and Muse depend on local PC readings.

## Verification of the initial deployment (December 13, 2026)

The PC and Linux raced to claim T-1. Linux won and Windows got `TASK_TAKEN`.
After restarting the pilot home the same request replayed generation 1. Two
complete checks (T-2 and T-6) produced six more completed tasks. Both machines
acknowledged the first test thread. During an intentional outage the PC received
`TASK_HOME_UNAVAILABLE` on create. Temporary PC revocation returned
`TASK_FORBIDDEN`. Reinstatement restored the same seven completed tasks.
Both Linux units and the existing AO service were active and enabled afterward.
No operating system reboot or provider conversation transfer was tested.

The PC desktop was subsequently enrolled as a planning client on the-closet.
The live queue identified it as the Principal. A stale edit to the completed
agent-created T-10 reached the revision check and a current-revision edit
reached the closed-task check. Both were rejected. The ordinary worker was
denied at the permission check. All task and dependency rows matched the
pre-deployment backup. Successful edits of open agent-created tasks were
tested on an isolated queue.

## Subscription usage

The sidebar shows the percentage used for each five-hour and weekly window.
Hover over a reading for the account, last check and reset time when available.
An asterisk marks readings older than 15 minutes. A dash means no current
reading is available. The usage host picker is independent of the chat target.

All hosts shows Claude and Codex readings from connected hosts by default.
Matching email, organization and plan use the latest reading. Filter by
machine to see its own logins. On the PC, Gemini
uses the Gemini Models group from the signed-in Antigravity CLI (agy 1.5.22+
with usage --json). The Windows pilot looks in the worker configuration
directory under bin/agy.exe and then in the local app data agy/bin directory.

Muse shows estimated USD for this calendar month in local time. AO sums
unique model completions from local Muse Code session logs at published
token rates. A ≥ marks incomplete pricing. Other API clients, tools and
billing adjustments are excluded. Only totals go to the renderer.
