# 10. A paired device reads a session's computer-use steps

Date: 2026-12-19
Status: Proposed. Needs a maintainer's decision before merge. Amends 0008
and 0009.

## Context

The desktop's session inspector shows each computer-use call a session made:
the tool, what it acted on, whether it failed, and the screenshot it took.
The mobile app shows the same session's transcript, changes and artifacts,
but `/api/v1/computer-use` is on the LAN listener's blocked list
(`lanControlBlockedPrefixes`), so a paired phone cannot see what the agent did
on the desktop. ADR 0008 kept "everything else about computer use
loopback-only", and AGENTS.md said computer use reaches the LAN listener only
through `/api/v1/remote-computer-use`.

Screenshots can show the whole desktop (`get_desktop_state`), not only the
window the agent used.

## Decision

The LAN listener serves exactly two `GET` routes under `/api/v1/computer-use`,
behind `authMiddleware` like any app route:

- `GET /api/v1/computer-use/sessions/{sessionId}/timeline`
- `GET /api/v1/computer-use/sessions/{sessionId}/screenshots/{name}`

`computerUseRead` in `lan_listener.go` matches only that path shape (a session
ID of the daemon's own scope pattern, a screenshot name with an image
extension) ahead of the prefix block. Every other method and every other path
under `/api/v1/computer-use`, `/api/v1/settings/computer-use` included, stays
blocked with a 404, as before.

- **One session's steps only.** The shared folder, which holds calls made
  outside any session, is never served to a LAN caller: the service compares
  the resolved folder with the shared one (`WithSessionOnly`), so another
  spelling of its name is refused too. `_remote`, which holds other
  computers' calls, cannot be named by the session pattern.
- **Live sessions only.** A session's saved steps can outlive the session.
  A LAN read first loads the session it names and is refused with
  `SESSION_NOT_FOUND` once the session is deleted, so a paired device cannot
  read a deleted session's screenshots by its old ID.
- **Not cached.** A LAN screenshot answer carries `Cache-Control: no-store`,
  so the phone asks again each time and a refusal also stops a screenshot it
  already fetched. The desktop keeps its long-lived private cache.
- **Reads only.** Nothing here starts, stops or allows computer use, or
  changes a setting.
- **No new credential.** The routes accept what the rest of the app API
  accepts on that listener: a paired device's token, the pairing password, or
  the account token. Unlike `/api/v1/remote-computer-use/*`, they do not
  require a device token, because they cannot drive the desktop.
- **Not in the access catalog.** The routes are not listed in the
  project-limited grant catalog, so a project-limited grant is still refused.

## Consequences

- Anyone who can read a session's transcript over the LAN listener can also
  see that session's screenshots, which can show the whole desktop. That
  includes the pairing password over the plaintext LAN listener, the Cloudflare
  tunnel (whose traffic Cloudflare can read, as all tunnel traffic already
  is), and every paired device, other computers included.
  `ao remote-host devices revoke` removes a device as before.
- A paired phone already reads transcripts, which can quote what the agent
  saw. Screenshots add the pixels of the same steps.
- The mobile app reads the timeline when a chat opens and when a turn starts
  or ends, and polls only in sessions that already have steps. Rows show an
  icon; only the latest preview and the zoom view download a screenshot.
- Older desktops answer 404, and the app asks for an update.

## Rejected

- **Require a paired device's token**, as `/api/v1/remote-computer-use` does.
  The phone pairs with a device token already, but the pairing password and
  the account token reach every other read of the same session, so this would
  protect the screenshots and not the transcript that describes them.
- **Serve thumbnails.** A resize route on the daemon is more surface than
  showing an icon per row.
