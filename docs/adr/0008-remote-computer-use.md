# 8. Computer use on another of the user's computers

Date: 2026-11-21
Status: Superseded by 0009

## Context

Computer use runs Cua Driver on the machine where the agent runs. Users want
to keep an agent on one computer (a Linux box, a VM, the machine with the
checkout) and have it operate the desktop of another computer they own (the
Mac with the signed-in apps).

The user's computers can already reach each other: a machine shared with
"Allow access from your devices" or `ao remote-host enable` runs the
authenticated remote-host listener, over the LAN or a Cloudflare tunnel, and
the desktop app keeps a credential for every saved host.

`/api/v1/computer-use` and `/api/v1/settings/computer-use` are on that
listener's blocked list (`lanControlBlockedPrefixes`): a paired phone must not
drive the desktop or turn on agent computer use. AGENTS.md says the listener
never serves loopback-gated control routes.

## Decision

Add one new route prefix, **`/api/v1/remote-computer-use`**, that the remote-host
listener serves behind `authMiddleware` like any app route, and keep everything
else about computer use loopback-only.

On the computer that is used:

- A new setting, "Let agents on your other computers use this computer"
  (`PUT /api/v1/computer-use/remote/allow`, loopback-only), is off by default
  and needs Cua Driver installed to turn on.
- `GET /api/v1/remote-computer-use/status` reports whether it is offered now.
- `GET …/agent-tools` and `POST …/call` accept only a paired device's token.
  The pairing password, the account token and loopback callers are refused
  with `COMPUTER_USE_REMOTE_DEVICE_REQUIRED`. They also refuse with
  `COMPUTER_USE_REMOTE_OFF` until the setting is on, and calls also need "Let
  agents use this computer" on. The calling device's ID, not the request body,
  keys its activity and screenshot folder, and its registered name is shown.
  At most two calls from other computers run at once; more are refused with
  `COMPUTER_USE_REMOTE_BUSY`. They run through the same `Call` path as local calls: the same tool
  allowlist, argument checks, foreground refusal and screenshot folder rules.
- Screenshots come back base64-encoded in the response, since the caller cannot
  read this computer's files. Each is capped at 10 MB.
- Calls from other computers keep their own Cua Driver session
  (`remote-<caller>-<session>`) and screenshot folder, under
  `computer-use/_remote/`, a name no session ID can take, so they never mix
  with local sessions. Those folders are removed 7 days after their newest
  file. Screenshots go back by file name, never by this computer's paths.

On the computer the agent runs on:

- A new setting, "Run computer use on", names one saved remote host
  (`PUT`/`DELETE /api/v1/computer-use/remote/target`, loopback-only).
- The desktop app's main process sends that host's address and the credential
  it already holds for it straight to the local daemon after verifying the
  host's identity. The renderer only names the host and never sees the
  credential, as with every other remote-host credential.
- The daemon stores the target in `<dataDir>/computer-use-remote.json`
  (mode 0600). No API response returns the credential.
- `ao mcp`'s calls to `/api/v1/computer-use/call` and `…/agent-tools` are
  forwarded to the target with `Authorization` and `X-AO-Expected-Host-ID`.
  Every connection to the target first reads the unauthenticated
  `GET /api/v1/identity` over that same connection (ADR 0003) and is used only
  when it answers with the target's host ID, so the credential and the call
  never reach another machine that took over the address. Redirects are not
  followed, and no proxy sits between the check and the call. Screenshots are saved under the local session's
  folder and the result's paths rewritten to them, so the agent's tools work
  unchanged.
- New chat sessions get the computer-use tools while a target is set, even with
  "Let agents use this computer" off or no Cua Driver here, and their standing
  prompt names the other computer. Each session's tool server is bound to the
  target it started with (`AO_COMPUTER_USE_TARGET`); after the user picks
  another, its calls are refused with `COMPUTER_USE_TARGET_CHANGED` rather than
  acting on a computer its instructions do not name. Each session's binding is
  saved with the settings, so a chat restored after a restart starts again on
  the computer its history names, and is refused the same way.
- Calls from other computers cannot name a Cua Driver session; they always run
  in their own. One answer, screenshots included, stays within 64 MB: a
  screenshot that does not fit is left out and the result says so.

## Consequences

Only paired devices can drive a machine's desktop once the user turns the new
setting on. The pairing password and the account token, which travel in plain
HTTP on a local network and grant the whole remote-host API, cannot: a machine
that took over the target's address could otherwise collect one and use the
desktop with it. A paired phone has a device token too, so it could call these
routes; the desktop app never offers it, and `ao remote-host devices revoke`
removes any device as before. A computer that reaches the other only with the
pairing password or through the account must pair with a pairing code first;
the refusal says so.

Tunnel traffic, screenshots included, is readable by Cloudflare, as all tunnel
traffic already is.

The settings that decide whether a machine can be used, and where its own
computer use runs, stay loopback-only and renderer-origin-only. A paired device
cannot turn either on. Browser origins other than the renderer cannot call the
new prefix (`rendererOnlyArea`).

The daemon now holds a copy of one remote-host credential. If the host rotates
it, calls fail with `COMPUTER_USE_REMOTE_UNAUTHORIZED`, which tells the user
to choose the computer again.

AGENTS.md's LAN-listener rule is unchanged in spirit: the new prefix is an
authenticated app route that refuses all work by default, not a control route.
