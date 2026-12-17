# ao validate, ao plan, ao apply, ao export, ao adopt, ao schema

Orchestrator as code: an `orchestrator.yaml` (`apiVersion: ao/v1`) describes the
organization's AO Cloud projects, computer images, cloud computers,
orchestrators and automations. AO Cloud is the state. Agents plan; people and
CI apply exactly the plan they reviewed.

## Syntax

```
ao validate [-f FILE] [--offline]
ao schema [--remote]
ao plan [-f FILE] [--prune] [--allow-destroy] [--refresh-only] [--markdown]
ao apply PLAN_ID [-f FILE] [--wait=false] [--timeout 60m]
ao apply [-f FILE] [--yes] [--prune] [--allow-destroy]
ao apply --last
ao export [TYPE NAME] [--set NAME | --all] [--out FILE [--force] | --merge] [--source last-applied] [--format yaml|json]
ao adopt TYPE NAME [-f FILE]
```

All take `--json` and `--org ORG`. They use the `ao login` sign-in, or an API
key in `AO_API_KEY` (plan needs `read`, apply needs `manage`). The file is
found by walking up from the working directory to the repository root;
`-f` names another.

## Exit codes

| Exit | `ao plan` | `ao apply` |
|---|---|---|
| `0` | No changes (marking adopted resources as managed is not a change) | Applied, or nothing to apply; with `--wait=false`, AO Cloud accepted the apply, which may still be running |
| `1` | AO Cloud unreachable | A step failed; nothing was rolled back |
| `2` | The file is invalid | Wrong usage, or (without a plan id) the file is invalid |
| `3` | A person must decide: a resource exists but no file manages it (`EXISTS_UNMANAGED`, fix with `ao adopt`), another file manages it (`MANAGED_BY_OTHER`), or it is protected (`PROTECTED`, needs `--allow-destroy`) | The plan is stale (`PLAN_STALE`: run `ao plan` again), the file differs from the planned one, another apply runs, a confirmation is needed, or only an organization admin may apply |
| `4` | | Still applying when `--timeout` ended; AO Cloud keeps going |
| `5` | Refused by the API key's level | Refused by the API key's level, or run inside an AO session without `AO_API_KEY` |
| `6` | There are changes to apply | |

## Rules

- Never run `ao apply` from a session. It is refused there unless `AO_API_KEY`
  is set, and even then apply only when the user asked for it.
- To change the setup, edit the file, run `ao validate --offline`, then
  `ao plan --markdown > plan.md` and put `plan.md` in the pull request body
  (`gh pr create --body-file plan.md`).
  The plan id (`pln_...`) in it is what a person or CI applies.
- In an AO Cloud session `ao plan` needs `AO_API_KEY` (the session's own
  credential cannot plan yet). Without it, open the pull request with the file
  change and the `ao validate --offline` result, and say a person or CI must
  run `ao plan`.
- Keep `x-` keys: they are the file's notes for tools and people, and `ao adopt`
  and `ao export --merge` keep them.
- Environment variables are names only (`env: [DATABASE_URL]`). Never write a
  value into the file, a plan or a pull request.
- A resource left out of the file is released (kept, no longer managed), not
  deleted, unless the plan is made with `--prune`.
- `ao adopt computer NAME` brings something made in the app or with
  `ao hosts create` under the file; `ao plan` then shows `adopt`.

Reference: [docs/orchestrator-file.md](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/orchestrator-file.md).
