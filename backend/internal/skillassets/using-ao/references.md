# Quick Reference

Natural-language-to-command mappings for common Orchestrator tasks.

| You want to... | Command |
|---|---|
| Show me this webpage / open this page | `ao preview "<url>"` |
<!-- test suite: on -->
| Start an existing configured dev app, or keep a pull request's version running | `ao preview start [configuration]` |
| Open a session's app from another computer | `ao preview forward <session> --host NAME` |
<!-- test suite: off -->
| Start an existing configured dev app | `ao preview start [configuration]` |
<!-- test suite: end -->
| Check or stop the worker's managed dev app | `ao preview status` / `ao preview stop` |
| Show this Markdown or HTML file without a server | `ao preview "<workspace-path>"` |
| Hand off a newly created artifact (any file type) | `ao artifact add "<path>"`; it renders in the Artifacts tab, so do not `ao preview` it |
| Inspect and verify this webpage as the agent | `ao browser open "<url>"`, then `ao browser snapshot` |
| Drive the shared remote browser on a self-hosted host (`AO_AGENT_BROWSER_URL` set) | Read [commands/browser-remote.md](commands/browser-remote.md); `ao browser get url`, `ao browser snapshot` |
| Click or fill a page element | `ao browser snapshot`, then `ao browser click <ref>` or `ao browser fill <ref> "<text>"` |
| Check frontend runtime failures | `ao browser errors` and `ao browser console` |
| Diagnose a request/API/CORS/auth/redirect failure when normal page evidence is insufficient | `ao browser network start`, reproduce once, then `ao browser network stop` |
| Check network capture without enabling it | `ao browser network status` or `ao browser network list` |
| Open the user's real Chromium debugging surface | `ao browser devtools open` |
| Close the shared DevTools window when explicitly requested | `ao browser devtools close` |
| Capture the page | `ao browser screenshot [path]` |
| Spawn a worker on issue N | `ao spawn --project <p> --issue N --name "<=100 chars>" --prompt "..."` |
| Message a running agent | `ao send --session <id> --message "..."` |
| Kill a session | `ao session kill <id>` |
| List sessions | `ao session ls` |
| Set up Orchestrator for a new user | Choose the repository, then run `ao setup --path <repo> --json`; see [commands/setup.md](commands/setup.md) |
| Register a repo as a project | `ao project add --path <abs-path> --name <name>` |
| List projects | `ao project ls` |
| Check installed agent harnesses and readiness | `ao agent ls --refresh` |
| Start on, or move a session to, another Claude Code or Codex account | `ao account ls`, then `ao spawn --account <id>` or `ao account switch <session> <id>`; see [commands/account.md](commands/account.md) |
| Rename a worker session (not the orchestrator) | `ao session rename <id> "<name>"` |
| Restore a killed session | `ao session restore <id>` |
| Clean up terminated sessions | `ao session cleanup` |
| Make a Docker container this session starts survive Orchestrator cleanup | `docker run --label ao.session=$AO_SESSION_ID --label ao.spare=true ...` |
| See a session's details | `ao session get <id>` |
<!-- test suite: on -->
| Set up a VM or headless machine so it shows up on the user's devices | Read [commands/hosts.md](commands/hosts.md), then `ao remote setup USER@HOST -i KEYFILE` |
| Copy this machine's settings to another machine | `ao config export FILE`, then `ao config import FILE` there |
<!-- test suite: off -->
| Set up a VM or headless machine so it shows up on the user's devices | Read [commands/hosts.md](commands/hosts.md); install over SSH, then `ao remote on` |
<!-- test suite: end -->
| Open the desktop app | `ao start` |
| Check the daemon is up | `ao status` |
| Run health checks | `ao doctor` |
| Clear the preview panel | `ao preview clear` |
| List orchestrator sessions | `ao orchestrator ls` |
| Attach a PR you just opened | `ao session claim-pr "$AO_SESSION_ID" <pr-url> --no-takeover` right after `gh pr create`, unless it already shows on your session |
| Claim an existing PR for the current session | `ao session claim-pr <pr-ref>` (`AO_SESSION_ID`) |
| Claim an existing PR for another session | `ao session claim-pr <id> <pr-ref>` |
| Merge a pull request | `ao pr merge <pr-number> --url <pr-url> --expected-head-sha <sha>` |
| Resolve pull-request review threads | `ao pr resolve-comments <pr-number> [comment-id...]` |
| Submit a code review verdict | `ao review submit <session-id> --run <run-id> --verdict approved` |
| Get an independent / adversarial review of a worker's implementation PR | `ao review trigger` (inside the owning worker), or `ao review trigger <worker-session-id>` |
| Review someone else's PR | Use a normal worker with a `--no-takeover --review` claim and submit the requested provider review directly |
| Inspect, cancel, or rerun a review | `ao review ls [session-id]`, `ao review cancel [session-id]`, or `ao review trigger [session-id] --rerun` |
| Configure a project's default branch or model | `ao project set-config <id> --default-branch <branch> --model <model>` |
| Read or update project rules / instructions (worker or orchestrator) | `ao project get <id> --json`, then `ao project set-config <id> --agent-rules "<text>" --orchestrator-rules "<text>"` |
| Bring a repository's Conductor scripts, env, or prompt over | Read [commands/conductor.md](commands/conductor.md); then `ao project set-config` |
| Import or continue an existing Claude Code, Codex, or other supported agent session from a terminal | Read [commands/import.md](commands/import.md). Use **Settings → Agents → agent → Import** |
| Import projects from a legacy Orchestrator install | `ao import --dry-run` (preview), then `ao import -y` |
