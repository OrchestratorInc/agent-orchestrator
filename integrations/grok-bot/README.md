# Orchestrator Bot for Grok Bot

Skills that let a Grok Bot run Orchestrator from chat: see what every session does, answer agents' questions, talk to each project's orchestrator, act on sessions and PRs, and hear about events the moment they happen.

The bot uses the **Orchestrator connector**, Orchestrator Cloud's MCP server at `https://api.aoagents.dev/mcp`. The user signs in on Orchestrator's own page and ticks the computers the bot may use. The connector then gets an operate key for those computers and Cloud: it can read, start, message, answer and end sessions, but not merge a PR or delete anything for good. Nothing is installed on the user's computers. Each one needs Orchestrator with remote access on, signed in to the same account.

| Skill | What it does |
|---|---|
| `ao-rules` | What every other skill needs: hosts, reading sessions, failures, who decides, secrets |
| `ao-setup` | Connects Orchestrator, finds the computers, turns on live events and routines |
| `ao-status` | What runs, waits or is wrong; PRs ready to merge; usage; the daily digest |
| `ao-answer` | Shows questions and approvals as cards and sends the user's pick back; away mode |
| `ao-orchestrator` | Passes a request to a project's orchestrator and brings back the reply |
| `ao-actions` | Stop, end, restore, merge, proof, review, files, one worker, schedules |
| `ao-watch` | Follows one session or PR |
| `ao-event` | Handles one live event |
| `ao-handoff` | Moves a session's work from a computer to Orchestrator Cloud |
| `ao-update` | Updates these skills and keeps the user's edits |

## Install

Open the [Orchestrator Bot template](https://x.ai/bot/1WTqU5Ql7Ysftsg4KpWjW), choose **Add to Grok Bot** and say "set up Orchestrator".

All bots of one Grok user share one skill folder. Installing or changing an `ao-*` skill in one bot changes it in all of them.

## Change a skill

- Keep the frontmatter in this exact shape: `name`, then `description: >-` with indented lines. `make-manifest.py` checks it.
- Keep each skill to one job. `ao-rules` is read with every other skill, so put only shared rules in it.
- The tools' own descriptions come from the connector. Don't repeat them here.

## Publish

Installed bots read only `manifest.json` and `published/` at the newest `grok-bot-<version>` tag. Editing `skills/` or merging to `main` changes nothing for them.

To publish, run `python3 make-manifest.py <version>` (for example `2026.12.19.1`: numbers and dots only, higher than every earlier release) and merge the result. It copies `skills/` to `published/` and writes each file's sha256. Then tag the merge commit `grok-bot-<version>` and push the tag: every bot gets the release at its next update. Bots on 2026.12.18.1 or older still read `main` until they install a newer release, so a merge reaches them before the tag does. Never edit `published/` by hand, and never delete it: a file there that doesn't match the manifest stops every update with `HASH_MISMATCH`.

`ao-update` replaces a skill only if its text is one we published. A skill the user edited is shown to them first. A skill that a release removes is deleted only after their yes.

**Bots on version 2026.12.05.1.** That version has 7 skills and runs commands on the user's computer instead of using the connector. Its own updater installs the next release and replaces every changed skill, so edits to those 7 skills are lost in that one update. After it, the bot has no connector: the first skill that needs Orchestrator runs `ao-setup`, which connects the user and explains the change.
