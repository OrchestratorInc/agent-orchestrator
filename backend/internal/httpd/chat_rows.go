package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/cdc"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
)

// Chat rows: an event stream that names chats it has open gets their changed
// rows pushed down the stream instead of a notice that makes it re-read the
// conversation tail over HTTP.
//
// The daemon keeps, per stream and per chat, what it last sent above the chat's
// floor (the floor the renderer's tail refresh uses: below the newest turn,
// every open turn and every unsettled activity). After each batch of changes it
// reads that tail with the page's own code, compares every row with what it
// sent, and writes one chat_rows frame holding only the rows, turns and page
// fields that differ. Comparing serialized rows, not revisions, means a write
// that forgets to raise a revision is still pushed while the stream stays open.
// Across a reopen it is not: chatHave's digest covers id, sequence and revision
// only, so a resumed sync relies on every content write raising the revision,
// as each one in queries/conversations.sql does.
//
// A change a row diff cannot express safely (another conversation or branch, a
// compaction, an undo, a turn below the floor changing state) sends the whole
// live page instead, which the client puts in place of what it holds.

const (
	chatRowsVersion = 1
	// chatRowsMaxSessions bounds the chats one stream can follow.
	chatRowsMaxSessions = 8
	// chatRowsTailLimit is the most messages one tail read returns. A tail that
	// does not reach the floor within it is sent as a whole page.
	chatRowsTailLimit       = 500
	chatRowsDefaultPageSize = 30
	chatRowsMaxPageSize     = 500
)

// chatRowsDisabled is the kill switch: AO_CHAT_ROW_PUSH=0 leaves out the ready
// frame, and every client stays on notices and tail reads.
var chatRowsDisabled = os.Getenv("AO_CHAT_ROW_PUSH") == "0"

// chatPageReader is the conversation page read GET /sessions/{id}/conversation
// serves.
type chatPageReader interface {
	ReadPage(ctx context.Context, session domain.SessionID, before, after, limit, outputLimit int64) (controllers.ConversationSnapshotResponse, error)
}

// chatRowsRequest is what a stream asked for: chatRows=1, chatSessions=a,b,
// chatPageSize (the client's live page size) and outputLimit.
type chatRowsRequest struct {
	sessions    []domain.SessionID
	pageSize    int64
	outputLimit int64
	// have is what the client already holds for a chat: its floor and the
	// digest of its rows above it (chatHave=<id>~<floor>~<digest>).
	have map[domain.SessionID]chatRowsHave
	// append is chatAppend=1: changed rows may come as patches
	// (chat_rows_append.go).
	append bool
}

type chatRowsHave struct {
	floor  int64
	digest string
}

// parseChatRowsRequest returns nil when the stream did not ask for rows. Bad
// values are ignored rather than refused, so an old client and a newer daemon
// can never fail to open a stream over them.
func parseChatRowsRequest(r *http.Request) *chatRowsRequest {
	query := r.URL.Query()
	if chatRowsDisabled || query.Get("chatRows") != strconv.Itoa(chatRowsVersion) {
		return nil
	}
	req := &chatRowsRequest{pageSize: chatRowsDefaultPageSize, append: !chatRowsAppendDisabled && query.Get("chatAppend") == "1"}
	if raw, err := strconv.ParseInt(query.Get("chatPageSize"), 10, 64); err == nil && raw >= 1 && raw <= chatRowsMaxPageSize {
		req.pageSize = raw
	}
	if raw, err := strconv.ParseInt(query.Get("outputLimit"), 10, 64); err == nil && raw >= 64 && raw <= 65536 {
		req.outputLimit = raw
	}
	for _, entry := range strings.Split(query.Get("chatHave"), ",") {
		parts := strings.Split(entry, "~")
		if len(parts) != 3 {
			continue
		}
		floor, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || floor < 1 {
			continue
		}
		if req.have == nil {
			req.have = map[domain.SessionID]chatRowsHave{}
		}
		req.have[domain.SessionID(parts[0])] = chatRowsHave{floor: floor, digest: parts[2]}
	}
	seen := map[domain.SessionID]bool{}
	for _, raw := range strings.Split(query.Get("chatSessions"), ",") {
		id := domain.SessionID(strings.TrimSpace(raw))
		if id == "" || seen[id] || len(req.sessions) == chatRowsMaxSessions {
			continue
		}
		seen[id] = true
		req.sessions = append(req.sessions, id)
	}
	return req
}

