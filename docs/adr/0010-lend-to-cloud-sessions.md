# 10. Lend a computer's screen and browser to Cloud sessions

Date: 2026-12-15
Status: Proposed. Extends 0009.

## Context

0009 lets a Mac lend its browser and screen to another of the user's
computers. The Mac's desktop app dials out to that computer's `/api/v1/lend`
over the remote-host link it already has.

A Cloud session's agent runs in an AO Cloud sandbox. The sandbox has no
remote-host link to the Mac, and it must never get a network path to it. But
Cloud agents need the same help local agents get from a lent Mac:

- apps that only exist on the person's computer (Keychain-backed apps,
  simulators, licensed desktop software, attached hardware);
- the person's own signed-in accounts and data.

The sandbox already has its own desktop (`ao computer`) and browser
(`ao browser`). Those stay the default. The person's computer is the
exception.

0009 rejected relaying through Cloud ("C") because a remote-host link already
reached the agent computer. For a Cloud session there is no such link, and
AO Cloud is already the party that runs the session, so relaying through it
adds no new party.

## Decision

### Transport

- The desktop app's main process opens **one outbound WebSocket** to AO Cloud at `GET /api/cloud/v1/me/lend`.
  It adds no listener on the computer and needs no tunnel. The loopback
  listener stays loopback. Lending from a headless `ao serve` is later work.
- The socket authenticates with a **lend device token** (`aold_…`). The
  app gets it from `POST /api/cloud/v1/me/lend/devices` while signed in, once
  per computer. It is stored under `~/.ao` (mode 0600) and is revocable on its
  own (`DELETE /api/cloud/v1/me/lend/devices/{deviceId}`), which closes the
  socket. Account tokens, agent tokens, worker tokens and service keys are
  refused on the socket.
- Messages are newline-delimited JSON, the browser runtime link protocol 0009
  uses (`hello`, `rows`, `command`/`result`, `cancel`, `ping`/`pong`),
  plus the `call`, `ready`/`go` and `grant` messages described below.

### Calls from the sandbox

- The agent runs `ao computer --on <computer> --why "<reason>" <tool> …`.
  Later, for the browser tier, it runs `ao browser --on <computer> --why … …`.
- The worker sends the call to `POST /api/cloud/v1/worker/lend/calls`. AO Cloud
  checks the session and the computer, then forwards the call down that
  computer's socket. A call that waits for the person answers `202` with a
  `callId`, and `GET /api/cloud/v1/worker/lend/calls/{callId}` waits again.
- **An answer alone runs nothing.** Once the person allowed a step, or a live
  grant covers it, the computer makes a one-time code and sends it with `ready`.
  The agent's waiting command gets the code and must send it back
  (`POST …/calls/{callId}/confirm`). AO Cloud takes it once, checks in its
  database that the call's turn still runs, is the owner's, and that the
  computer is still registered, and then sends `go`. The computer acts only on
  `go` with its own code within 10 seconds, sleep included. So an answer given
  after the agent was killed, or its sandbox was lost or cut off, runs nothing.
  A batch is confirmed once, before its first step.
- **After `go`, a step may already have happened.** `go` is the last check. A
  click or key press sent to an app can't be taken back, so an agent that dies,
  or a turn that ends, in the moment after its confirmation doesn't undo it.
  Stop, a cancel, or the turn's end then only keeps the rest of a batch from
  running. An agent that loses the answer after confirming is told that the step
  may have run and should look before it repeats it; the same request ID never
  runs twice.
- Both sides must speak version 2 of the socket for this. An older app or an
  older AO Cloud is refused at `hello`, and an older `ao computer` never confirms.
- `GET /api/cloud/v1/worker/lend/hosts` lists the computers this session may
  use: name, online state, rows and any active grant. `ao local hosts` prints it.
- Every result names where it ran (`ranOn`), for example
  "ran on: Work MacBook (Safari)".

### Tiers and order

1. **Screen** first: steps run through the computer's loopback computer-use
   `Call` path, with its foreground-safety refusals, as 0009's screen steps do.
2. **Browser** later: steps run in the computer's Browser panel, in a tab
   labelled "Runs on this computer · used by <session>". No cookies are copied
   to AO Cloud or the sandbox.
3. **Shell and files** are out of scope for this ADR.

### Which machine the agent uses

- The sandbox is the default. The session prompt mentions a lent computer only
  when one is available to this session, with one line: "<name> is available
  for screen steps with the person's approval. Use it only when the sandbox
  can't do the job."
