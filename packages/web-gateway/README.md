# Orchestrator on the web

The desktop app's own interface, served to a browser. It controls Orchestrator
Cloud sessions, sessions shared with you, and every machine on your account.

A browser cannot do what the desktop's main process does: hold credentials,
add them to requests, or dial other machines. This Cloudflare Worker does that
part. The pages it serves are the desktop renderer, built by
`frontend/vite.web.config.ts` and started by `frontend/src/web/main.ts`.

## How it fits together

| Address | What answers |
| --- | --- |
| `/`, `/s/<code>`, `/app/share#…`, `/open/session/…`, `/open/project/…` | The app. Links the desktop app opens also open here |
| `/auth/*` | WorkOS sign-in (PKCE), the current account, sign-out |
| `/api/cloud/v1/*` | AO Cloud, with the account's token added: HTTP, event streams and WebSockets |
| `/machines*` | The account's machines: list, rename, connect |
| `/host/<hostId>/*` | One machine's daemon API and terminal socket, with that machine's credential added |
| `/preview/<capability>/*` | One session's artifact files, for sandboxed frames |

Each browser session is one Durable Object. It holds the refresh token, the
access token and the machines' credentials.

## Security rules

- The page never receives a token. It has an HttpOnly, host-only cookie that
  names its session, and nothing else.
- Every request that changes something must come from this origin.
- A machine proves its identity before it is sent a credential, and only over
  public `https`. An address on a private network is refused with a reason.
- Whatever a machine or an artifact serves is sandboxed to an opaque origin, so
  it cannot read the cookie or call the app's API.
- The token in an `/app/share#…` link stays in the browser tab until it is
  redeemed. A short `/s/<code>` link carries its code in the path, so the edge
  sees it, and the app then takes it out of the address bar.
- Request logs stay off (`invocation_logs` in `wrangler.jsonc`), because share
  and preview addresses open what they name.
- Signing out ends the session at the edge and in every open tab.
- TLS ends at Cloudflare's edge: the Worker can see the traffic it relays, as a
  Cloudflare tunnel already can.

## What still needs the desktop app

The built-in browser, dictation, computer use, simulators, opening a local
editor, and running agents on the computer in front of you. The web app hides
these or says so. Browsers also keep some shortcuts for themselves (⌘T, ⌘N and
⌘W), so use the buttons for those.

## What it shows

Only what is on the signed-in account: Cloud projects, sessions shared with the
person, and the machines on the account. There is no "this computer" and no way
to add a machine by address. A machine joins the account from itself (`ao login`
and `ao remote on`, or the desktop app's Settings) and then appears here. One on
`--lan-only` cannot be opened from the web.

The interface is always the newest one: Orchestrator V2 and the notifications
revamp. That is only a view. Opening a project or a machine here never changes
the mode it runs in, and never sends the browser's defaults to the account; the
desktop app does both. Opening an orchestrator does start it, or move it from a
terminal to Chat, as Orchestrator V2 does on the desktop. Appearance and
shortcuts are kept in the browser, because the account has nowhere to store them
yet.

## Develop

```bash
npm ci
```

```bash
npm run typecheck && npm test
```

`npm run dev` builds the app and serves it against staging. For a faster loop,
leave it running and start `npm run dev:hosted` in `frontend/`, which serves the
app from source and sends the gateway's routes to `http://localhost:4700`
(`AO_WEB_GATEWAY` changes that).

`AO_CLOUD_ENV=custom` points the gateway at another control plane, with
`AO_CLOUD_CONTROL_PLANE_URL`, `AO_WORKOS_CLIENT_ID` and, for a stand-in,
`AO_WORKOS_API_URL`. `AO_WEB_ALLOW_INSECURE_HOSTS=1` also lets it dial machines
on loopback; it is ignored on staging and production.

## Deploy

An owner does this once per environment:

1. In WorkOS, add `<origin>/auth/callback` as a redirect URI and `<origin>/` as
   a sign-out redirect for that environment's client.
2. Check the origin in `wrangler.jsonc`. Production is `app.orchestrator.inc`,
   which needs the `orchestrator.inc` zone on the same Cloudflare account.

Then deploy:

```bash
npm run deploy:staging
```

```bash
npm run deploy:production
```

Serve it from an origin of its own. Another app on the same origin could use the
signed-in session.
