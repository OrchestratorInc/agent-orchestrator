# Orchestrator Bot for Grok Bot

Skills that let a Grok Bot run Orchestrator from chat: see what every session is doing, answer agents' questions, talk to each project's orchestrator, act on sessions and PRs, get events the moment they happen, and update itself.

The bot uses the **Orchestrator connector** (Orchestrator Cloud's MCP server at `https://api.aoagents.dev/mcp`). When the user connects it, they sign in on Orchestrator's own page and tick the computers the bot may use. The connector gets an operate-level Orchestrator Cloud key for those computers and Cloud: it can read, start, message and answer sessions, but not merge or delete them for good. Nothing is installed on the user's computers or on the bot's box: each computer only needs Orchestrator with remote access on.

| Skill | What it does |
|---|---|
| `ao-rules` | Shared rules: how the bot reaches Orchestrator, hosts, tools, orchestrator-first routing, who decides, secrets |
| `ao-setup` | Adds the connector, finds your computers and Cloud, connects the event webhook, turns on routines |
| `ao-status` | What's running, waiting, ready to merge; the daily digest |
| `ao-orchestrator` | Sends your request to a project's orchestrator and relays its reply |
| `ao-answer` | Shows waiting questions and approvals as cards and sends your pick back |
| `ao-actions` | Interrupt, restore, rename, merge through the orchestrator, review, files, one worker, automations |
| `ao-event` | Handles one event from the webhook: questions, PR news, finished, failed or stopped agents |
| `ao-proof` | Checks that a session's PR shows proof of what was asked, and asks the agent once for what's missing |
| `ao-watch` | Watches a session and its PRs and messages you on a change |
| `ao-checkup` | Long waits, failed starts, agents that need a sign-in |
| `ao-usage` | Tokens, estimated cost and limits per coding-agent login |
| `ao-report` | One project's briefing as an HTML page |
| `ao-handoff` | Moves a session's work from a computer to Orchestrator Cloud |
| `ao-learnings` | Turns what a session learned into rules in the project's agent instructions, through a PR |
| `ao-templates` | Saved prompts with variables |
| `ao-tracker` | A plan per project: goal, milestones, next steps, decisions |
| `ao-update` | Checks the published skills, verifies their sha256 and rewrites the changed ones, keeping your edits |

## Needs

- An Orchestrator Cloud whose connector has the tools in `ao-rules`. Production has only 13 of them today (no `pending_respond`, `pr_status`, `session_interrupt`, automations, `capabilities` or `usage`); staging has all 33.
- Remote access on each computer the bot should reach, signed in to the same account.
- For events: the Grok Bot routine webhook (setup connects it).

What the operate key can't do, and the skills say so instead: end a session (`session_stop` needs manage until Orchestrator Cloud lets an operate key end one), merge (the bot asks the project's orchestrator), add a project, resume an exited agent, clean up workspaces, delete an automation. Answers always carry the user's own pick (`pending_respond` takes `confirmed` only for that), so away mode collects requests instead of answering them. The connector's webhook sends events only for sessions the bot started or took over; the waiting check routine covers the rest.

## Install

**Grok Bot:** open the [Orchestrator Bot template](https://x.ai/bot/1WTqU5Ql7Ysftsg4KpWjW) and choose **Add to Grok Bot**, then say "set up AO". Setup adds the connector; press Connect, sign in, tick your computers and press Allow. Say "update Orchestrator Bot" later to get skill updates.

To build the bot yourself instead, create a bot and save each `skills/<id>/SKILL.md` as a skill (ask the bot to use UpdateSkill with the frontmatter name and description and the rest of the file as the body).

## Publishing and updates

After changing any skill, run `python3 make-manifest.py <version>` to rewrite `manifest.json` (version plus sha256 per skill). Installed bots run `ao-update`: it reads the newest commit on `main`, downloads the manifest and the changed skills from that exact commit, checks every sha256, and rewrites the skills only if all match. A skill the user edited is offered as a merge or kept, never overwritten silently. A skill the release no longer has is deleted only after the user's yes. The one exception is the first update from the 7-skill version: it still runs that version's updater, which replaces every changed skill, as each of its updates does today, so edits to those 7 skills are lost on that update. Save a copy of any you edited first.

**Not published yet.** `manifest.json` still lists the earlier 7-skill version, and its paths point at `published/`, which holds that version's exact files. Installed bots keep their working skills, and a bot behind that version still updates to it. Publish this version only after production Orchestrator Cloud has the connector tools above: in its own PR, run `python3 make-manifest.py <version>` and delete `published/`.

### Moving the published 7-skill version

The 7-skill version (2026.12.05.1, in `published/`) doesn't use the connector or a key. It runs shell commands on the user's own computer through the Grok Bot desktop app and calls that computer's Orchestrator API on loopback, which acts as the user with no limit. For a remote computer it sends the remote-access password from `~/.ao-grok/<name>.header`. Its own files can't move to an operate key: publishing this version is the move. What that takes:

1. Production Cloud has the connector tools above.
2. Publish this version (`make-manifest.py`, delete `published/`), then republish the template, which also needs the owner's yes.
3. An installed bot updates with its 7-skill `ao-update`, which replaces all 7 skills and adds the new ones. Then this version's `ao-update` "After an update" sees the old **AO hosts** note (`via`, `base`, `header`) and runs ao-setup "Connect": the user presses Connect, ticks computers and presses Allow.
4. The old access stays until the user removes it: the `~/.ao-grok` folder with password files on each computer (ao-setup names it), the computer's remote-access password (change it in Orchestrator to make old copies useless), and the Grok Bot desktop app's access to the computer, which this version no longer uses.

## Tested

Run on 2026-12-15 against staging Orchestrator Cloud (release d97dedc0) with a real Grok Bot, its Orchestrator connector signed in through Orchestrator's page, one computer ticked, and these skills installed:

| Flow | Result |
|---|---|
| Install the 17 skills over the 18 | All 17 saved; the bot had no `ao-cleanup` to remove |
| `ao-setup` with a new connector | Came up signed in, because Grok reused the sign-in of a connector at the same URL, so no Connect card. Found the computer and 3 Cloud projects and saved the hosts note |
| Start a Cloud worker and relay its reply | Started by the connector's key (owner "www.cursor.com (MCP sign-in)"); replied "ready" 46 s later; the bot relayed it |
| End that session | Refused: "This key is operate, and DELETE /orgs/{orgId}/sessions/{sessionId} needs manage". The bot told the user to end it in Orchestrator; the session kept running |