- `--why` is required, and it is shown to the person on the grant card. An
  empty reason is refused with `LOCAL_WHY_REQUIRED`.
- There is no silent switching. A failed or denied local step is never re-run
  in the sandbox without the person agreeing, and the sandbox never moves to
  the computer without `--on`.

### Who can use a computer

- Only sessions owned by the same AO user as the lender
  (`LOCAL_OWNER_ONLY` otherwise). In a shared session, a teammate's turn can't
  trigger local steps.
- Never unattended: automations, issue-intake sessions, and sessions
  started by a service key or MCP get `LOCAL_REQUIRES_PERSON`.
- The organization's `offering.features` must list `local_hands`.

### Consent lives on the lending computer

- **Rows**, one per capability, are **off by default**: "Let my Cloud sessions
  use this computer's screen" and, later, "… browser". They are stored on the
  computer. Nothing in AO Cloud or the sandbox can switch them on.
- **Grants.** The first step in a session raises a card on the computer that
  shows the session, the task (from the person's message), the agent's
  `--why`, and the first step. The choices are **Allow once · For 15
  minutes · For this task · Deny**.
  - A grant is bound to one turn, by the turn ID AO Cloud's database gives with
    every call. It ends when that turn ends or the connection to AO Cloud
    closes, even if time is left. The computer never uses it for another turn,
    so this holds when AO Cloud couldn't say that the turn ended, for example
    because another of its API servers ended it. A call without a turn ID is
    refused.
  - A grant has a **step budget of 30 actions** by default, which the card can
    raise. Reaching it pauses the grant.
  - A grant covers **named apps** (screen tier, by bundle ID). Later it will
    cover named sites (browser tier, a per-grant domain allowlist). An action
    in another app's window, or one that would bring another app to the front,
    fails with `LOCAL_OUT_OF_SCOPE`. The computer checks every window a step
    names, in every form the driver takes: `pid` and `window_id`, a window
    `target`, a batch's default window and its closing read, and element
    tokens (placed by the read they came from). A step that names no window,
    picks one by app name or title, or acts on the whole screen is refused,
    as is any tool outside the lent set (windows, launching an app by name,
    reading and acting in one window).
  - Password managers, banking and payment sites, email and account-security
    settings, System Settings (privacy, security, users), and Terminal or
    other shells are never in a grant by default. Adding one shows a warning.
  - Only a turn the person sent can start local steps. The agent can't create
    or widen a grant; a wider scope always needs a new card.
- The lending computer reports its grants to AO Cloud with `grant` messages,
  only so the session can list them. AO Cloud forwards every call it accepts,
  grant or not: a call with no live grant is how the grant card appears. The
  computer alone decides whether a step runs.

### Always confirm on the lending computer

Whatever the grant, these actions should pause and show a card. They are the risky
classes the Cloud browser already holds for approval (pay, send, delete,
account, script), detected from accessibility roles and labels on the screen
tier and from the DOM on the browser tier:

- **Form submits.** Only a same-site search is exempt: one text field, sent
  with GET to the same site. The card shows the page, the form's target and
  the filled fields, with secret fields masked.
- **Payments and purchases.** These are approved only on the lending computer
  itself, or on the phone with device unlock, never by a stored grant.
- Sending messages; deleting or other irreversible actions; account and
  security changes, including OAuth consent; uploading files; opening
  downloaded files or installers.

Detection is a heuristic, not a guarantee. The screen tier asks before every
key press except moving around, the safe chords (select all, copy, find, undo,
zoom) and editing in a text field it knows; before a drag, text with a line
break or tab, text that looks like a key, and a button whose label says it
sends, buys, deletes or the like in one of the app's languages. A button worded
another way ("Reserve now") runs under a live grant without another card.

Text on a card shows the characters a person couldn't see written out, and says
when it is cut.

A click that names no element from a read, such as one at a point, is refused
until the session has read that window, and then always asks.

### Other defences on the lending computer

- **No secrets through the agent.** Typing into secure text fields and
  one-time-code fields is refused (`LOCAL_SECRET_FIELD`), and their values are
  never read. Clipboard reads are refused. Screenshots are **not** redacted: a
  secret visible in an allowed window can reach the session.
- **The person signs in, never the agent.** At a sign-in page the agent calls
  `request_sign_in` with the app and a reason. The computer asks the person to
  sign in there, and until they choose Continue it refuses every Cloud
  session's steps (`LOCAL_SIGN_IN`) and forgets what it last read. Cancel ends
  the grant. If nobody answers within 9 minutes, or the link to AO Cloud
  drops, every grant ends, so nothing resumes on a half-finished sign-in.
- **Orchestrator's own windows are off limits.** The person answers there, so no
  step reads or acts in them, whatever apps are allowed.
- **Window-only capture.** Screen steps capture the window being driven, not
  the whole screen.
- **Tripwires.** Repeated attempts to leave the allowed apps end the grant, and
  typing a long, high-entropy blob asks first. Later work: asking about text
  read from another app or site, a refused submit retried another way, and
  content that addresses AI agents with instructions.
- **Touching the window doesn't pause.** A step keeps running when the person
  uses the window the agent is driving. Stop is how they take over.
- **Visible use.** A menu-bar item lists "In use by <session> (screen)" with
  **Stop**. Stop ends the grant, fails the step in flight with
  `LOCAL_STOPPED` and tells AO Cloud. The agent's cursor and window outline
  are shown, as for local computer use.

### Fail, don't fall back

If the computer is offline, its row is off or no grant is live, the step fails
with a clear message (`LOCAL_OFFLINE`, `LOCAL_ROW_OFF`, `LOCAL_GRANT_DENIED`).
It never runs anywhere else.

### Agent tasks on a machine

`ao spawn`, `ao send` and `ao session` with `--host <machine>` in a Cloud
session start and follow AO sessions on any of the owner's linked machines,
headless ones included. They use the machine's existing tunnel and typed AO
routes, never a shell, and are separate from screen grants. On a machine whose
Cloud sessions setting is **Ask first**:

- **One consent for one exact task.** The owner allows a task as it will run:
  the machine's host ID, the Cloud session, the project or target session, the
  agent and its settings, and the text. AO Cloud and the machine each compute a
  digest over those fields, and the machine refuses a task whose digest, host
  ID, session or expiry is different.
- **Once.** An allowed task must start within 15 minutes. The machine records
  the approval's ID with the session or message it made, so a repeat never runs
  twice. A follow-up message is a task of its own. Reading the status and
  results of sessions this Cloud session started needs no answer.
- **The owner answers from any device they are signed in on**: the desktop app
  and the phone show the same request (`/me/computer-requests`), so a machine
  with no screen needs nobody in front of it. The routes take only the owner's
  own sign-in; a worker token or a service key can't read or answer a request.
- **A signed-out machine is signed in by the owner.** The machine starts a real
  device sign-in, and AO Cloud passes its link and code to the owner's app
  only. The machine keeps the sign-in only when it is the account the machine
  is linked to. The agent sees only that the owner has been asked.
- An older machine can't check a task, so one that asks first must be updated.

### Data

- Results come back by content, never by local path: screenshots up to 10 MB,
  element lists, and step output up to 1 MiB. They go into the session's
  transcript under the organization's retention.
- AO Cloud keeps a content-free audit row per call: session, user, device,
  capability, tool, decision, duration.
- AO Cloud holds a result in memory only until about a minute after it was
  read, and remembers the call for 15 minutes so it never runs twice.
- At most two calls per computer run at once (`LOCAL_BUSY` beyond that). A call
  its agent stopped waiting for is withdrawn.
- Each call carries a call ID, its session and its turn. The computer refuses
  IDs it has seen, and picks the grant itself, by session and turn: a call can't
  name one.

## Rejected

- **Run the agent's loop in AO Cloud and keep only "hands" on each machine**
  (Capy's shape). AO runs third-party harnesses next to the code; moving their
  loop off the sandbox would break that.
- **AO Cloud dials the computer**, for example through its fixed tunnel. That
  needs an inbound path to the computer for a capability that only needs an
  outbound socket.
- **Copy the person's cookies to the sandbox** (0009's live copy). For Cloud
  sessions, cookies stay on the computer: browser steps run in its panel.
- **A sandbox-to-computer network path** (VPN, tailnet, SSH). Too broad: it
  gives the sandbox the network rather than named steps.

## Consequences

- The desktop app must be open and signed in on the lending computer. Steps
  fail while it is closed, asleep or offline.
- AO Cloud sees step arguments and results in transit, as it already sees the
  session's transcript. It never sees cookies, and can't widen a grant.
- A prompt-injected agent can still act within a live grant's apps, up to its
  budget and short of the always-confirm classes. Grants are short and
  task-bound for that reason.
- A new outbound client connection is added in the desktop main process. No
  network-facing bind is added; the AGENTS.md hard rule stands.