// chatRowsReady is the first frame of a stream that pushes rows. It has no id,
// so it never moves the cursor. A stream without it never pushes rows.
type chatRowsReady struct {
	V           int      `json:"v"`
	Sessions    []string `json:"sessions"`
	PageSize    int64    `json:"pageSize"`
	OutputLimit int64    `json:"outputLimit,omitempty"`
	// Append says changed rows may come as patches.
	Append bool `json:"append,omitempty"`
}

// chatRowsFrame is one chat's change. Mode "sync" opens a chat on a stream:
// every row above from, and all page fields. "rows" holds only what changed
// since the stream's previous frame for the chat. "page" is the whole live page,
// to put in place of everything the client holds. "error" means the chat can no
// longer be read on this stream; the client goes back to reading it itself.
type chatRowsFrame struct {
	V         int    `json:"v"`
	SessionID string `json:"sessionId"`
	Mode      string `json:"mode"`
	// From is the floor: the frame speaks for every row above it. A row the
	// client holds above it that is neither sent nor removed is unchanged.
	From int64 `json:"from,omitempty"`
	// Oldest is the oldest sequence on the page a sync was read from.
	Oldest int64 `json:"oldest,omitempty"`
	// Set holds the page fields that changed, as the page spells them; Unset the
	// ones the page no longer carries.
	Set        map[string]json.RawMessage `json:"set,omitempty"`
	Unset      []string                   `json:"unset,omitempty"`
	Messages   []json.RawMessage          `json:"messages,omitempty"`
	Activities []json.RawMessage          `json:"activities,omitempty"`
	// Patches are changed rows as edits to the copy last sent, for a stream
	// that asked for them.
	Patches []json.RawMessage `json:"patches,omitempty"`
	Turns   []json.RawMessage `json:"turns,omitempty"`
	Removed *chatRowsRemoved  `json:"removed,omitempty"`
	// RowsDigest is the count, then FNV-1a 64 of "id:sequence:revision;" for
	// every message and activity above from, in sequence order: the settled
	// tail's digest. A client whose rows above from differ asks again. Sent on
	// sync, and on frames that settle a turn or remove rows.
	RowsDigest string `json:"rowsDigest,omitempty"`
	// Page is the whole live page for mode "page".
	Page json.RawMessage `json:"page,omitempty"`
	// Reason says why a page or an error was sent. After plan or too_large the client keeps its older pages.
	Reason string `json:"reason,omitempty"`
	Code   string `json:"code,omitempty"`
}

type chatRowsRemoved struct {
	Messages   []string `json:"messages,omitempty"`
	Activities []string `json:"activities,omitempty"`
	Turns      []string `json:"turns,omitempty"`
}

func (r *chatRowsRemoved) empty() bool {
	return r == nil || len(r.Messages)+len(r.Activities)+len(r.Turns) == 0
}

// chatRowsPusher follows one stream's chats.
type chatRowsPusher struct {
	reader chatPageReader
	req    *chatRowsRequest
	order  []domain.SessionID
	chats  map[domain.SessionID]*chatRowsChat
	dirty  map[domain.SessionID]bool
	// covered is the newest event seq a pending frame stands for: the notices
	// the stream left out because frames replace them.
	covered int64
	// revoked reports whether the stream's credential was revoked since it
	// opened; nil never. Checked before each chat's read and before each frame
	// is written, so no write starts once a revocation is seen.
	revoked func() bool
}

// errChatRowsCredentialRevoked ends a stream whose credential was revoked.
var errChatRowsCredentialRevoked = errors.New("chat rows: the stream's credential was revoked")

