# Orchestrator Bot for Grok Bot

Skills that let a Grok Bot run Orchestrator from chat: see what every session is doing, answer agents' questions, talk to each project's orchestrator, act on sessions and PRs, get events the moment they happen, and update itself.

The bot runs the `ao` command on its own cloud computer (the box). `ao login` signs it in to your Orchestrator account once, and `--host <machine>` or `--host cloud` picks where each command runs. Nothing is installed on your computers: each one only needs Orchestrator with remote access on (`ao remote on`, or remote access in Orchestrator's settings).

| Skill | What it does |
|---|---|
| `ao-rules` | Shared rules: where `ao` runs, hosts, commands, orchestrator-first routing, who decides, secrets |
| `ao-setup` | Installs `ao` on the box, signs in, finds your machines and Cloud, connects the event webhook, turns on routines |
| `ao-status` | What's running, waiting, ready to merge; the daily digest |
| `ao-orchestrator` | Sends your request to a project's orchestrator and relays its reply |
| `ao-answer` | Shows waiting questions and approvals as cards and sends your pick back; away mode |
| `ao-actions` | Stop, resume, restore, merge, review, files, one worker, automations |
| `ao-event` | Handles one event from the webhook: questions, PR news, finished, failed or stopped agents |
| `ao-proof` | Checks that a session's PR shows proof of what was asked, and asks the agent once for what's missing |
| `ao-watch` | Watches a session and its PRs and messages you on a change |
| `ao-checkup` | Stuck sessions, failed starts, agents that need a sign-in, session memory |
| `ao-cleanup` | Removes ended sessions' workspaces after your yes |
| `ao-usage` | Tokens, estimated cost and limits per coding-agent login |
| `ao-report` | One project's briefing as an HTML page |
| `ao-handoff` | Moves a session's work from a machine to Orchestrator Cloud |
| `ao-learnings` | Turns what a session learned into rules in the project's agent instructions, through a PR |
| `ao-templates` | Saved prompts with variables |
| `ao-tracker` | A plan per project: goal, milestones, next steps, decisions |
| `ao-update` | Checks the published skills, verifies their sha256 and rewrites the changed ones, keeping your edits |

## Needs

- An Orchestrator release with `ao login` and `--host` on `ao call`. Setup says `TOO_OLD` until then.
- Your Orchestrator sign-in on the bot's computer. For now it is your full account sign-in, so the bot gets full access to your account; setup warns you before you sign in. It moves to an operate-level Cloud key before the template is made public.
- Remote access on each machine the bot should reach.
- For events: the Grok Bot routine webhook (setup connects it).

## Install

**Grok Bot:** open the [Orchestrator Bot template](https://x.ai/bot/1WTqU5Ql7Ysftsg4KpWjW) and choose **Add to Grok Bot**, then say "set up AO". Setup installs `ao` on the box, sends you a sign-in link and code, and lists your machines. Say "update Orchestrator Bot" later to get skill updates.

To build the bot yourself instead, create a bot and save each `skills/<id>/SKILL.md` as a skill (ask the bot to use UpdateSkill with the frontmatter name and description and the rest of the file as the body).

## Publishing and updates

After changing any skill, run `python3 make-manifest.py <version>` to rewrite `manifest.json` (version plus sha256 per skill). Installed bots run `ao-update`: it reads the newest commit on `main`, downloads the manifest and the changed skills from that exact commit, checks every sha256, and rewrites the skills only if all match. A skill the user edited is offered as a merge or kept, never overwritten silently. The one exception is the first update from the 7-skill version: it still runs that version's updater, which replaces every changed skill, as each of its updates does today, so edits to those 7 skills are lost on that update. Save a copy of any you edited first.

**Not published yet.** `manifest.json` still lists the earlier 7-skill version, and its paths point at `published/`, which holds that version's exact files. Installed bots keep their working skills, and a bot behind that version still updates to it. Publish this version only after an Orchestrator release has `ao login` and `--host` on `ao call`: in its own PR, run `python3 make-manifest.py <version>` and delete `published/`.

## Tested

Run on 2026-12-06 against an isolated lab daemon built from this branch with the `ao login`, `--host` and webhook changes merged in. Each skill's shell blocks ran as written, with `--host` dropped by a test shim (the `--host` transport is covered by the CLI's Go tests):

| Flow | Result |
|---|---|
| Status, waiting check, one session, PR news, digest data | Passed on real lab sessions |
| Orchestrator find, `ao task start --wait`, `ao send --wait` | Passed. A send whose wait fails after delivery is now never sent twice |
| Interrupt, kill, restore, resume | Passed; errors (`SESSION_NO_ACTIVE_TURN`, `SESSION_TERMINATED`) match the skills |
| Watch: first run, no change, change | Passed |
| Checkup, cleanup preview, usage, limits, report export | Passed |
| Automation create, list, delete | Passed |
| Event webhook: set, test, get; `agent_stopped` and `agent_failed` events | Passed; events reached a local receiver with the key as a bearer token |
| `notification.mark-read` | Route reached (`NOTIFICATION_NOT_FOUND` for an unknown id) |
| Install on Linux arm64 and x86_64 (containers) | Passed: download, extract, `TOO_OLD` on v0.15.9 |
| `ao-update` from the 7-skill version, with this version's manifest: new, changed, an edited skill, done, tampered file | Passed; the edited skill is asked about, tampering gives `HASH_MISMATCH` |
| `ao-update` from `main` with the held manifest: nothing installed, on 2026.12.05.1, on 2026.12.01.1 | Installs all 7 published skills; nothing to update; updates `ao-setup` only |

Not tested here: answering a real approval or question (no signed-in agent in the lab; same routes and JSON as before), the real sign-in, a second physical machine, Orchestrator Cloud, and Grok Bot's own side (cards, routines, UpdateSkill).
