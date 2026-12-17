# Bots retirement

Bots were an experimental feature behind the **Bots Experience** setting. They
appeared only in nightly builds. Orchestrator V2 replaces them: it shows each
project as a bot, with a name, a colour and an objective stored on the project.

## What the upgrade removes

The upgrade drops every route under `/api/v1/bots`, including the folder and
repo helpers under `/api/v1/bots/folders` and `/api/v1/bots/repos`. Calls to
them now return 404.

`GET /api/v1/sessions` now refuses the `botId` filter with
`400 INVALID_QUERY`. It does not ignore it and return every session. The
`parentSessionId` filter stays: it lists the sessions a session started.

The upgrade deletes each bot's name, colour, objective and repo list. It does
not turn a bot into a project. Rolling the database back recreates the empty
bot tables, but not their rows.

## Before you upgrade

If you use bots, write down each bot's name, colour, objective, repos, and each
repo's setup settings (such as `postCreate`, `preRemove`, `symlinks`, and
default branch — including for the repo that will become the project's root
repo). Use `GET /api/v1/bots` and `GET /api/v1/bots/{botId}` on the old build.

## After you upgrade

To recreate a bot as a project:

1. Create a project, or open an existing one, and turn on Orchestrator V2 in
   Settings.
2. Add any of the bot's repos that the project does not already include with
   `ao project repo add` or `POST /api/v1/projects/{id}/repos` (skip the
   project's own root repo, which is already represented).
3. Restore any saved repo setup commands and default branches: apply the root
   repo's setup in Project Settings (or `PUT /api/v1/projects/{id}/config`),
   and apply each added repo's setup with `PATCH /api/v1/projects/{id}/repos/{name}`.
4. Set the bot's name, colour and objective with
   `PATCH /api/v1/projects/{id}/identity`.

## What happens to existing bot sessions

Bot sessions are kept as ordinary standalone workers, so no conversation is
lost. Sessions whose folders still exist under `<data>/bots/<bot>/<session>`
restore from there; clean-terminated workers whose folders were already removed
cannot rebuild their checkouts and fail restore explicitly.

When you delete a retained bot session with workspace cleanup:

- If its folder still holds repo checkouts or other user files, cleanup refuses
  and the session is not deleted until you remove or empty the folder yourself.
- If its folder holds only Orchestrator-managed files (or is empty), cleanup
  removes the folder and deletes the session, so do not rely on the folder
  always being kept.