// chatRowsChat is what the stream last sent for one chat.
type chatRowsChat struct {
	synced         bool
	failed         bool
	conversationID string
	activeBranchID string
	compactedAt    string
	nativeFork     string
	latestSequence int64
	floor          int64
	envelope       map[string]json.RawMessage
	rows           map[string]chatRowsRow
	turns          map[string]chatRowsTurn
	// frozenTurns are turns with rows at or below the floor, which the stream
	// no longer reads: such a turn changing state sends a page.
	frozenTurns map[string]bool
}

type chatRowsRow struct {
	kind      string
	id        string
	turnID    string
	sequence  int64
	revision  int64
	unsettled bool
	plan      bool
	hash      uint64
	// sent is the row as the stream last sent it, for a stream that takes
	// patches; nil when the stream sends it whole.
	sent json.RawMessage
}

type chatRowsTurn struct {
	state      string
	rolledBack bool
	hash       uint64
}

func newChatRowsPusher(reader chatPageReader, req *chatRowsRequest) *chatRowsPusher {
	p := &chatRowsPusher{reader: reader, req: req, chats: map[domain.SessionID]*chatRowsChat{}, dirty: map[domain.SessionID]bool{}}
	for _, id := range req.sessions {
		p.order = append(p.order, id)
		p.chats[id] = &chatRowsChat{}
		p.dirty[id] = true
	}
	return p
}

func (p *chatRowsPusher) ready() chatRowsReady {
	sessions := make([]string, 0, len(p.order))
	for _, id := range p.order {
		sessions = append(sessions, string(id))
	}
	return chatRowsReady{V: chatRowsVersion, Sessions: sessions, PageSize: p.req.pageSize, OutputLimit: p.req.outputLimit, Append: p.req.append}
}

// observe reports whether the stream should leave e out. Any change to a
// followed session may change its page (rows, turns, controller), so it marks
// the chat; a notice that names the conversation exists only to make a client
// re-read the chat, so the frame replaces it. A reviewer chat's notices ride
// on the reviewed session with a reviewId: they speak for the reviewer's
// conversation, not the followed chat, so they pass through untouched. A
// notice that the chat's turn settings or options changed also feeds the
// client's options picker, which no frame refreshes, so it marks the chat and
// still goes out.
func (p *chatRowsPusher) observe(e cdc.Event) bool {
	chat, ok := p.chats[domain.SessionID(e.SessionID)]
	if !ok || chat.failed || e.SessionID == "" {
		return false
	}
	var payload struct {
		ConversationID *string `json:"conversationId"`
		ReviewID       *string `json:"reviewId"`
		TurnSettings   bool    `json:"turnSettings"`
	}
	decoded := e.Type == cdc.EventSessionUpdated && json.Unmarshal(e.Payload, &payload) == nil
	if decoded && payload.ReviewID != nil {
		return false
	}
	p.dirty[domain.SessionID(e.SessionID)] = true
	if !decoded || payload.ConversationID == nil || payload.TurnSettings {
		return false
	}
	p.covered = max(p.covered, e.Seq)
	return true
}

func (p *chatRowsPusher) pending() bool { return len(p.dirty) > 0 }

func (p *chatRowsPusher) isRevoked() bool { return p.revoked != nil && p.revoked() }

