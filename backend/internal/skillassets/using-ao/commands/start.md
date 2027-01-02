# ao start

Fetch (if needed) and open the Orchestrator desktop app. The desktop app owns the daemon, state, and updates. `ao start` no longer runs a daemon: it resolves the installed app (or downloads the latest release), opens it, and exits. It is not available in a Cloud session.

On macOS a downloaded build is opened only when it is signed with Orchestrator's Developer ID. Otherwise `ao start` deletes the download, opens nothing and fails.

## Syntax

```
ao start [flags]
```

## Flags

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output start result as JSON | - |

## Examples

```bash
# Open the Orchestrator desktop app
ao start
```

```bash
# Open the app and get the result as JSON
ao start --json
```
