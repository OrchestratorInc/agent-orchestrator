# Standalone bots and Orchestrator V2

Bots continue in Orchestrator V2, which shows each project as a bot, with a
name, a colour and an objective stored on the project. v0.16.3 removed only the
older standalone bots, an experimental feature behind the **Bots Experience**
setting, which v0.16.2 showed in Developer mode. They are not turned into
Orchestrator V2 bots.

## What the upgrade removes

The upgrade drops every route under `/api/v1/bots`, including the folder and
repo helpers under `/api/v1/bots/folders` and `/api/v1/bots/repos`. Calls to
them now return 404.

`GET /api/v1/sessions` now refuses the `botId` filter with
`400 INVALID_QUERY`. It does not ignore it and return every session. The
`parentSessionId` filter stays: it lists the sessions a session started.

The upgrade deletes each bot's name, colour, objective, settings and repo list. It does
not turn a bot into a project. Rolling the database back recreates the empty
bot tables, but not their rows.

## Before you upgrade

If you use standalone bots, write down each bot's name, colour, objective, settings (such
as `autoReview`, reviewer settings, and worker agent overrides), repos, and each
repo's setup (`env`, `symlinks`, `postCreate`, `preRemove`) and default branch.
Use `GET /api/v1/bots` and `GET /api/v1/bots/{botId}` on the old build.

## After you upgrade

To recreate a bot as a project:

1. Create a project, or open an existing one, and turn on Orchestrator V2 in
   Settings if it is off.
2. Add any of the bot's repos that the project does not already include with
   `ao project repo add` or `POST /api/v1/projects/{id}/repos` (skip the
   project's own root repo, which is already represented).
3. Restore each repo's saved setup (`env`, `symlinks`, `postCreate`,
   `preRemove`):
   - If the project has multiple repos (including when adding a repo converts
     the original project root into a child repo — check
     `GET /api/v1/projects/{id}/repos`), restore setup on every repo — including
     that converted child repo — with `PATCH /api/v1/projects/{id}/repos/{name}`
     rather than on the project config (project-level setup runs in the
     workspace root, not inside the repo checkout). Note that
     `PATCH /api/v1/projects/{id}/repos/{name}` accepts `setup` only (and
     `POST /api/v1/projects/{id}/repos` accepts `path`, `name`, and `setup`);
     custom per-repo default branches cannot be restored on added or converted
     child repos.
   - If the project stays single-repo, restore the root repo's setup and default
     branch in Project Settings (or in the merged config in step 4).
4. Restore the bot's matching project config settings (`worker`,
   `orchestrator`, `reviewers`, `autoReview`, `autoInjectCI`,
   `autoInjectReview`, `autoInjectConflicts`, `terminateOnPrMerge`, and `workersRequestReview`, which
   otherwise start at project defaults on a new project) in Project Settings or
   with `PUT /api/v1/projects/{id}/config`. Because
   `PUT /api/v1/projects/{id}/config` replaces the entire project configuration
   and rejects unknown keys with `400 INVALID_JSON`, read the current project
   from `GET /api/v1/projects/{id}`, merge those fields (and, for a single-repo
   project, its root setup — `env`, `symlinks`, `postCreate`, `preRemove` — and
   `defaultBranch`) into its `config`, and send the complete `config` along with
   `baseRevision` set to `configRevision`. If you are reusing an existing
   project, remember that the old bot API omits `autoReview` and
   `workersRequestReview` when `false` and omits other settings when the bot
   used defaults — explicitly set omitted booleans to `false` and clear omitted
   fields so the existing project's prior values do not carry over. The bot-only settings `askBeforeSessions` and
   `objectiveEditable` (as well as `version` and `role`) have no project config
   equivalents and cannot be restored; omit them from the request body.
5. Set the bot's name, colour and objective with
   `PATCH /api/v1/projects/{id}/identity`.

## What happens to existing bot sessions

Bot sessions are archived as standalone workers (`is_terminated = 1`), so they
do not appear in the active sidebar while keeping every conversation in Archive.
Sessions whose folders still exist under `<data>/bots/<bot>/<session>` can
still be restored from Archive; clean-terminated workers whose folders were
already removed cannot rebuild their checkouts and fail restore explicitly.

When you delete a retained bot session with workspace cleanup:

- If its folder still holds repo checkouts or other user files, cleanup refuses
  and the session is not deleted until you remove or empty the folder yourself.
- If its folder holds only Orchestrator-managed files (or is empty), cleanup
  removes the folder and deletes the session, so do not rely on the folder
  always being kept.
