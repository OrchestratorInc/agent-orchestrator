# Manual check: browser telemetry PRs #9755, #9760, #9761

Evidence only. This branch is not part of any PR.

**Setup (5 Dec 2026):** one isolated dev instance built from a local-only merge of #9755, #9760 and #9761 on `origin/main`. Its data, run file and Electron profile were under `~/.ao/dev/run-ao273-e2e`, on port 3500. Telemetry was turned on (`AO_TELEMETRY_REMOTE=posthog`, `AO_TELEMETRY_RENDERER=on`), but both the daemon and the renderer PostHog hosts pointed at a local capture stub on `127.0.0.1:3700`, with a dummy project key, and Sentry was off. No event went to the production PostHog project. Payloads below are copied from what the stub received. Install ID, GitHub login and the project/session grouping IDs are replaced with `<redacted>`.

| File | PR | What it shows |
| --- | --- | --- |
| `9755-cli-events.json` | #9755 | `ao.cli.invoked` / `ao.cli.active` from real `ao browser open/snapshot/click/tabs` runs. The paths arrive as plain text. `ao browser teleport`, posted to the same daemon endpoint the CLI uses, arrives hashed. |
| `9760-browser-tool-switch.json` | #9760 | `ao.usage.browser_tool_switch` after a Claude Code chat session ran `ao browser open …` and then `npx --yes playwright --version`. |
| `9760-local-counts-after-flush.txt` | #9760 | The local count rows after the flush. `ao_browser` is kept only for ordering and is never sent; `playwright_script` is zeroed once sent. |
| `9761-ui-usage-summary.json` | #9761 | Two `ao.ui.usage_summary` flushes with the new Browser panel counters. Round 1: address bar 2, link 1, agent 2, new tab 1, DevTools 1. Round 2: address bar 2, link 1 (a same-page `#section` link), agent 1, device preset 1. Neither contains a URL. |
| `9761-browser-panel-devtools-device.png` | #9761 | The Browser panel after DevTools was opened and the iPhone SE device preset chosen. |
| `9761-browser-panel-fragment-link.png` | #9761 | A person's tab after clicking the same-page `#section` link (cropped to the Browser panel). |
