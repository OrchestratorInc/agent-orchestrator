# Plan: Push changed chat rows down the event stream

Status: proposed (2026-12-01). Design only; nothing here is implemented. It
builds on two changes that are still in flight: the gzipped event stream for
remote clients, and the settled tail.

## Goal

While a reply streams, a remote client should receive the new and changed chat
rows themselves, in order, on the event stream it already holds open. It should
stop re-reading the conversation tail over HTTP after every change.

Today one tool-heavy streamed reply costs a remote desktop about 94 to 106 KB
and 42 to 49 requests. The two in-flight changes cut that by about 49%. Pushing
rows cuts it by about 95%, to about 5 KB per reply. It is the only step that
changes the order of magnitude.

## Decisions at a glance

| Topic | Decision | Main alternative, and why not |
| --- | --- | --- |
| Who gets rows | Only the chats a client has open, plus for 2 minutes the ones it just closed. Each stream names them, by session id, when it opens. | Rows for every chat on the host: clients would pay for chats nobody is looking at, which re-read on open anyway. |
| Changing the set | Reopen the stream with the new set and `after=<last id>`. Replay fills the gap. Recently closed chats stay subscribed for a while, so switching back and forth does not reopen. | A subscription update keyed by a stream id: about 0.45 KB cheaper per change, but it needs a stream registry, its own auth binding, and a mid-stream replay for the added chat. |
| Transport | The existing `/api/v1/events` stream (SSE). The frame contract is transport-neutral, so the mux WebSocket can carry it later. | The mux WebSocket first: it fixes the quick tunnel for mobile, but the desktop's remote path and both in-flight changes are on SSE. |
| Row content | The triggers add a row reference to `change_log`. A publisher reads the referenced rows after commit, once per poll batch, for every stream. | Row JSON in the trigger payload: it bloats the durable log, and a streamed row would be copied on every write. |
| Payload | A partial page: the changed rows, the changed turns and the changed envelope fields, with the page's own DTOs. | A new row format: two decoders to keep in step. |
| Deletions, undo, branch switch, compaction | A `chat_page` frame: the daemon sends the chat's live page in the stream. The client replaces its live range with it and drops older loaded pages. | Tombstones and patch rules for each case: the same rules #8502 deferred, for changes that happen a few times per chat. |
| Ordering and gaps | One ordered channel. A subscribed chat's frames and pages all arrive on the stream in snapshot order, so the client applies them as they come. The stream's durable cursor (`id:` = `change_log` seq) resumes it. A turn-end digest checks the result. | Page reads over HTTP beside the stream: every order between a page and a frame then needs a merge rule. A per-conversation change counter: one more write per streamed delta, for a guarantee the cursor already gives. |
| Size | The stream's `outputLimit` (512 B on a remote desktop). Frames split at 256 KiB. Whole rows in v1; a row over the cap goes as a stub the client reads on its own. | Append-only text deltas: on the fixtures they change a compressed remote reply by under 100 B. |
| Negotiation | Ask with query parameters. A new daemon confirms in-band with a `chat_rows_ready` frame. | A response header: `EventSource` cannot read headers. |
| Slow clients | Keep today's rule: a stream that falls too far behind is closed and resumes from its cursor. Add a byte cap per stream. | Unbounded buffering, or silently dropping frames. |
| Auth | Unchanged: the same route behind the same LAN chain. | — |
| Rollout | Daemon first (dormant), then desktop remote, then mobile after device checks. Local chats later. | Mobile first: its quick-tunnel path cannot stream at all today (ADR 0004). |

## Today

### How a remote client follows a reply

1. The agent's output is written as rows. `service/chat/delta_batch.go`
   coalesces deltas, so one row is written at most once per 50 ms while it
   streams. Each write raises the row's `revision`. A row's `sequence` is fixed
   when it is inserted.
2. Every insert or revision change fires a trigger (latest definitions in
   `migrations/0149_reviewer_chat_conversations.sql`). Each trigger appends a
   `session_updated` row to `change_log` whose payload names only the session
   and the conversation: no row id, no revision.
3. The CDC poller (`backend/internal/cdc/poller.go`) wakes on each committed
   write. It polls at most every 100 ms and fans each event out through the
   broadcaster.
4. `GET /api/v1/events` (`backend/internal/httpd/events.go`) writes every
   event to every client. It replays `change_log` from `after` or
   `Last-Event-ID`, sends a heartbeat every 10 s, and closes the stream when
   1,024 events queue up behind a slow client.
5. The desktop (`frontend/src/renderer/lib/event-transport.ts`) receives the
   notice for an open remote chat and calls `refreshRemoteConversation`
   (`frontend/src/renderer/hooks/useConversation.ts`). That reads a tail:
   `GET /sessions/{id}/conversation?afterSequence=<floor>&limit=30&outputLimit=512`.
   The floor (`remoteConversationFloor`) sits below the first row of the newest
   turn, so every tail re-sends the prompt and every settled row of the running
   reply. At a turn's start and finish the tail cannot merge, so the client
   follows it with a full live-page read.
6. Mobile (`packages/mobile/lib/chat/useConversation.ts`) re-reads the whole
   50-row live page, without an `outputLimit`, at most every 250 ms. Over a
   quick tunnel the stream does not deliver at all, so it polls every 2 s
   instead (`lib/chat/conversationPoll.ts`, ADR 0004).

### What one reply costs

