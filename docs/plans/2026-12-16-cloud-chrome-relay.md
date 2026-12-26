# Chrome relay: cloud sessions in the user's own Chrome (draft)

An AO Cloud session can drive its owner's own Chrome, on the owner's machine,
with their real sign-ins. This is the cloud-session version of Chrome mode
(`ao browser target chrome`), which today serves local sessions only.

```
cloud session: ao browser click @e3
  -> AO Cloud   POST /api/cloud/v1/worker/chrome-relay/commands   (worker token)
  -> machine    command frame on its relay WebSocket                (outbound, host-signed)
  -> daemon     browser.Service.ExecuteRelayed: Chrome-mode checks, audit line
  -> Chrome     AO Browser Bridge extension: consent, tab group "Orchestrator · cloud:<id>"
```

## Status

| Part | Where | State |
|---|---|---|
| Contract: worker routes, host WebSocket, frame schemas | `contracts/cloud/openapi.yaml` (marked Draft) | This repository, done |
| Machine: outbound relay connection, reconnect, frames | `backend/internal/chromerelay`, `daemon/chrome_relay.go` | This repository, done, behind `AO_CLOUD_CHROME_RELAY` (off by default) |
| Relayed command execution and gating | `service/browser/relay.go` | This repository, done |
| Cloud session CLI: `ao browser target chrome`, `ao browser relay latency` | `cli/browser_relay.go` | This repository, done, behind `AO_CLOUD_CHROME_RELAY` in the session |
| Relay server, `worker:browser` scope, owner opt-in, `end-session` | Control plane | Not started: private repository |
| Desktop setting, connected cloud sessions list, stop button | `frontend/` | Not started |

## Safety

- Off unless the user turns it on (`AO_CLOUD_CHROME_RELAY=on` today, a desktop
  setting later). The connection is outbound only; nothing listens.
- The machine authenticates with its host digest and host-key signature, the
  same proof as its other AO Cloud calls. AO Cloud must send a machine only
  the commands of sessions owned by the accounts that list it.
- Each cloud session runs as local browser session `cloud:<id>`: Chrome asks
  the user to allow it on its first command, it stays in its own tab group,
  and site policy applies. A user who already chose "allow every session" is
  not asked again: that approval covers cloud sessions too. Like
  local Chrome mode since #11025, actions are not held for per-action approval;
  the consent prompt and the extension's stop button are the user's controls.
- Refused through the relay: `target`, `profile`, `fill-secret`, `login`,
  `devtools-open`, `devtools-close`. Saved credentials never leave the machine.
- One audit log line per relayed command, refused ones too, never its
  arguments. At most 16 commands run at once; more are refused, not queued.
- `end-session` is ordered against the session's own commands: from then on
  the session takes no new commands, its running ones are cancelled, and its
  tab group closes once each of them has settled (`Broker.ExecuteSettled`):
  Chrome answered, or the settle wait (30 s) ran out. The wait is bounded, so
  a command the extension has not answered by then can still recreate the
  group after teardown; the user can close it, and the session stays ended.
  Closing the group is best effort: if Chrome refuses it, the group stays and
  the user closes or ungroups it by hand.
- Unlinking the machine or linking another account ends the open connection
  and its running commands within a few seconds.

## Latency

`TestRelayOverheadOnLoopback` measures what the relay itself adds (framing,
JSON, scheduling) with an instant executor: about 0.2 to 0.6 ms per command at
p50, around 1 ms at p95 under `-race`. The relay's cost is therefore the
network round trip between AO Cloud and the user's machine (typically 20 to
150 ms, more across continents), paid once per command. `ao browser batch`
saves CLI invocations, not relay round trips: each step is still its own
relay request.

Real numbers come from a cloud session once the control plane serves the
relay:

```bash
ao browser relay latency --count 50            # session -> machine -> session, and AO Cloud <-> machine alone
ao browser relay latency --count 50 --chrome   # plus a real `get url` in the user's Chrome
```

## Open questions for the control plane

- Region: place relay servers near users, or route each machine to the
  nearest, since that hop dominates.
- Large results: screenshots travel up the user's uplink as base64 in one
  frame. Compress (JPEG/WebP) before relaying if p95 suffers.
- Chrome's consent prompt for a `cloud:<id>` session shows only that id. The
  `command` frame already carries `sessionName`; show it in a follow-up.
- Related: #10515 lends a Mac's Browser panel to self-hosted hosts over a
  direct link (`/api/v1/lend`). The relay instead serves AO Cloud sessions,
  through the control plane, in the user's Chrome. Whether the two should
  share a frame protocol is worth deciding before the relay leaves draft.
