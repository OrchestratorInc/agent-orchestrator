# 9. Lend a Mac's browser and screen to other computers

Date: 2026-12-07
Status: Accepted. Supersedes 0008.

## Context

An agent often runs on a VM or another computer while the user's sign-ins and
apps live on their Mac.

- A remote session's agent gets a signed-out headless browser on its own
  computer (#6652).
- Each computer gets its own cookie jar in the Mac's Browser panel, and
  localhost in that jar reaches the other computer's dev server (#8789).
- #8810 let an agent computer run computer use on another computer, but the
  choice is a setting on the agent computer ("Run computer use on"), which a
  headless VM has no window to set. The used computer opens an inbound route
  for it, which takes only paired-device credentials.

## Decision

The Mac connects out to the computer that uses it (approach A).

- **Rows on the lending Mac.** Settings › Browser › Other computers and
  Settings › Computer use agents › Other computers list one switch per saved
  host. Every row is off by default and stored in the desktop's saved-host
  store. Nothing is set on the agent computer. The row is the only approval:
  while it is on, remote agents get no first-use or risky-step card.
- **`/api/v1/lend` on the agent computer.** For each host with a row on, the
  Mac's desktop main process opens a WebSocket to that host's
  `/api/v1/lend` over the remote-host link it already has. The route sits on
  the remote-host listener behind the normal auth middleware and host guard,
  and refuses agent tokens. The connection carries newline-delimited JSON:
  a hello with the Mac's host ID, name and rows, row updates, and commands.
- **Browser steps** from that computer's agents run in the Mac's Browser
  panel, in the remote session's tab, labelled "Runs on this Mac · used by
  <machine>". They use the panel's allowed command list; Mac file paths in
  arguments are refused or captured in a private temp directory and sent back
  by content.
- **Computer-use steps** from that computer's agents call the Mac's
  loopback-only computer-use routes through the same connection.
- **Live copy.** When a browser row turns on, the Mac copies each browser
  profile's cookies into that computer's jar, then mirrors every later Mac
  cookie change one way. Loopback domains are skipped. The jar keeps its
  cookies when the row turns off or the link drops. Cookies an agent gets by
  signing in stay in its jar.
- **Fail when the Mac is unreachable.** The agent computer remembers which
  Mac serves it (`<dataDir>/lend.json`) until that Mac turns the row off or
  another Mac takes over. While it is not connected, steps fail with
  "<Mac> is not connected. Open Orchestrator on <Mac>, or turn off its row."
  instead of falling back to the agent's own browser or screen. A row turned
  off mid-step fails that step with "<Mac> stopped sharing its browser with
  this computer." (or screen).
- **One Mac per computer.** A second Mac turning its row on takes the
  computer over. The first Mac's connection closes with code 4001 and reason
  `moved:<Mac>`, and its row turns off and shows "Moved to <Mac> · <time>".
  With both rows off, the agent computer keeps the last Mac's ID and name
  in `lend.json`. A displaced Mac that missed the move while offline needs
  an explicit switch-on to take over again.
- **#8810 carry-over.** A used Mac with #8810's "Let agents on your other
  computers use this computer" on gets a hidden carry-over flag. The first
  request from each paired device adds a row for it, turned on. The gate on
  `/api/v1/remote-computer-use/*` becomes "this device's row is on", and
  `PUT /api/v1/computer-use/remote/devices/{deviceId}` switches it. A device
  that matches a saved host shares that host's row. The "Run computer use on"
  picker and the single allow switch are removed; an agent computer with a
  stored target shows "Computer use runs on <Mac>. Change it on <Mac>." When a
  lent screen arrives, it wins and the stored target is cleared.

## Rejected

- **B · The agent computer calls the Mac** (#8810's shape): needs a setting
  on the agent computer, which a headless VM can't set, grows the Mac's
  inbound door, and refuses linked-account credentials.
- **C · Relay through Cloud**: adds a hop that sees the traffic and a new
  relay route, and the browser still needs the Mac app open, so it gains
  nothing over A.

## Consequences

- The Mac app must be open and linked to the computer. Steps fail, not fall
  back, while it is closed, asleep or offline.
- No uploads: the panel's allowed command list has no upload command.
- Only cookies are copied. A site that keeps its sign-in only in localStorage
  or IndexedDB starts signed out.
- Page text and screenshots go back to the agent, as they do for a local
  agent. Cookie values never leave the Mac.
- No CLI or MCP switches the rows; an agent can never turn one on for itself.