From recorded local benchmark traffic: the chat traffic benchmark's
`stream-reply` scenario, remote LAN, on `main` `5204e1cd0a` (Codex fixture /
Claude fixture). The method is in [Measurement](#measurement).

| | Codex | Claude |
| --- | ---: | ---: |
| Download for the reply | 105,094 B | 93,824 B |
| Requests | 46 tails + 2 full reads + 1 send | 39 tails + 2 full reads + 1 send |
| Change notices | 51 (17,169 B) | 44 (14,859 B) |
| Upload | 13,786 B | 11,840 B |
| JSON the client parses (response bodies) | 334,141 B | 349,293 B |
| Re-read rows the client already held at the same revision | 75.0% | 75.7% |

Every row the client needs is in that traffic about four times over.

## What pushing rows would save

Estimated from the same recordings, with frames in the format of
[section 2](#2-frames). Rows marked "from the recording" count what the
recording counts, and compare with its figure for today's reply. A benchmark
run also counts the event stream's own request, response headers, chunk
framing and first frame, 0.6 to 0.7 KB in all. So the rows "as a run counts"
add those, and compare with the run's figures, as the measured row does.

| Remote LAN reply | Codex | Claude |
| --- | ---: | ---: |
| Today, recording / benchmark run | 105,094 / 105,775 B | 93,824 / 94,456 B |
| Options 1 + 2 (#9450 + #9462), measured 30 Nov | 53,964 B (−48.9%) | 48,317 B (−48.8%) |
| Push, stream not compressed, from the recording | 53,536 B (−49.1%) | 49,236 B (−47.5%) |
| **Push, gzipped stream, from the recording** | **4,943 B (−95.3%)** | **4,549 B (−95.2%)** |
| Push, gzipped stream, as a run counts | 5,519 B (−94.8%) | 5,083 B (−94.6%) |
| Requests during the reply | 1 (the send) | 1 (the send) |
| Upload, as a run counts | 755 B (−94.6%) | 755 B (−93.8%) |
| `chat_rows` frames, rows | 46 frames, 47 rows | 39 frames, 40 rows |
| Frame size, raw | median 1,153 B, max 3,214 B | median 1,111 B, max 3,271 B |
| JSON the client parses | 51,645 B (−85%) | 47,576 B (−86%) |

- **Where the frame bytes go (Codex, raw):** rows 40,989 B, turns 652 B,
  envelope fields 442 B, `settledTurn` 188 B, and each frame's header fields
  and SSE framing 10,772 B. Gzip takes the frames from 53,043 B to 4,499 B,
  because each frame repeats most of the one before it.
- **Upload falls too.** The settled tail adds two query parameters to every
  tail, which fails the benchmark's upload check. Pushed rows remove those
  requests altogether.
- **The fixtures' optimism does not apply here.** The settled tail saves less
  on real Claude turns, because the ACP adapter keeps text streaming until the
  turn ends. Pushed rows do not depend on when rows settle.
- **Local chats.** The same frames would cut the JSON a local renderer parses
  by 86% (469,311 → 65,360 B for Codex). Loopback bytes are cheap, so this is a
  later phase.

### Real data

The fixtures' rows are small; the largest frame is 3.2 KB. To check how big
real rows get and how often they are rewritten, these aggregates were read
from a copy of one heavily used install's database. Only lengths, kinds and
revision counts were read from it, and the copy was then deleted. Sizes are as a remote
desktop would receive them: outputs cut to 512 B, plus about 300 B of fields.

| Row kind | Rows | Size p50 / p90 / p99 / max | Rewrites p50 / p99 / max |
| --- | ---: | --- | --- |
| Command | 19,465 | 1.9 / 4.2 / 13.1 / 73.7 KB | 3 / 16 / 362 |
| Reasoning | 11,911 | 0.3 / 0.5 / 0.6 / 0.8 KB | 1 / 7 / 32 |
| Assistant message | 8,237 | 0.5 / 0.7 / 3.0 / 8.1 KB | 5 / 98 / 869 |
| User message | 1,641 | 1.0 / 3.3 / 15.8 / 2,050 KB | 0 / 0 / 1 |
| File change | 899 | 4.6 / 20.0 / 32.5 / 60.1 KB | 4 / 7 / 7 |
| System | 731 | 1.2 / 2.0 / 5.7 / 136.6 KB | 0 / 3 / 6 |
| MCP tool | 577 | 1.4 / 8.0 / 34.4 / 70.7 KB | 4 / 7 / 9 |

- **Whole rows suit the desktop.** Only 34 of 43,995 rows (0.08%) are larger
  than gzip's 32 KiB window. They account for 0.05% of row writes, and only one
  of them was rewritten ten or more times.
- **The most rewritten rows are small.** An assistant message is rewritten up
  to 869 times, but its p99 is 3.0 KB. Each re-send fits in the window, so it
  costs about the size of its new text once compressed.
- **Without an output cut it changes.** That is how mobile reads today: 0.66%
  of rows exceed 32 KiB, and they make up about a fifth of the whole-row
  volume. Mobile should send an `outputLimit` before it subscribes.
- **`change_log`.** 73% of its rows are chat notices, with a 166 B payload on
  average. The 100,000-row cap covered 6.5 days on this install, so a laptop
  asleep for a week resumes with `chat_page(reset)`.

## Design

```mermaid
flowchart LR
    Writer[Chat controller writes rows] -->|commit| DB[(SQLite)]
    DB -->|triggers: notice + row ref| Log[change_log]
    Log -->|poll batch| Poller[CDC poller]
    Poller --> Publisher[Chat row publisher]
    Publisher -->|read referenced rows once| DB
    Publisher -->|chat_rows / chat_page| S1[Stream: desktop A]
    Publisher -->|chat_rows / chat_page| S2[Stream: phone]
    Poller -->|other events: notices as today| S1
    Poller -->|other events: notices as today| S2
```

### 1. Subscription scope

A client asks for rows when it opens the stream:

```text
GET /api/v1/events?after=48100&chatRows=1&chatSessions=ao-12,ao-15&chatPages=ao-15&outputLimit=512
```

- **Who is subscribed.** The chats the client has open and is showing: on the
  desktop, the conversation queries with an active observer (the same test
  `refreshOpenRemoteChat` uses today). Chats closed in the last 2 minutes stay
  subscribed too (see "Closing a chat" below). Hover prefetches do not
  subscribe.
- **Keyed by session id.** The page is addressed by session id, and a
  session's conversation can be replaced (provider switch, handoff). Frames
  carry the conversation id, so the client notices a swap.
- **At most 8 sessions per stream.** The daemon accepts at most 8 and lists the
  ones it accepted in `chat_rows_ready`. Any others keep today's notices and
  tail reads.
- **Opening a chat.** The client reopens the stream with the new set and
  `after=<last id it received>`, and names the newly opened chat in
  `chatPages`. The new stream replays the gap for the chats it already had,
  which is usually empty. It then sends the opened chat's live page as a
  `chat_page` frame, so the chat needs no separate page read. A chat stays in
  `chatPages` on every reopen until its `chat_page` has arrived, so a second
  open that replaces the stream before the first page lands cannot lose it.
  Set changes are debounced (about 300 ms), so flicking through chats does not
  churn; an open does not wait for the debounce. A planned reopen must not trigger the
  "stream reconnected, refresh everything" path that a failure triggers today.
- **Closing a chat.** A closed chat stays subscribed for 2 minutes, within the
  8-session cap. When the grace ends, the client reopens the stream without
  it, together with any other pending change. So a closed chat never keeps
  receiving rows. Switching back and forth between a few chats reopens
  nothing after the first switch. A chat that comes back is already current,
  because its rows kept arriving.
- **Everything else is unchanged.** Changes to chats outside the set, and
  every non-chat event (sessions, PRs, reviews), are sent as today's notices.
  Each renderer holds its own stream per host, so each subscribes its own
  chats.

Reviewer chats and side chats are out of scope for v1. They can use the same
contract later.

#### Reopening the stream, or updating its subscription

The other way to change the set is to keep the stream open: the first frame
gives the stream an id, and the client posts set changes against it. The
estimate below is on the remote LAN fixture.

| | Reopen the stream (chosen) | Update the subscription by stream id |
| --- | --- | --- |
| Bytes per set change | About 0.95 KB. That is a 277 B request, 209 B of response headers, a 112 B ready frame, and about 350 B because the new stream's first frame has no gzip dictionary yet. | About 0.5 KB: a request and its response headers. The dictionary is kept. |
| The added chat's state | Its page comes in the new stream, after replay, so there is nothing to order (see [section 6](#6-reconnect-and-resume)). | The daemon must insert the page into a live stream between live frames, keeping `id` monotonic. |
| Daemon state | Only the stream. | A registry of stream ids, cleaned up on disconnect. An update can race the stream's own reconnect. |
| Auth | The stream request itself. | The update must prove that it comes from the client that opened the stream. That is a second check to get right ([section 10](#10-auth)). |
| A lost change | A failed reopen is today's reconnect path. | A lost update leaves a chat silently unsubscribed, unless every update is acknowledged and retried. |

Opening a chat already costs its live page, which is several KB; it now
comes in the stream instead of a request. Reopening adds about 0.95 KB to
that. Even at one new chat a minute, reopening costs
about 27 KB an hour more than updates would. That is about six pushed replies.
The grace period makes back-and-forth switching free. If real-app logs show
reopen rates well above that, the subscription update can be added later
without changing the frames.

### 2. Frames

Each frame's data is a partial page: the same field names and row DTOs as
`GET /sessions/{id}/conversation`, holding only what changed. The desktop and
mobile can then decode a frame with the code that decodes a page. Every frame
carries `seq` in its data as well as in `id:`, because mobile's parser reads
`seq` from the data.

**`chat_rows_ready`**: written first, straight after the headers, with no `id:`
line, so it never moves the cursor. Only a daemon that supports rows sends it.

```json
{"v": 1, "sessions": ["ao-12", "ao-15"], "outputLimit": 512, "maxSessions": 8}
```

**`chat_rows`**: the rows, turns and envelope fields of one subscribed chat
that changed in one poll batch.

```text
id: 48213
event: chat_rows
data: {"seq":48213,"v":1,"sessionId":"ao-12","conversationId":"6f1c…", …}
```

```json
{
  "seq": 48213,
  "v": 1,
  "sessionId": "ao-12",
  "conversationId": "6f1c…",
  "activeBranchId": "6f1c…:root",
  "latestSequence": 262,
  "activities": [
    {"kind": "activity", "id": "9a0e…", "turnId": "41b2…", "sequence": 262, "revision": 7,
     "activityKind": "command", "status": "running", "summary": "npm test",
     "detail": {"command": "npm test", "output": "…head…\n…\n…tail…", "outputBytes": 18234}}
  ],
  "controller": "busy"
}
```

- `seq` is the frame's position in the stream, which is what `id:` resumes
  from. The content can be newer than `seq`, because rows are read after
  their batch ([section 5](#5-ordering-gap-detection-and-fallback)).
- `messages`, `activities` and `turns` hold every row and turn the batch
  referenced, as the publisher read them. A frame can repeat a revision an
  earlier frame already carried: a row read early at a newer revision is sent
  again when its own reference comes. Applying the repeat changes nothing.
- `controller`, `usage`, `rateLimits`, `capabilities`, `account` and
  `settings` appear only when they differ from the publisher's previous frame
  for that chat. These fields are compared per chat, not per stream, so every
  stream gets the same bytes. Replay frames, and the first frame after a chat
  gains its first subscriber, carry all of them. `controller` and
  `capabilities` come from the live controller, as on a page.
- When a turn reaches a final state, the frame adds
  `"settledTurn": {"id": "41b2…", "rowsFrom": 257, "rowsDigest": "12-0a1b2c3d4e5f6071"}`.
  The digest is the settled tail's: the row count, then a 64-bit FNV-1a hash of
  `id:sequence:revision;` for each of the turn's visible rows, in sequence
  order. See [section 5](#5-ordering-gap-detection-and-fallback).

**`chat_page`**: the chat's whole live page, in the stream. The daemon sends
one when a chat joins the subscription through `chatPages`, and whenever it
cannot express a change as rows. Its data is the page exactly as
`GET /sessions/{id}/conversation` returns it with the stream's `outputLimit`,
plus `seq`, `v` and a `reason`. It takes the place of the chat's frame in that
batch. The client replaces its live range with it and drops its older loaded
pages.

```json
{"seq": 48230, "v": 1, "reason": "rollback", "sessionId": "ao-12", "conversationId": "6f1c…", "turns": […], "messages": […], "activities": […], …}
```

Reasons: `open`, `rollback`, `hidden_turn`, `branch`, `compaction`, `moved`,
`context_reset`, `conversation_changed`, `too_large`, `reset`, `requested`.
The reason is for logs and tests; the client handles every reason the same
way. If the chat can no longer be read, the frame carries the error the page
would return instead of a page, and the session leaves the subscription.

**Notices the frames replace.** For a subscribed session, the
`session_updated` notice of a row or turn change is not sent: the frame
replaces it. On the desktop that notice only ever triggered a chat refresh
(`conversationOnly` in `event-transport.ts`). A session's other notices
(activity state, interface transitions, shell terminals) are still sent. They
also trigger an envelope check, so a controller that becomes ready reaches the
client in a frame.

The frame payload types are Go DTOs next to the page's in
`controllers/dto.go`. The TypeScript types are generated from them, as for
every other response (`npm run api`).

### 3. Where row content comes from

| | A. Row JSON in the trigger payload | **B. Row reference in `change_log`, read after commit (chosen)** | C. Handed over in process by the writer |
| --- | --- | --- | --- |
| How | Triggers write the row's JSON into `change_log`. | Triggers add the conversation id, the row kind and the row id. A publisher reads the current rows. | The chat controller passes the rows it just committed to the publisher. |
| For | No read at publish time. Replay needs nothing else. | `change_log` grows by about 80 B per chat change. One read serves every stream. The rows go through the page's own code: visibility, provider-turn filter, output cut. | No read at all. |
| Against | `change_log` is durable (7 days, up to 100,000 rows). A streamed row would be stored again on every write: a 20 KB message written 200 times stores about 2 MB. SQL would repeat the Go DTO mapping, and a per-client `outputLimit` would be impossible. | One read per poll batch, about 4 statements. A row can be newer than the change it reports (harmless, see below). | It misses rows written elsewhere: startup repair settling stranded rows, row moves, handoffs. Post-commit callbacks from different goroutines do not follow commit order. It couples the chat service to a transport. |

**B, and why it is consistent with SQLite's commit order:**

1. `change_log.seq` is `AUTOINCREMENT`, assigned inside the writing
   transaction, and SQLite has one writer at a time. So seq order is commit
   order. Once seq N is visible, nothing below N can appear later.
2. The publisher reads the rows after it reads the batch. A WAL read snapshot
   taken then includes every commit up to the batch's newest seq. So every
   pushed row is at least at the revision its change recorded: never older,
   sometimes newer.
3. A row that goes out early at a newer revision is sent again when its own
   reference comes, and applying the repeat changes nothing. The publisher
   never filters by what one stream has already received, so a frame suits
   every stream that subscribes the chat.
4. All rows in one frame come from one snapshot, and each batch is read
   after the one before it. So frames leave each stream in snapshot order,
   which is what lets the client apply them as they come
   ([section 5](#5-ordering-gap-detection-and-fallback)). Consecutive frames
   can come from snapshots up to one poll interval (100 ms) apart, which is
   the same lag as today's notice followed by a read.

**What the change to `change_log` is.** Three nullable columns: the
conversation id, the reference kind (`message`, `activity`, `turn`, or
`structure`) and the row id or the structural reason. The existing triggers fill them.
`cdc.Event` carries them in a field that is never serialized, so a client that
did not ask for rows receives byte-identical notices. Adding nullable columns
does not rewrite the table.

**The read.** For each subscribed session with references in a batch, the
publisher reads, in one read transaction:

- the session's conversation row (current conversation, active branch,
  compaction time, `latestSequence`);
- the referenced messages by id;
- the referenced activities by id;
- the changed turns, the turns of the changed rows, and the turns their
  derived fields point at (a retry's source turn).

That is about 4 statements per chat per batch. The row queries keep the page
query's visibility rules (active branch path, hidden turns), so a row the page
would not show is never pushed. The publisher serializes each chat's frame once
for each `outputLimit` in use. Streams then share the bytes and only compress
them. A frame holds every row its batch referenced, so streams that subscribed
at different times need no frames of their own. A `chat_page` is the page's
own read, about 13 statements, done once per batch for every stream that
needs it.

#### Migration and log growth

**The migration.** One schema migration:

- adds the three nullable columns to `change_log`. In SQLite this is a schema
  change only: no table rewrite and no backfill, so it is instant even at the
  100,000-row cap;
- drops and recreates the five row and turn triggers (latest in `0149`) so
  they fill the columns;
- adds the structural triggers from [section 4](#4-deletions-undo-branch-switches-and-compaction)
  on `conversation_turns`, on `conversations`, and on the row-move columns.

Rows written before the upgrade keep NULL references. A replay that crosses the
upgrade finds chat notices without a reference. For a subscribed chat it
answers with `chat_page`, which is always safe.

An older binary reading the database ignores the columns, because the
generated queries list their columns. The triggers keep filling them, which is
harmless.

A schema change that brings the test database near its page limit has failed
`TestTelemetryIncrementalVacuumUpgrade` on `main` before, so the migration PR
runs that test too.

**Growth of the durable log.**

- **Per chat change,** a reference adds about 80 B (two ids and a kind) to a
  row whose payload is about 170 B.
- **The window does not shrink.** The log is capped by row count (100,000) and
  by age (7 days), so the references cost space, not time. With 73% of log rows
  being chat changes ([Real data](#real-data)), the cap grows by about 6 MB.
- **Writes stay the same size.** SQLite writes whole pages to its write-ahead
  log. 80 more bytes in a `change_log` row, written in the same transaction as
  the row it describes, rarely adds a page to that write.

**Other places the reference could live:**

| Option | Cost |
| --- | --- |
| **Columns on `change_log` (chosen)** | About 80 B per chat change. Pruned with the notice it belongs to. |
| Inside the notice's JSON payload | The same bytes, but every client that did not ask for rows downloads them in every notice. |
| A side table keyed by seq | The same bytes, plus a second insert and index per streamed write, and its own pruning. |
| No reference: find changed rows by `updated_at` | Needs a new index on `(conversation_id, updated_at)`. It misses rows written in the same clock tick, and needs a time overlap (the 2 s that #7283 needed). |

### 4. Deletions, undo, branch switches and compaction

AO never deletes a row from a live conversation. A row disappears from the
page because its turn was undone, cancelled or promoted, or because the active
branch changed. So frames carry no tombstones. Every such change becomes a
`chat_page`: the daemon reads the chat's live page and sends it in the
stream. The client replaces its live range with it and drops its older loaded
pages ([section 5](#5-ordering-gap-detection-and-fallback)). These changes
happen a few times per chat. Each costs one live page, about 4 KB
compressed, as the full read at a turn's start or finish does today.

| Change | Write | Signal today | With push |
| --- | --- | --- | --- |
| Undo (rollback) | `conversation_turns.rolled_back_at` | None. Other viewers only see it at their next read. | New trigger → `chat_page(rollback)`, and a notice for clients that did not ask for rows |
| Queued turn cancelled or promoted | `conversation_turns.state`, `promoted_to_turn_id` | The state trigger only | A move to a state that hides rows → `chat_page(hidden_turn)`. Promotion gets a trigger. |
| Branch switch (edit, activate a branch) | `conversations.active_branch_id` | None of its own | New trigger → `chat_page(branch)` |
| Compaction | `conversations.compacted_at`, plus a system row | The row's notice; the client compares `compactedAt` | New trigger → `chat_page(compaction)` |
| Rows moved to another conversation or branch | `UPDATE` of `conversation_id`, `sequence` or `branch_id` without a revision bump (allowlisted in the settled tail's revision audit) | None | New trigger → `chat_page(moved)` for both conversations |
| Orchestrator context reset | A context-reset row; the visible floor moves | The row's notice | The publisher compares the visible floor with its last frame → `chat_page(context_reset)` |
| Session's conversation replaced | The session's current conversation | Session notices | `chat_page(conversation_changed)` |
| Session deleted | Cascading deletes | The session delete event | a `chat_page` carrying the error the page would return |

The new structural triggers also write ordinary notices. That fixes a gap that
exists today, where an undo made on one client does not reach the others.

### 5. Ordering, gap detection and fallback

**Ordering.** Frames and notices leave in `change_log` order. No `id` the
stream writes is ahead of a change it has not yet delivered, so
`Last-Event-ID` stays a correct resume point.

A batch's changes for one chat become one frame. The frame is written at the
position of the chat's first change in the batch, and carries that change's
seq as its `id` and `seq`. Its rows are read after the batch, so they already
cover the chat's later changes in it, which are not written again.

An example: chat A changes row X at seq 101, another session writes notice 102,
and chat A changes row Y at 103. The stream writes A's frame (`id` 101, rows X
and Y), then notice 102.

- A break after the frame resumes after 101. Replay sends 102, then A's change
  at 103, which sends Y again.
- A break after notice 102 resumes after 102, and replay sends Y again.

Nothing is skipped, and applying a repeat changes nothing.

**One ordered channel per chat.** Everything the client learns about a
subscribed chat's live page arrives on the stream: frames, and a `chat_page`
when the chat joins or when a change cannot be expressed as rows. The stream
delivers them in snapshot order:

- each live batch, and each `chat_page` in it, is read after the batch before
  it, and after the batch's own newest change;
- a replay reads the `change_log` head H, its rows, and the page of any chat
  joining through `chatPages` in one read transaction, so its snapshot is
  exactly H;
- at the handover from replay to live delivery, the stream skips every live
  batch whose newest change is at or below H. Every other live batch was read
  after a change above H, so it is newer than the replay. A batch that
  straddles H is newer too, and its changes at or below H only repeat what the
  replay sent.

So nothing older arrives after something newer, and the client applies
everything in arrival order. It keeps no snapshot state of its own.

**How the client applies them:**

- A frame's rows, turns and envelope fields replace the held ones. A row above
  everything held is added in sequence order, and the live page's
  `latestSequence` moves up with it. A row held in an older page is patched
  there. A row below everything held is ignored; scrolling up reads it.
- A `chat_page` replaces everything the client holds from the page's oldest
  sequence up, including rows above its newest sequence, and drops the older
  loaded pages. An undo discards the selected turn and every later one, and
  those turns can sit in an older page. Only the daemon knows which, so
  dropping those pages is the simple safe answer. A `chat_page` is rare, so
  the cost is re-reading older pages if the reader scrolls back up.
- A frame whose `conversationId` or `activeBranchId` differs from the held
  page should not happen, because those changes come as a `chat_page`. The
  client treats it as a fault: it logs it and asks for a page by reopening the
  stream with the chat in `chatPages` (reason `requested`).
- The composer's local echo clears when the prompt row for its turn appears
  in the cache (`SessionChatSurface`), as it does after a page read today.
  Pushed rows feed the same cache.

**Reads outside the stream.** Two reads still go over HTTP: older history
when the reader scrolls up, and a row too large for a frame
([section 7](#7-size-bounds)). They never override what the stream has
delivered. Rows merge by revision, so the higher revision wins whichever lands
first. Turns the client already holds are kept, because the stream delivers
every turn change for the chat.

**Gaps.** The transport cannot lose a frame without the client knowing. SSE
over one connection delivers in order or breaks, and a broken stream resumes
from its cursor. What remains is a cursor the daemon cannot honour, which it
now reports instead of hiding:

- A cursor ahead of the head (the database was replaced) already falls back to
  the head today. It now also sends `chat_page(reset)` for every subscribed
  chat. A page replaces the live range, so nothing from the old database
  survives it.
- A cursor below the oldest retained `change_log` row (pruned) is not detected
  today. It now is, with the same answer.

**Integrity check.** When a turn settles, the client computes the digest of
the turn's rows it holds and compares it with `settledTurn.rowsDigest`. It
checks only when it holds the turn from `rowsFrom`, and only once the frame is
fully applied: a split frame carries `settledTurn` on its last part
([section 7](#7-size-bounds)). A mismatch means some write path changed a row
without a reference. The client logs it and asks for a page. The revision
audit test is the primary guard; this check catches regressions at run time,
at the cost of one hash per turn.

**Fallback.** A stream that never says `chat_rows_ready` keeps today's
notices and tail reads, which stay in the code unchanged.

### 6. Reconnect and resume

- **Desktop today** opens every remote stream at `after=latest`. On every open
  it refreshes the host's lists and re-reads every open chat. With rows, it
  keeps the last `id` per host in memory and reopens with `after=<id>`.
  Replay then delivers the gap: one frame per chat for a short drop, instead
  of a page read. The first connection after the app starts opens at
  `latest` and names every open chat in `chatPages`, so their pages come in
  the stream instead of separate reads.
- **The opened chat's page comes in the stream.** The new stream sends it
  after replay, read in the replay's own transaction at its head H, and skips
  that chat's replayed frames. The live frames after it are newer by the
  handover rule in section 5. So there is no separate page read to reconcile
  with the stream.
- **Replay coalesces.** On reconnect the daemon reads `change_log` after the
  cursor in batches, as today. It gathers all references of each subscribed
  chat in a batch into one read and one frame, placed at the chat's first
  change by the ordering rule in section 5.
- **Long gaps.** More than 1 MiB of raw rows, or more than 2,000 rows, for one
  chat gives `chat_page(too_large)`. A page is smaller and simpler.
- **`EventSource`'s own reconnect** reuses the URL, which keeps the
  subscription, and sends `Last-Event-ID`. Today `parseEventsAfter` reads that
  header only when `after` is `latest` or missing. With an explicit
  `after=<id>` in the URL, it would replay from that stale cursor. The daemon
  must prefer `Last-Event-ID` when it is present, and use `after` only when it
  is absent.

  Taking the larger of the two would be wrong after the database is replaced.
  The URL's cursor would stay ahead of the new log, so every reconnect would
  fall back to the head and skip the events before it.
- **Mobile** already resumes from a cursor it persists.

### 7. Size bounds

- **Outputs.** Rows use the stream's `outputLimit`, cut head and tail by the
  page's own `capActivityOutput`, with `outputBytes` kept. The desktop sends
  512, as its tail reads do today; opening a cut output still reads it whole.
  The range is the page's, 64 to 65,536.
- **Frames.** At most 256 KiB raw. A larger batch, or a larger `chat_page`,
  is split between rows. The parts arrive in order and apply in order, like
  whole frames. Only the last part carries the frame's `id`, `seq` and
  `settledTurn`:
  - neither the stream's cursor nor mobile's, which reads `seq` from the
    data, moves past a part that has not arrived;
  - the turn-end digest is checked only after every part is applied.

  A break mid-batch replays the whole batch, and applying it again changes
  nothing.
- **One row over the frame cap.** Rows stay whole, so a single row larger than
  256 KiB goes as a stub: its kind, id, sequence and revision, with
  `"omitted": true` and its size. The client reads that one row over HTTP, as
  it reads a whole command output today, and keeps it unless the stream has
  since brought a higher revision. In the real data above, only user messages
  with large pasted or attached content get that big.
- **Long rows.** A row is sent whole each time it changes. Gzip's 32 KiB
  window lets each copy refer back to the one before, as long as the row is
  shorter than the window. On the fixtures, sending appended text instead of
  whole rows changes a compressed reply by −92 to +29 B on remote LAN, and by
  at most 270 B locally. On real data with the
  desktop's output cut, 0.05% of row writes are to rows larger than the window
  ([Real data](#real-data)). So v1 sends whole rows. Append encoding
  (`{"append": {"text": {"from": n, "value": "…"}}}`, checked against the
  length and hash of the text this stream last sent) is the follow-up. It is
  needed only if a client without an output cut subscribes.
- **Replay.** See the long-gap rule above.

### 8. Negotiation and version skew

| Daemon | Client | What happens |
| --- | --- | --- |
| Old | New desktop | The daemon ignores the unknown parameters, and its first frame is never `chat_rows_ready`. The client stays on notices and tail reads. Until a ready frame arrives it behaves as today, so nothing regresses. |
| New | Old desktop, old mobile | They never ask. Their stream is byte-identical, apart from the new structural notices (undo, branch switch), which make them re-read when they should. |
| New | New desktop | Rows for subscribed chats. |
| New | New mobile | Rows once mobile asks, which waits for the device checks in [Rollout](#rollout). |
| Any | A client behind a buffering intermediary (quick tunnel) | The stream stalls as it does today. Mobile keeps polling (ADR 0004). Rows do not help there until events move to the mux WebSocket. |

- **The ready frame is the only signal.** `EventSource` cannot read response
  headers, and the identity endpoint's `apiVersion` is too coarse for one
  feature. A new daemon writes `chat_rows_ready` before replay, so any other
  first frame means rows are not supported.
- **Versions.** The client asks for `chatRows=1`, and the daemon only sends
  that version. A client that receives a `v` it does not know ignores the
  frame and asks for a page.
- **The gzip opt-in is separate.** The desktop proxy adds
  `X-AO-Event-Stream-Compression: 1` on LAN and tunnel paths (option 1).
  Without it, rows still save 47 to 49%. With it, they save 95%.

### 9. Backpressure, memory and slow clients

- **Today** each stream queues up to 1,024 events. When the queue is full the
  stream is closed, and the client replays from its cursor when it reconnects.
- **With rows** the queue holds references to frames the publisher has already
  built and shares between streams, not copies. A stream also closes when more
  than 1 MiB of frame bytes are waiting for it. The client resumes, and replay
  coalesces the gap into one frame per chat. So a slow client converges with
  fewer, larger frames, and the daemon never holds more than the cap for it.
- **Memory per remote stream:**
  - up to 1 MiB of queued frames;
  - one level-6 gzip writer, which option 1 already adds (measured: 1,047 KB
    of heap per live writer).

  Frames are shared, so a stream keeps no record of which rows it was sent.
- **The publisher** holds one batch's frames at a time.

### 10. Auth

Unchanged. `chat_rows` reach only a client that passed the same checks as
`GET /sessions/{id}/conversation` on the same listener.

- **The same chain.** The subscription is part of the `/api/v1/events` request
  itself. Frames are written only on a stream whose request passed what the
  page passes on that listener:
  - the LAN listener's bearer-password middleware;
  - the desktop proxy's token and origin checks, then its credential injection;
  - the tunnel's own authentication;
  - the loopback listener's origin rules.

  There is no new route, and no stream id that another client could guess or
  replay to change a subscription. This is one more reason to reopen the
  stream rather than post updates to it ([section 1](#reopening-the-stream-or-updating-its-subscription)).
- **The same per-chat check.** Accepting a session runs the page's own check,
  `requireReadableConversation`: the session exists, and it is a chat (or an
  import waiting to resume). A session the page would refuse is not accepted,
  is left out of `chat_rows_ready`, and gets no frames. The publisher repeats
  the check when it builds a frame. A session that stops passing it gets a
  `chat_page` carrying the error the page would return, and leaves the
  subscription.
- **No new authority.** A pushed row is data the same credentials can already
  read with the page. Leaving a session out of `chat_rows_ready` reveals no
  more than the page's 404. The LAN password still grants every session, as it
  does today; per-session access is a non-goal.
- **Tests:**
  - an unauthenticated LAN request with `chatRows=1` gets the same 401 as the
    page;
  - a loopback request from a wrong origin is refused before the handler;
  - a TUI session in `chatSessions` is not accepted.

### 11. Compression

Rows build on option 1: one gzip stream per response, level 6, flushed after
every frame by chi's encoder, so each frame decodes on arrival. Most of the
saving comes from the stream sharing one dictionary: frame N repeats most of
frame N−1 with a little more text. Raw frames for the Codex reply are
53,043 B; compressed, 4,499 B.

Mobile's `expo/fetch` decodes gzip on its own. The device checks option 1
needs (each frame arrives on its own, on iOS and Android, on the LAN and
through a named tunnel) also gate rows on mobile.

### 12. Cost on the daemon

| Per reply (Codex fixture) | Today, per remote client | With rows |
| --- | --- | --- |
| HTTP requests | 48 | 0 (plus one stream reopen when a chat opens) |
| SQL statements | About 13 per read, about 620 in all | About 4 per poll batch with changes, about 190 in all, shared by every client. Opens and structural changes add one page read each, as today, but in the stream. |
| JSON serialized | 334 KB | 52 KB, serialized once per `outputLimit` |
| Gzip input | 334 KB, in 48 separate streams | 53 KB in one stream |
| Gzip CPU | Baseline | About 4× less (33 ms → 8 ms per reply on a loaded M1, pooled level-6 writer) |
| `change_log` | About 170 B of payload per chat change | About 80 B more per chat change |

The 13 statements of a tail read are:

- the session record, and the session's conversation;
- the conversation row, and the import source or visible floor;
- the branches, and the native-fork sequence;
- the message page and the activity page, each a recursive walk of the active
  branch path;
- the turn page, retried sources, prompt origins, batched deliveries and moved
  account resets.

With 73% of `change_log` rows being chat changes, the extra columns cost
about 6 MB at the 100,000-row cap.

## Client changes

### Desktop

- `event-transport.ts`:
  - build the remote stream URL from the open remote chats;
  - reopen on a set change with `after=<last id>`, naming newly opened chats
    in `chatPages`;
  - route `chat_rows` and `chat_page` to the conversation cache;
  - mark a stream as row-capable only after `chat_rows_ready`;
  - count `chat_rows_ready` as proof of delivery in `remote-sse-probe.ts`.
- `useConversation.ts`:
  - an `applyConversationRows` that applies frames and `chat_page` in arrival
    order, by the rules in section 5;
  - asking for a page by reopening with the chat in `chatPages`, after a
    digest mismatch or an unexpected conversation or branch;
  - the turn-end digest check;
  - older pages and stub rows read over HTTP merge by revision and keep the
    turns already held.

  `refreshRemoteConversation` stays as the path for unsubscribed chats and for
  old daemons. For subscribed chats, the reread of uncovered unsettled rows is
  no longer needed: a pushed row is patched wherever the client holds it.
- The 2 s poll while a host's stream is down is unchanged.

### Mobile (later phase)

- `streamGlobalConversationEvents` passes the open chat and an `outputLimit`.
  Mobile does not cut outputs today, so that needs a "show full output" control
  first.
- The chat screen applies frames instead of scheduling a page read.
- The quick-tunnel poll stays until events move to the mux.

## Test plan

### Daemon

- **Triggers:**
  - every insert and revision change of a message or activity writes a row
    reference;
  - a turn state change writes a turn reference;
  - each structural change in section 4 writes a structural reference, and
    its ordinary notice too.
- **Revision audit.** Extend the settled tail's
  `TestConversationRowUpdatesRaiseRevision`. Every `UPDATE` of the row tables
  must either raise the revision or be covered by a structural trigger. The
  same goes for the turn and conversation columns that change visibility:
  `state`, `rolled_back_at`, `promoted_to_turn_id`, `active_branch_id` and
  `compacted_at`.
- **Publisher:**
  - rows read in one transaction;
  - hidden rows never pushed;
  - output cuts equal the page's;
  - frames and pages split at the cap, with `id`, `seq` and `settledTurn`
    only on the last part;
  - streams that subscribed at different times get the same frame bytes;
  - a row over the cap goes as a stub;
  - envelope fields are diffed per chat, with full fields on replay and on a
    chat's first subscriber.
- **`/events`:**
  - `chat_rows_ready` comes first and has no `id:`;
  - unknown parameters are ignored by old code paths;
  - the session cap;
  - replay coalescing;
  - reset and prune give `chat_page(reset)`;
  - a frame's `id` is never ahead of an unwritten event (the example in
    section 5);
  - `Last-Event-ID` wins over `after`;
  - a chat named in `chatPages` gets its `chat_page` after replay, and its
    replayed frames are skipped;
  - replay reads its head, rows and joining pages in one read transaction;
  - at the handover, live batches with their newest change at or below the
    replay's head are skipped, and a live batch read before the handover but
    above the head is delivered after the replay and is newer than it;
  - the byte cap and queue overflow close the stream;
  - heartbeats are unchanged;
  - with gzip, every frame decodes before the stream ends (extend
    `remote_compression_integration_test.go`).
- **Property test (Go fuzz).** Generate random sequences of writes: insert,
  append, settle, undo, cancel, branch switch, compaction, move. Apply the
  frames to the starting page. The result must equal a fresh page read after
  every batch and at the end.

### Renderer

Unit tests next to `useConversation.remote-tail.test.ts`:

- append;
- in-place update;
- a lower revision ignored;
- a row in an older page patched;
- a row below the held pages ignored;
- a turn settling with a matching and with a mismatching digest;
- a `chat_page` for every reason replaces the live range and drops older
  loaded pages;
- a `chat_page` after an undo that shortens the chat removes the rows above
  its newest sequence;
- `chat_page(reset)` after a database replacement leaves nothing from the old
  database;
- an older-page read over HTTP that lands after a frame keeps the frame's
  higher revision and the turn already held;
- a stub row is read over HTTP and kept unless a higher revision arrived;
- a settled turn split across two parts checks its digest only after the
  second;
- a closed chat leaves the subscription when its grace ends;
- a conversation or branch swap;
- the local echo cleared by the pushed prompt row.

`event-transport` tests:

- a set change reopens with the cursor, debounced;
- an opened chat is named in `chatPages`, and the open skips the debounce;
- a chat stays in `chatPages` until its page arrives: a second open that
  replaces the stream before the first page lands names both chats;
- a planned reopen does not refresh everything;
- with no ready frame, the client falls back to notices.

### Benchmark

- A `stream-reply` variant in which the client simulator subscribes, for
  Codex and Claude, on remote LAN and local. The semantic check (the client's
  view equals a fresh server read) runs after every step.
- New steps:
  - undo during a stream;
  - branch switch by edit;
  - compaction;
  - the stream dropped and resumed mid-reply;
  - a stalled reader that hits the byte cap;
  - a second chat opened mid-reply (a set change);
  - a baseline daemon with the candidate client, which must equal today's
    numbers exactly.
- A mobile-shaped client (50-row live page, no `outputLimit`), so mobile's
  saving is measured, not guessed.
- Limits for the new variant come from its first verified run, as a reviewed
  change. Expected: about 5 KB download and 0.5 KB upload per remote reply.

### Real data

Run on a fenced copy of a real database, following the isolated-daemon recipe:

- scratch home and data directory;
- automations, cloud, handoff, retention and update settings off;
- outbound HTTP blocked;
- no provider turns;
- only aggregate numbers leave the machine.

Checks:

- the real renderer on a test daemon, with a stand-in agent streaming a long
  reply through a logging proxy: bytes and requests before and after, and a
  slow link (256 kbit/s) to check that frames coalesce and the stream never
  hits its cap;
- the 5 largest chats: frames applied over a stream, an undo, a late change, a
  branch switch and a compaction each equal a fresh reload;
- row sizes and revision counts, as in [Real data](#real-data), redone on the
  release candidate.

## Rollout

| Phase | What ships | Gate |
| --- | --- | --- |
| 0 | Option 1 (gzipped stream) lands. Option 2 (settled tail) lands too: it remains the path for local chats and unsubscribed chats. | Their own reviews |
| 1 | Daemon: row references, structural triggers, publisher, negotiation. No client asks yet. | Daemon tests, revision audit, benchmark with today's client byte-identical apart from the structural notices |
| 2 | Desktop remote subscribes its open chats, in nightly first. | Benchmark push variant; real-app check with a logging proxy, as #8502 did for local chats |
| 3 | Desktop remote in stable. | A nightly cycle with no digest mismatches and no `chat_page` loops reported |
| 4 | Mobile, on the LAN and through named tunnels. | Device checks on iOS and Android: gzip on the stream, each frame delivered on its own. Mobile `outputLimit` control |
| 5 | Later, separately measured: local desktop chats (86% less JSON to parse), reviewer and side chats, the mux WebSocket for quick tunnels. | Own plans |

**Kill switch.** A daemon switch makes the daemon leave out
`chat_rows_ready`, which sends every client back to today's path without a
release. The client never asks a host it has marked as failing (for example
after repeated digest mismatches) until the app restarts.

## Non-goals

- Changing how a chat opens or how older history loads. Both are already
  cheap on the wire.
- Rows for chats a client has not had open in the last 2 minutes.
- Pushing other data. Session list, PR and review changes stay notices.
- Text finer than the daemon's 50 ms write batching.
- Moving events onto the mux WebSocket in this change.
- Local desktop chats, reviewer chats and side chats in v1.
- Any change to authentication, the LAN chain, or per-session access.
- Changing how a cut output loads. Opening one is still one request.
- Exactly-once delivery. Applying by revision makes delivery idempotent, which
  is enough.

## What could break

- **A row changed without a reference** leaves a stale row on screen. Guards:
  the extended revision audit, the property test, and the turn-end digest,
  which logs and asks for a page.
- **A missed structural change** leaves rows visible that should be hidden.
  Guards: one trigger test per change in section 4, and the property test.
- **Many slow clients.** Bounded by the per-stream byte cap. The worst case is
  today's: a closed stream that resumes.
- **Churn when switching chats.** Each newly opened chat reopens the stream,
  at about 0.95 KB. Set changes are debounced, and the 2-minute grace for
  closed chats absorbs back-and-forth switching. The subscription update is
  the fallback if real-app logs show high reopen rates.
- **The renderer applies frames up to 10 times a second.** That is no more
  often than tail merges today, and each frame is smaller. Watch for re-render
  cost on very long chats.
- **A large `chat_page` holds up the frames behind it.** Pages are split at
  256 KiB, come only on opens and structural changes, and a remote page is
  about 4 KB compressed.
- **Intermediaries** that buffer small frames break rows exactly as they break
  notices today. The heartbeat stall check (35 s) still detects them.

## Open questions

- **Mobile's `outputLimit`** needs a "show full output" control on mobile
  first.
- **The settled tail after push.** It stays useful for local chats and for
  unsubscribed or old-daemon cases. Options 3 (merging across turn start and
  finish) and 4 (a slimmer tail envelope) become unnecessary for remote chats;
  drop them unless local measurements want them.
- **Digest mismatches:** report them only in the daemon and client logs, or
  also in telemetry?
- **The 8-session cap** is a guess. The desktop rarely shows more than four
  chats at once.

## Related work

- #8502 merged the local tail refresh and gzip level 6 for remote JSON.
- Option 1 (gzipped event stream, opt-in from the desktop proxy) and option 2
  (settled tail) are measured and waiting for PRs.
- #7283, a draft from October, proposed a page-level `changedSince` cursor
  with a 2 s time overlap. Pushed rows replace it for remote chats. The
  `change_log` seq is exact, so no time overlap is needed.
- ADR 0004 records why the event stream cannot cross a quick tunnel, and plans
  the mux WebSocket as the fix.

## Measurement

Estimated from recorded local benchmark traffic. AO's chat traffic benchmark
replays a scripted chat against a test daemon and a client simulator, and
counts every byte. It is not on `main`.

- **Inputs.** Recordings of one tool-heavy streamed reply (the `stream-reply`
  scenario) on `main` `5204e1cd0a`:
  - for a Codex-shaped and a Claude-shaped fixture;
  - on remote LAN and on a local chat.

  A recording holds every counted request with its response JSON, every
  change notice, and every replay step. The figures measured for options 1
  and 2 together are from a full benchmark run on 30 Nov.
- **Today's breakdown.** It sorts the recorded requests by query shape,
  response field and row kind. For each re-read row, it checks whether the
  client already held it at that revision.
- **The push estimate.** It reads the recordings only:
  - Seeds the client with the rows and turns it held before the prompt:
    those at or below the first refresh's floor.
  - For each tail or page read, builds the `chat_rows` frame of section 2
    that the daemon would have sent at that step:
    - rows whose revision changed;
    - turns that changed;
    - envelope fields that changed;
    - a `settledTurn` with its digest when a turn finished;
    - the preceding notice's seq as `seq` and `id`.
  - Opens the stream with `chat_rows_ready` and today's cursor frame. Gzips
    all frames as one stream at level 6, with a sync flush after each.
  - Adds the send's request and response.
  - For the totals "as a run counts", also adds the event stream's own
    request (277 B) and response headers (286 B), as the 30 Nov run counted
    them, and HTTP/1.1 chunk framing for each flush.
  - Prices variants: the stream without gzip, appended text instead of whole
    rows, and one stream reopen. A reopen is priced as the recorded GETs'
    request bytes and response headers, a ready frame, and the first frame
    compressed without a dictionary.

  An earlier rough estimate (about 5.2 KB) also counted the history rows of
  the first full read as pushed. Excluding them gives the figures above.
- **Gzip CPU and writer memory.** A Go program
  - gzips today's 48 bodies, each on its own pooled and reset level-6 writer;
  - gzips the 47 push frames on one writer with a flush after each;
  - reads the heap of 20 live writers.

  It ran on a MacBook Air M1 that was busy with other work, so treat the
  times as a ratio.
- **SQL statements per tail read** are counted from
  `store.loadConversationSnapshotRange` and `chat.Service.SnapshotPage`.
- **Real data.**
  - A copy of the database was made with `VACUUM INTO` from a read-only
    connection, under the shared lock for heavy jobs on that machine. No
    daemon ran on the copy.
  - Only each row's kind, revision and field byte lengths were read from it.
  - The output cut was modelled as `capActivityOutput` applies it.
  - The copy was deleted afterwards.

  No row content left the copy, and only the aggregates above left the
  machine.
