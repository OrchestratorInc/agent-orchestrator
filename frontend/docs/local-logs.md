# Local logs

The app and daemon write these to `~/.ao/logs` by default. They follow the run file, so a custom `AO_RUN_FILE` moves them. Nothing is uploaded.

| To find out why | Read |
| --- | --- |
| The app quit, crashed or restarted the daemon | `desktop-lifecycle.jsonl` |
| The daemon stopped | `daemon-lifecycle.jsonl`, then `daemon-crash.log` |
| An update failed | `updater.jsonl`, and `staged-update.json` beside the `logs` folder |

Read a file before you share it, and share only what's needed.

## Crashes and exits

**`desktop-lifecycle.jsonl`** records:

- the app's start, with the Linux cgroup and OOM score;
- its quit steps and exit code;
- uncaught exceptions and unhandled rejections;
- `render-process-gone` and `child-process-gone`;
- `previous_run_unclean`, when the last run never finished quitting;
- every daemon start, exit (code, signal, uptime), restart decision and cancellation. The reason for a restart is written before it happens.

**`daemon-lifecycle.jsonl`** records the daemon's start, a lost link to the app, why it shut down (a signal, a request or a server error) and the error that `Run` returned.

**`daemon-crash.log`** has Go's own crash output, such as panics and SIGBUS.

The JSONL files rotate at 2 MiB and keep two older copies. The crash log rotates at 1 MiB. All are readable only by the user (mode `0600`). URLs, credentials, long tokens and long quoted text are removed from errors, and the home folder shows as `~`. Prompts and terminal output are never written.

## Updates

**`updater.jsonl`** records each decision the updater makes. It keeps one older file, `updater.jsonl.1`, each up to 1 MiB and mode `0600` on macOS and Linux. Network addresses and authorization text are removed. Native error messages, stacks, codes and causes stay, so check the file before you share it.

### When a macOS update won't prepare

Copy `updater.jsonl` and `staged-update.json` before anyone tries again. Then compare times, process IDs and versions with `ShipIt_stderr.log` and `ShipItState.plist` in `~/Library/Caches/dev.agent-orchestrator.desktop.ShipIt/`.

| Record | What it tells you |
| --- | --- |
| `native-preparation-watchdog` | Which time limit was hit, and the last progress |
| `native-error` | The original error, before the app reworded it |
| Preparation samples | Elapsed and idle time, bytes, free space, and when the update folder was made |
| Probe records | Read errors, and whether the search gave up |
| Late native completion | Whether the app accepted it |
| `power-suspend`, `power-resume` | Whether the Mac slept. Sleep doesn't count toward the limits, and waking gives a new idle window |

A time limit doesn't stop macOS from preparing the update. If it finishes later for the same version and channel, the app clears the error and offers the install again. It never restarts an install that already failed. A native error, or an update that was discarded, rules this out. If preparation stays stuck, **Relaunch AO** starts a fresh process.

## Limit the daemon on Linux

Experimental. `AO_DAEMON_SCOPE=systemd` runs the daemon in its own systemd scope in `app-ao.slice`, so it and its agents are separate from the app. `AO_DAEMON_MEMORY_HIGH` and `AO_DAEMON_MEMORY_MAX` set limits for it, such as `12G` or `80%`.

Without a systemd user manager (Flatpak, containers, other init systems), the daemon's `oom_score_adj` is raised to 300 instead, which its agents inherit. A test with the same slice and memory settings runs first. If a scoped daemon still exits before it's ready, the app stops using the scope for that run and tries once more with the fallback.
