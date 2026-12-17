# Orchestrator Bot for Grok Bot

Skills that let a Grok Bot run Orchestrator from chat: see what every session is doing, answer agents' questions, talk to each project's orchestrator, act on sessions and PRs, get events the moment they happen, and update itself.

The bot uses the **Orchestrator connector** (Orchestrator Cloud's MCP server at `https://api.aoagents.dev/mcp`). When the user connects it, they sign in on Orchestrator's own page and tick the computers the bot may use. The connector gets an operate-level Orchestrator Cloud key for those computers and Cloud: it can read, start, message, answer and end sessions, but not merge a PR itself or delete anything for good. Nothing is installed on the user's computers or on the bot's box: each computer only needs Orchestrator with remote access on.

| Skill | What it does |
|---|---|
| `ao-rules` | Shared rules: how the bot reaches Orchestrator, hosts, tools, orchestrator-first routing, who decides, secrets |
| `ao-setup` | Adds the connector, finds your computers and Cloud, connects the event webhook, turns on routines |
| `ao-status` | What's running, waiting, ready to merge; the daily digest |
| `ao-orchestrator` | Sends your request to a project's orchestrator and relays its reply |
| `ao-answer` | Shows waiting questions and approvals as cards and sends your pick back |
| `ao-actions` | Interrupt, restore, merge through the orchestrator, review, files, one worker, automations |
| `ao-event` | Handles one event from the webhook: questions, PR news, finished, failed or stopped agents |
| `ao-proof` | Checks that a session's PR shows proof of what was asked, and asks the agent once for what's missing |
| `ao-watch` | Watches a session and its PRs and messages you on a change |
| `ao-checkup` | Long turns, long waits, failed starts, agents that need a sign-in |
| `ao-usage` | Tokens, estimated cost and limits per coding-agent login |
| `ao-report` | One project's briefing as an HTML page |
| `ao-handoff` | Moves a session's work from a computer to Orchestrator Cloud |
| `ao-learnings` | Turns what a session learned into rules in the project's agent instructions, through a PR |
| `ao-templates` | Saved prompts with variables |
| `ao-tracker` | A plan per project: goal, milestones, next steps, decisions |
| `ao-update` | Checks the published skills, verifies their sha256 and rewrites the changed ones, keeping your edits |

## Needs

- An Orchestrator Cloud whose connector has the tools in `ao-rules`. Production has them.
- Remote access on each computer the bot should reach, signed in to the same account.
- For events: the Grok Bot routine webhook (setup connects it).

What the operate key can't do, and the skills say so instead: merge (the bot asks the project's orchestrator), add a project, resume an exited agent, clean up workspaces, delete an automation. Answers always carry the user's own pick (`pending_respond` takes `confirmed` only for that), so away mode collects requests instead of answering them. The connector's webhook sends events only for sessions the bot started or took over; the waiting check routine covers the rest.

## Install

**Grok Bot:** open the [Orchestrator Bot template](https://x.ai/bot/1WTqU5Ql7Ysftsg4KpWjW) and choose **Add to Grok Bot**, then say "set up AO". Setup adds the connector; press Connect, sign in, tick your computers and press Allow. Say "update Orchestrator Bot" later to get skill updates.

To build the bot yourself instead, create a bot and save each `published/<id>/SKILL.md` as a skill (ask the bot to use UpdateSkill with the frontmatter name and description and the rest of the file as the body).

## Publishing and updates

Edit skills in `skills/`. Installed bots never read that folder, so an edit there reaches no one until you publish it.

To publish, run `python3 make-manifest.py <version>` with a version never published before, and merge the result. A reused version makes bots treat the changed skills as the user's own edits and skip them. It copies `skills/` to `published/` and writes `manifest.json` (version plus sha256 per skill, with paths in `published/`). Merging it to `main` releases it: every installed bot gets it at its next update. Never edit or delete `published/` by hand: a file there that doesn't match the manifest stops every bot's update with `HASH_MISMATCH`. CI checks that they match.

Installed bots run `ao-update`: it reads the newest commit on `main`, downloads the manifest and the skills from that exact commit, checks every sha256, and rewrites the skills only if all match. A skill the user edited is offered as a merge or kept, never overwritten silently. A skill the release no longer has is deleted only after the user's yes. The one exception is the first update from the 7-skill version: it still runs that version's updater, which replaces every changed skill, as each of its updates does today, so edits to those 7 skills are lost on that update. Save a copy of any you edited first.

`published/` holds only the newest version. Earlier ones stay in git history at the commits that list them in `manifest.json`, and `ao-update` reads them from there when it merges a user's edits.

### The earlier 7-skill version

The 7-skill version (2026.12.05.1, now in git history) doesn't use the connector or a key. It runs shell commands on the user's own computer through the Grok Bot desktop app and calls that computer's Orchestrator API on loopback, which acts as the user with no limit; for a remote computer it sends the remote-access password from `~/.ao-grok/<name>.header`. Its files can't move to an operate key: publishing this version moves it. Its `ao-update` installs this version and stops. The bot has no connector at that point. The first skill that needs Orchestrator finds no Orchestrator tools and runs ao-setup "Connect" (ao-rules "Errors"); saying "set up AO" does the same. The old access stays until the user removes it: `~/.ao-grok` on each computer (ao-setup names it), the computer's remote-access password (change it in Orchestrator), and the Grok Bot desktop app's access to the computer.

## Tested

Run on 2026-12-15 against staging Orchestrator Cloud (release d97dedc0) with a real Grok Bot, its Orchestrator connector signed in through Orchestrator's page, one computer ticked, and these skills installed:

| Flow | Result |
|---|---|
| Install the 17 skills over the 18 | All 17 saved; the bot had no `ao-cleanup` to remove |
| `ao-setup` with a new connector | Came up signed in, because Grok reused the sign-in of a connector at the same URL, so no Connect card. Found the computer and 3 Cloud projects and saved the hosts note |
| Start a Cloud worker and relay its reply | Started by the connector's key (owner "www.cursor.com (MCP sign-in)"); replied "ready" 46 s later; the bot relayed it |
| End that session | Refused: "This key is operate, and DELETE /orgs/{orgId}/sessions/{sessionId} needs manage". The bot told the user to end it in Orchestrator; the session kept running. Since then an operate key can end a session; not run again with a bot |