// flush writes one frame for each marked chat. The last write carries the
// newest seq the frames stand for, so the cursor never runs ahead of a change
// the client has not seen, and never stays behind the notices left out.
func (p *chatRowsPusher) flush(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, sentSeq *int64) error {
	if p.isRevoked() {
		return errChatRowsCredentialRevoked
	}
	var frames [][]byte
	for _, id := range p.order {
		if !p.dirty[id] {
			continue
		}
		delete(p.dirty, id)
		if p.isRevoked() {
			return errChatRowsCredentialRevoked
		}
		frame, err := p.chats[id].next(ctx, p.reader, id, p.req)
		if err != nil {
			return err
		}
		if frame != nil {
			frames = append(frames, frame)
		}
	}
	id := p.covered
	if id <= *sentSeq {
		id = 0
	}
	for i, frame := range frames {
		// A revocation during the reads above, or while an earlier frame was
		// written, keeps the frames not yet started.
		if p.isRevoked() {
			return errChatRowsCredentialRevoked
		}
		var err error
		if i == len(frames)-1 && id > 0 {
			_, err = fmt.Fprintf(w, "id: %d\nevent: chat_rows\ndata: %s\n\n", id, frame) //nolint:gosec // G705: frame is JSON from json.Marshal and holds no newline.
		} else {
			_, err = fmt.Fprintf(w, "event: chat_rows\ndata: %s\n\n", frame) //nolint:gosec // G705: frame is JSON from json.Marshal and holds no newline.
		}
		if err != nil {
			return err
		}
	}
	if len(frames) == 0 && id > 0 {
		// Nothing changed that a client shows, but the notices left out still
		// move the cursor. An id with no data updates Last-Event-ID without
		// dispatching an event.
		if _, err := fmt.Fprintf(w, "id: %d\n\n", id); err != nil { //nolint:gosec // G705: an int64 formatted with %d cannot inject SSE fields.
			return err
		}
	}
	if id > 0 {
		*sentSeq = id
	}
	if len(frames) > 0 || id > 0 {
		flusher.Flush()
	}
	return nil
}

// next reads the chat and returns its frame, or nil when nothing changed.
func (c *chatRowsChat) next(ctx context.Context, reader chatPageReader, id domain.SessionID, req *chatRowsRequest) ([]byte, error) {
	if c.failed {
		return nil, nil
	}
	if !c.synced {
		return c.sync(ctx, reader, id, req, "sync", "")
	}
	tail, err := reader.ReadPage(ctx, id, 0, c.floor, chatRowsTailLimit, req.outputLimit)
	if err != nil {
		return c.fail(ctx, id, err)
	}
	read, err := decodeChatRowsPage(tail)
	if err != nil {
		return nil, err
	}
	if reason := c.needsPage(read, tail); reason != "" {
		return c.sync(ctx, reader, id, req, "page", reason)
	}
	frame := chatRowsFrame{V: chatRowsVersion, SessionID: string(id), Mode: "rows", From: c.floor}
	removed := &chatRowsRemoved{}
	frame.Set, frame.Unset = diffChatEnvelope(c.envelope, read.envelope)
	seen := map[string]bool{}
	for _, row := range read.rows {
		key := row.kind + ":" + row.id
		seen[key] = true
		if before, ok := c.rows[key]; !ok || before.hash != row.hash {
			if patch, ok := chatRowsPatchFor(before.sent, read.raw[key]); ok {
				frame.Patches = append(frame.Patches, patch)
			} else if row.kind == "message" {
				frame.Messages = append(frame.Messages, read.raw[key])
			} else {
				frame.Activities = append(frame.Activities, read.raw[key])
			}
		}
	}
	for key, row := range c.rows {
		if !seen[key] {
			if row.kind == "message" {
				removed.Messages = append(removed.Messages, row.id)
			} else {
				removed.Activities = append(removed.Activities, row.id)
			}
		}
	}
	turnsSeen := map[string]bool{}
	for _, turnID := range read.turnOrder {
		turnsSeen[turnID] = true
		if before, ok := c.turns[turnID]; !ok || before.hash != read.turns[turnID].hash {
			frame.Turns = append(frame.Turns, read.rawTurns[turnID])
		}
	}
	for turnID := range c.turns {
		if !turnsSeen[turnID] {
			removed.Turns = append(removed.Turns, turnID)
		}
	}
	sort.Strings(removed.Messages)
	sort.Strings(removed.Activities)
	sort.Strings(removed.Turns)
	if !removed.empty() {
		frame.Removed = removed
	}
	settles := false
	for _, turnID := range read.turnOrder {
		before, ok := c.turns[turnID]
		if turn := read.turns[turnID]; !chatTurnOpen(turn.state) && (!ok || chatTurnOpen(before.state)) {
			settles = true
		}
	}
	prior := c.rows
	c.adopt(read)
	if req.append {
		c.keepSent(prior, read.raw)
	}
	if len(frame.Set)+len(frame.Unset)+len(frame.Messages)+len(frame.Activities)+len(frame.Patches)+len(frame.Turns) == 0 && frame.Removed == nil {
		c.advanceFloor()
		return nil, nil
	}
	// The digest costs about 12 incompressible bytes, so it checks the points
	// where a missed change would last: a turn settling and rows going away.
	if settles || frame.Removed != nil {
		frame.RowsDigest = c.rowsDigest()
	}
	c.advanceFloor()
	return json.Marshal(frame)
}

