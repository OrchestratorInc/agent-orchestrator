---
name: ao-usage
description: >-
  Orchestrator's token usage and estimated cost per coding-agent login on
  each computer, plus how full each login's usage limits are. Only when the
  user asks: "usage", "costs", "what did I spend", "how many tokens", "how
  close am I to my limit", or the weekly usage routine. Never in digests or
  unprompted reports.
---
Follow the ao-rules skill. Read-only. Run on every computer, in parallel. Cloud has no usage here: say so if the user asks about Cloud.

`usage` with `host` and `days` (default 7, at most 90) returns:
- `accounts[]`: each coding-agent login with `id`, `provider`, `plan`, and `limits.windows[]` (`label`, `usedPercent`, `resetsAt`).
- `usage[]`: per `accountId`, `inputTokens`, `outputTokens` and `costNanos` (divide by 1e9 for dollars).

**Tokens and cost**: per computer and combined, tokens and cost per login. Every figure is an estimate at Orchestrator's prices: a subscription isn't billed per token.

**Limits**: one line per login and window: how full it is and when it resets, in the user's timezone. Name a login by provider and plan, never by email. Warn at 80% or more.

## Weekly usage routine
Only when the user asks for it: Mondays at 9:00, runs "Tokens and cost" for 7 days and "Limits", in at most 6 lines.
