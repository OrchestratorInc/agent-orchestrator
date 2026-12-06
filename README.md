# Manual re-check: #9761 at 57d45ac

Evidence only. This branch is not part of any PR.

**Setup (6 Dec 2026):** one isolated dev instance from #9761's head `57d45ac`. Its data, run file and Electron profile were under `~/.ao/dev/run-ao273-rc`, on daemon port 3500, with CDP on 9333. Telemetry went only to a local capture stub on `127.0.0.1:3700`, with Sentry off and no production PostHog. The test pages came from `127.0.0.1:3701`. Everything was driven over CDP, so the user's focus was never taken.

**Method:** the dev-only `__uiUsage.flush()` runs before and after each check, so each `ao.ui.usage_summary` holds only that check's counts. `counters.jsonl` has the `browser_*` counters of each summary, plus whether the full payload contained any URL.

| # | Check | Expected | Received |
| --- | --- | --- | --- |
| 1 | Address-bar load (the panel's own form) | `addressbar` 1 | `browser_user_navigation_addressbar_count: 1` |
| 2 | Page link click in the person's tab, no agent command | `link` 1 | `browser_user_navigation_link_count: 1` |
| 3 | First DevTools open on a fresh session (Browser controls → Open DevTools) | `devtools_open` 1 | `browser_devtools_open_count: 1` |
| 4 | The agent runs `ao browser open` once | `agent` 1 | `browser_agent_navigation_count: 1` |
| 5 | The person's address-bar load while the agent's `ao browser wait --ms 25000` is running | `addressbar` 1, `agent` 0 | `browser_user_navigation_addressbar_count: 1` only |
| 6 | The person's link click in the tab the agent is using (it was the agent's target after check 4) | `link` 1, `agent` 0 | `browser_user_navigation_link_count: 1` only |

None of the summaries contained a URL.