// needsPage names a change a row diff cannot carry, mirroring the renderer's
// tail merge refusals.
func (c *chatRowsChat) needsPage(read chatRowsRead, tail controllers.ConversationSnapshotResponse) string {
	switch {
	case read.conversationID != c.conversationID:
		return "conversation_changed"
	case read.activeBranchID != c.activeBranchID:
		return "branch"
	case read.compactedAt != c.compactedAt:
		return "compaction"
	case read.nativeFork != c.nativeFork:
		return "native_fork"
	case tail.AfterSequence != c.floor || tail.HasMoreBefore:
		// The tail did not reach the floor: too many rows above it, or a
		// context reset moved the visible floor past it.
		return "too_large"
	case read.latestSequence < c.latestSequence:
		return "rollback"
	}
	for turnID, turn := range read.turns {
		before, ok := c.turns[turnID]
		if ok && before.rolledBack != turn.rolledBack {
			return "rollback"
		}
		if c.frozenTurns[turnID] && (!ok || before.state != turn.state) {
			return "hidden_turn"
		}
	}
	for key, row := range read.rows {
		if _, ok := c.rows[key]; !ok && row.plan {
			// A plan that spans turns is copied into the newest turn; the copy it
			// replaces may sit below the floor.
			return "plan"
		}
	}
	return ""
}

// sync reads the live page and starts the chat over from it. "sync" sends the
// rows above the floor and every page field; "page" sends the whole page.
func (c *chatRowsChat) sync(ctx context.Context, reader chatPageReader, id domain.SessionID, req *chatRowsRequest, mode, reason string) ([]byte, error) {
	page, err := reader.ReadPage(ctx, id, 0, 0, req.pageSize, req.outputLimit)
	if err != nil {
		return c.fail(ctx, id, err)
	}
	read, err := decodeChatRowsPage(page)
	if err != nil {
		return nil, err
	}
	*c = chatRowsChat{synced: true, frozenTurns: map[string]bool{}}
	c.adopt(read)
	c.floor = 0
	c.advanceFloorFrom(read)
	frame := chatRowsFrame{V: chatRowsVersion, SessionID: string(id), Mode: mode, Reason: reason, From: c.floor}
	if mode == "page" {
		raw, err := json.Marshal(page)
		if err != nil {
			return nil, err
		}
		frame.Page = raw
		frame.From = 0
		if req.append {
			c.keepSent(nil, read.raw)
		}
		return json.Marshal(frame)
	}
	frame.Set = read.envelope
	frame.Oldest = page.OldestSequence
	frame.RowsDigest = c.rowsDigest()
	// A client that already holds these rows says so; it gets the page fields
	// and turns only.
	have, held := req.have[id]
	held = held && have.floor == c.floor && have.digest == frame.RowsDigest
	if req.append && !held {
		c.keepSent(nil, read.raw)
	}
	for _, row := range read.rows {
		if row.sequence > c.floor && !held {
			key := row.kind + ":" + row.id
			if row.kind == "message" {
				frame.Messages = append(frame.Messages, read.raw[key])
			} else {
				frame.Activities = append(frame.Activities, read.raw[key])
			}
		}
	}
	for _, turnID := range read.turnOrder {
		if c.turns[turnID].hash != 0 {
			frame.Turns = append(frame.Turns, read.rawTurns[turnID])
		}
	}
	return json.Marshal(frame)
}

// fail ends the chat on this stream: the client reads it itself from then on.
func (c *chatRowsChat) fail(ctx context.Context, id domain.SessionID, err error) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	c.failed = true
	return json.Marshal(chatRowsFrame{V: chatRowsVersion, SessionID: string(id), Mode: "error", Code: chatRowsErrorCode(err)})
}

