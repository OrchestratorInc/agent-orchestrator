# ao doctor

Run local Orchestrator health checks. Use this to diagnose setup problems or verify the environment is correctly configured.

Fix `FAIL` lines. Under `Agent harnesses`, an agent passes when the running daemon reports it installed, even if its binary is not on this shell's PATH; a `WARN ... not found in PATH` for an agent the user does not use needs no action. `ao agent ls` adds each agent's sign-in state.

Neovate gets a `WARN` on any version other than `0.28.5`. To restore that version, use Reinstall on Neovate Code in Orchestrator's harness settings.

## Syntax

```
ao doctor [flags]
```

## Flags

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output health checks as JSON | - |
| `-v, --verbose` | List every agent harness, including the ones that are not installed | - |

## Examples

```bash
# Run health checks
ao doctor
```

```bash
# Get health check results as JSON
ao doctor --json
```