// adopt records a read as what the stream has now sent.
func (c *chatRowsChat) adopt(read chatRowsRead) {
	c.conversationID, c.activeBranchID = read.conversationID, read.activeBranchID
	c.compactedAt, c.nativeFork = read.compactedAt, read.nativeFork
	c.latestSequence = read.latestSequence
	c.envelope = read.envelope
	c.rows = read.rows
	c.turns = read.turns
}

// advanceFloor moves the floor up past rows that can no longer change, the way
// remoteConversationFloor does, and stops following them.
func (c *chatRowsChat) advanceFloor() {
	live := map[string]bool{}
	for turnID, turn := range c.turns {
		if turn.state == "queued" || turn.state == "running" {
			live[turnID] = true
		}
	}
	var newest *chatRowsRow
	for _, row := range c.rows {
		if row.turnID != "" && (newest == nil || row.sequence > newest.sequence) {
			r := row
			newest = &r
		}
	}
	if newest != nil {
		live[newest.turnID] = true
	}
	floor := c.latestSequence
	for _, row := range c.rows {
		if row.unsettled || (row.turnID != "" && live[row.turnID]) {
			floor = min(floor, row.sequence-1)
		}
	}
	if floor <= c.floor {
		return
	}
	c.floor = floor
	for key, row := range c.rows {
		if row.sequence <= floor {
			if row.turnID != "" {
				c.frozenTurns[row.turnID] = true
			}
			delete(c.rows, key)
		}
	}
	// A turn none of whose rows the stream still reads leaves the diff; a later
	// read naming it again sends it again.
	held := map[string]bool{}
	for _, row := range c.rows {
		held[row.turnID] = true
	}
	for turnID, turn := range c.turns {
		if !held[turnID] && turn.state != "queued" && turn.state != "running" && c.frozenTurns[turnID] {
			delete(c.turns, turnID)
		}
	}
}

// advanceFloorFrom sets the first floor from a whole page and leaves only the
// rows above it followed.
func (c *chatRowsChat) advanceFloorFrom(read chatRowsRead) {
	c.floor = 0
	all := c.rows
	c.advanceFloor()
	if c.floor == 0 {
		// No row can still change below the first one.
		c.rows = all
	}
	for _, row := range read.rows {
		if row.sequence <= c.floor && row.turnID != "" {
			c.frozenTurns[row.turnID] = true
		}
	}
	// Turns are followed only when a followed row names them or they are open.
	named := map[string]bool{}
	for _, row := range c.rows {
		named[row.turnID] = true
	}
	for turnID, turn := range c.turns {
		if !named[turnID] && turn.state != "queued" && turn.state != "running" {
			delete(c.turns, turnID)
		}
	}
}

func chatTurnOpen(state string) bool { return state == "queued" || state == "running" }

// rowsDigest is the settled tail's digest over the followed rows.
func (c *chatRowsChat) rowsDigest() string {
	rows := make([]chatRowsRow, 0, len(c.rows))
	for _, row := range c.rows {
		rows = append(rows, row)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].sequence < rows[j].sequence })
	hash := fnv.New64a()
	for _, row := range rows {
		_, _ = fmt.Fprintf(hash, "%s:%d:%d;", row.id, row.sequence, row.revision)
	}
	return fmt.Sprintf("%d-%016x", len(rows), hash.Sum64())
}

// chatRowsRead is one page or tail, split into rows, turns and page fields.
type chatRowsRead struct {
	conversationID string
	activeBranchID string
	compactedAt    string
	nativeFork     string
	latestSequence int64
	envelope       map[string]json.RawMessage
	rows           map[string]chatRowsRow
	raw            map[string]json.RawMessage
	turns          map[string]chatRowsTurn
	turnOrder      []string
	rawTurns       map[string]json.RawMessage
}

// chatRowsPageShape are the fields that describe which rows a read covered, not
// the chat: a client keeps its own.
var chatRowsPageShape = map[string]bool{
	"messages": true, "activities": true, "turns": true,
	"oldestSequence": true, "hasMoreBefore": true, "afterSequence": true,
}

func decodeChatRowsPage(page controllers.ConversationSnapshotResponse) (chatRowsRead, error) {
	encoded, err := json.Marshal(page)
	if err != nil {
		return chatRowsRead{}, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		return chatRowsRead{}, err
	}
	read := chatRowsRead{
		conversationID: page.ConversationID,
		activeBranchID: page.ActiveBranchID,
		nativeFork:     strconv.FormatInt(page.NativeForkAvailableAfterSequence, 10),
		latestSequence: page.LatestSequence,
		envelope:       map[string]json.RawMessage{},
		rows:           map[string]chatRowsRow{},
		raw:            map[string]json.RawMessage{},
		turns:          map[string]chatRowsTurn{},
		rawTurns:       map[string]json.RawMessage{},
	}
	if page.CompactedAt != nil {
		read.compactedAt = *page.CompactedAt
	}
	for key, value := range fields {
		if !chatRowsPageShape[key] {
			read.envelope[key] = value
		}
	}
	for _, list := range []string{"messages", "activities"} {
		var items []json.RawMessage
		if err := json.Unmarshal(fields[list], &items); err != nil {
			return chatRowsRead{}, err
		}
		for _, item := range items {
			var row struct {
				Kind         string         `json:"kind"`
				ID           string         `json:"id"`
				TurnID       string         `json:"turnId"`
				Sequence     int64          `json:"sequence"`
				Revision     int64          `json:"revision"`
				Status       string         `json:"status"`
				ActivityKind string         `json:"activityKind"`
				Detail       map[string]any `json:"detail"`
			}
			if err := json.Unmarshal(item, &row); err != nil {
				return chatRowsRead{}, err
			}
			kind := "message"
			if list == "activities" {
				kind = "activity"
			}
			spans, _ := row.Detail["spansTurns"].(bool)
			key := kind + ":" + row.ID
			read.rows[key] = chatRowsRow{
				kind: kind, id: row.ID, turnID: row.TurnID, sequence: row.Sequence, revision: row.Revision,
				unsettled: kind == "activity" && (row.Status == "running" || row.Status == "pending"),
				plan:      kind == "activity" && row.ActivityKind == "plan" && spans,
				hash:      hashBytes(item),
			}
			read.raw[key] = item
		}
	}
	var turns []json.RawMessage
	if err := json.Unmarshal(fields["turns"], &turns); err != nil {
		return chatRowsRead{}, err
	}
	for _, item := range turns {
		var turn struct {
			ID         string `json:"id"`
			State      string `json:"state"`
			RolledBack bool   `json:"rolledBack"`
		}
		if err := json.Unmarshal(item, &turn); err != nil {
			return chatRowsRead{}, err
		}
		read.turns[turn.ID] = chatRowsTurn{state: turn.State, rolledBack: turn.RolledBack, hash: hashBytes(item)}
		read.turnOrder = append(read.turnOrder, turn.ID)
		read.rawTurns[turn.ID] = item
	}
	return read, nil
}

func diffChatEnvelope(before, after map[string]json.RawMessage) (map[string]json.RawMessage, []string) {
	var set map[string]json.RawMessage
	for key, value := range after {
		if old, ok := before[key]; !ok || !bytes.Equal(old, value) {
			if set == nil {
				set = map[string]json.RawMessage{}
			}
			set[key] = value
		}
	}
	var unset []string
	for key := range before {
		if _, ok := after[key]; !ok {
			unset = append(unset, key)
		}
	}
	sort.Strings(unset)
	return set, unset
}

func hashBytes(b []byte) uint64 {
	hash := fnv.New64a()
	_, _ = hash.Write(b)
	// Zero marks "not followed" in sync; a real hash of zero is remapped.
	if sum := hash.Sum64(); sum != 0 {
		return sum
	}
	return 1
}

func chatRowsErrorCode(err error) string {
	var coded interface{ Code() string }
	if errors.As(err, &coded) {
		return coded.Code()
	}
	return "CONVERSATION_READ_FAILED"
}
