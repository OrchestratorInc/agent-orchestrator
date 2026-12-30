package httpd

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/cdc"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

const chatRowsTestSession = domain.SessionID("chat-1")

// modelChat is a conversation small enough to reason about: turns, and rows
// that belong to them. ReadPage answers like the conversation page: a live page
// of the newest messages, or the rows above a floor.
type modelChat struct {
	mu         sync.Mutex
	conv       string
	branch     string
	compacted  string
	controller string
	nextSeq    int64
	turns      []*modelTurn
	rows       []*modelRow
}

type modelTurn struct {
	id         string
	state      string
	at         int
	rolledBack bool
	// offBranch is a turn the active branch no longer passes through.
	offBranch bool
}

type modelRow struct {
	kind    string
	id      string
	turn    *modelTurn
	seq     int64
	rev     int64
	status  string
	text    string
	deleted bool
}

func (m *modelChat) visible() []*modelRow {
	var rows []*modelRow
	for _, row := range m.rows {
		if !row.turn.rolledBack && !row.turn.offBranch && !row.deleted {
			rows = append(rows, row)
		}
	}
	return rows
}

func (m *modelChat) ReadPage(_ context.Context, session domain.SessionID, _, after, limit, outputLimit int64) (controllers.ConversationSnapshotResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if session != chatRowsTestSession {
		return controllers.ConversationSnapshotResponse{}, fmt.Errorf("no chat %s", session)
	}
	rows := m.visible()
	var picked []*modelRow
	resp := controllers.ConversationSnapshotResponse{
		ConversationID: m.conv, ActiveBranchID: m.branch, SessionID: string(session), Mode: "chat",
		Controller: m.controller, LatestSequence: m.nextSeq,
		Turns: []controllers.ConversationTurnResponse{}, Messages: []controllers.ConversationMessageResponse{}, Activities: []controllers.ConversationActivityResponse{},
	}
	if m.compacted != "" {
		compacted := m.compacted
		resp.CompactedAt = &compacted
	}
	if after > 0 {
		for _, row := range rows {
			if row.seq > after {
				picked = append(picked, row)
			}
		}
		resp.AfterSequence = after
	} else {
		messages := int64(0)
		start := 0
		for i := len(rows) - 1; i >= 0; i-- {
			if rows[i].kind == "message" {
				messages++
			}
			start = i
			if messages == limit {
				break
			}
		}
		if len(rows) > 0 {
			picked = rows[start:]
			resp.HasMoreBefore = start > 0
			resp.OldestSequence = picked[0].seq
		}
	}
	named := map[*modelTurn]bool{}
	for _, row := range picked {
		named[row.turn] = true
		switch row.kind {
		case "message":
			resp.Messages = append(resp.Messages, controllers.ConversationMessageResponse{Kind: "message", ID: row.id, TurnID: row.turn.id, Sequence: row.seq, Revision: row.rev, Role: "assistant", Text: row.text})
		default:
			output := row.text
			if outputLimit > 0 && int64(len(output)) > outputLimit {
				output = output[:outputLimit/2] + "…" + output[len(output)-int(outputLimit/2):]
			}
			resp.Activities = append(resp.Activities, controllers.ConversationActivityResponse{Kind: "activity", ID: row.id, TurnID: row.turn.id, Sequence: row.seq, Revision: row.rev, ActivityKind: "command", Status: row.status, Summary: row.id, Detail: map[string]any{"output": output}})
		}
	}
	for _, turn := range m.turns {
		if turn.offBranch {
			continue
		}
		if named[turn] || turn.state == "queued" || turn.state == "running" || turn.rolledBack {
			resp.Turns = append(resp.Turns, controllers.ConversationTurnResponse{ID: turn.id, State: turn.state, RequestedAt: fmt.Sprintf("2026-12-05T00:%02d:00Z", turn.at), RolledBack: turn.rolledBack})
		}
	}
	return resp, nil
}

// step changes the model the way the chat service would, and reports whether
// the change is one a conversation notice announces.
func (m *modelChat) step(rng *rand.Rand) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	newest := m.turns[len(m.turns)-1]
	add := func(kind, status, text string) {
		m.nextSeq++
		m.rows = append(m.rows, &modelRow{kind: kind, id: fmt.Sprintf("%s-%d", kind, m.nextSeq), turn: newest, seq: m.nextSeq, rev: 1, status: status, text: text})
	}
	var newestRows []*modelRow
	for _, row := range m.rows {
		if row.turn == newest && !row.deleted {
			newestRows = append(newestRows, row)
		}
	}
	switch op := rng.Intn(20); {
	case op < 5 && newest.state == "running":
		add("message", "", "hello")
		return "message", true
	case op < 8 && newest.state == "running":
		add("activity", "running", strings.Repeat("x", rng.Intn(900)))
		return "activity", true
	case op < 12 && len(newestRows) > 0:
		row := newestRows[rng.Intn(len(newestRows))]
		row.rev++
		row.text += strings.Repeat("y", 1+rng.Intn(80))
		if row.kind == "activity" && rng.Intn(3) == 0 {
			row.status = "completed"
		}
		return "update", true
	case op < 13 && newest.state == "running":
		newest.state = "completed"
		for _, row := range newestRows {
			if row.status == "running" {
				row.status = "completed"
				row.rev++
			}
		}
		return "settle", true
	case op < 15 && newest.state != "running":
		turn := &modelTurn{id: fmt.Sprintf("turn-%d", len(m.turns)+1), state: "running", at: len(m.turns) + 1}
		m.turns = append(m.turns, turn)
		newest = turn
		add("message", "", "prompt")
		return "start", true
	case op < 16 && newest.state != "running" && len(m.turns) > 1 && !newest.rolledBack:
		newest.rolledBack = true
		return "rollback", true
	case op < 17:
		states := []string{"ready", "busy", "connecting"}
		m.controller = states[rng.Intn(len(states))]
		return "controller", false
	case op < 18 && rng.Intn(2) == 0 && len(m.turns) > 2:
		// Editing an earlier prompt moves to a branch without that turn.
		m.branch = fmt.Sprintf("branch-%d", rng.Intn(1000))
		m.turns[rng.Intn(len(m.turns)-1)].offBranch = true
		return "branch", true
	case op < 18 && newest.state == "running" && len(newestRows) > 1:
		// A row the newest turn no longer shows, with no turn-level change.
		newestRows[rng.Intn(len(newestRows))].deleted = true
		return "drop", true
	case op < 19 && rng.Intn(4) == 0:
		m.compacted = fmt.Sprintf("2026-12-05T01:%02d:00Z", rng.Intn(60))
		return "compaction", true
	}
	return "", false
}

// chatRowsTestFeed is a CDC source and live feed the test writes to.
type chatRowsTestFeed struct {
	mu   sync.Mutex
	seq  int64
	subs []func(cdc.Event)
}

func (f *chatRowsTestFeed) EventsAfter(context.Context, int64, int) ([]cdc.Event, error) {
	return nil, nil
}

func (f *chatRowsTestFeed) LatestSeq(context.Context) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.seq, nil
}

func (f *chatRowsTestFeed) Subscribe(fn func(cdc.Event)) func() {
	f.mu.Lock()
	f.subs = append(f.subs, fn)
	f.mu.Unlock()
	return func() {}
}

func (f *chatRowsTestFeed) publish(session domain.SessionID, conversation bool) int64 {
	payload := fmt.Sprintf(`{"id":%q,"activity":"active"}`, session)
	if conversation {
		payload = fmt.Sprintf(`{"id":%q,"sessionId":%q,"conversationId":"conv"}`, session, session)
	}
	return f.publishPayload(session, payload)
}

func (f *chatRowsTestFeed) publishPayload(session domain.SessionID, payload string) int64 {
	f.mu.Lock()
	f.seq++
	e := cdc.Event{Seq: f.seq, ProjectID: "p", SessionID: string(session), Type: cdc.EventSessionUpdated, Payload: json.RawMessage(payload)}
	subs := slices.Clone(f.subs)
	f.mu.Unlock()
	for _, fn := range subs {
		fn(e)
	}
	return e.Seq
}

type chatRowsTestFrame struct {
	id    int64
	event string
	data  string
}

func openChatRowsStream(t *testing.T, ts *httptest.Server, query string) (<-chan chatRowsTestFrame, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/events?"+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	frames := make(chan chatRowsTestFrame, 256)
	go func() {
		defer close(frames)
		reader := bufio.NewReader(resp.Body)
		var frame chatRowsTestFrame
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimSuffix(line, "\n")
			switch {
			case line == "":
				if frame.event != "" || frame.data != "" || frame.id != 0 {
					frames <- frame
				}
				frame = chatRowsTestFrame{}
			case strings.HasPrefix(line, "id: "):
				frame.id, _ = strconv.ParseInt(strings.TrimPrefix(line, "id: "), 10, 64)
			case strings.HasPrefix(line, "event: "):
				frame.event = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "data: "):
				frame.data = strings.TrimPrefix(line, "data: ")
			}
		}
	}()
	return frames, func() {
		cancel()
		_ = resp.Body.Close()
	}
}

func nextChatRowsFrame(t *testing.T, frames <-chan chatRowsTestFrame) chatRowsTestFrame {
	t.Helper()
	select {
	case frame, ok := <-frames:
		if !ok {
			t.Fatal("stream ended")
		}
		return frame
	case <-time.After(5 * time.Second):
		t.Fatal("stream stalled")
	}
	return chatRowsTestFrame{}
}

// chatRowsClient applies frames the way the renderer does, on the wire JSON.
type chatRowsClient struct {
	envelope   map[string]json.RawMessage
	messages   map[string]json.RawMessage
	activities map[string]json.RawMessage
	turns      map[string]json.RawMessage
	// sent is every row the stream sent, by kind:id, which patches edit: the
	// renderer's own copy of what the daemon last sent.
	sent    map[string]json.RawMessage
	patches int
}

func newChatRowsClient(t *testing.T, page controllers.ConversationSnapshotResponse) *chatRowsClient {
	t.Helper()
	c := &chatRowsClient{}
	c.reset(t, mustJSON(t, page))
	return c
}

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func (c *chatRowsClient) reset(t *testing.T, raw json.RawMessage) {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	c.envelope, c.messages, c.activities, c.turns = map[string]json.RawMessage{}, map[string]json.RawMessage{}, map[string]json.RawMessage{}, map[string]json.RawMessage{}
	for key, value := range fields {
		if key != "messages" && key != "activities" && key != "turns" {
			c.envelope[key] = value
		}
	}
	c.upsert(t, c.messages, fields["messages"])
	c.upsert(t, c.activities, fields["activities"])
	c.upsert(t, c.turns, fields["turns"])
	c.sent = map[string]json.RawMessage{}
	c.keep(t, "message", fields["messages"])
	c.keep(t, "activity", fields["activities"])
}

// keep records rows the stream sent whole.
func (c *chatRowsClient) keep(t *testing.T, kind string, list json.RawMessage) {
	t.Helper()
	if len(list) == 0 || string(list) == "null" {
		return
	}
	var items []json.RawMessage
	if err := json.Unmarshal(list, &items); err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		var ref chatRowsTestRef
		if err := json.Unmarshal(item, &ref); err != nil {
			t.Fatal(err)
		}
		c.sent[kind+":"+ref.ID] = item
	}
}

func (c *chatRowsClient) clone() *chatRowsClient {
	return &chatRowsClient{
		envelope: maps.Clone(c.envelope), messages: maps.Clone(c.messages), activities: maps.Clone(c.activities),
		turns: maps.Clone(c.turns), sent: maps.Clone(c.sent), patches: c.patches,
	}
}

type chatRowsTestPatch struct {
	Kind   string                     `json:"kind"`
	ID     string                     `json:"id"`
	Append map[string][2]any          `json:"append"`
	Set    map[string]json.RawMessage `json:"set"`
}

// applyChatRowsTestPatch edits the row the stream last sent the way the
// renderer does, refusing a patch that does not fit it.
func applyChatRowsTestPatch(held json.RawMessage, patch chatRowsTestPatch) (json.RawMessage, error) {
	row, err := decodeChatRowsValue(held)
	if err != nil {
		return nil, err
	}
	edit := func(path string, change func(value any) (any, error)) error {
		segments := strings.Split(path, ".")
		node := row
		for i, segment := range segments {
			last := i == len(segments)-1
			switch container := node.(type) {
			case map[string]any:
				if !last {
					node = container[segment]
					continue
				}
				next, err := change(container[segment])
				if err != nil {
					return fmt.Errorf("%s: %w", path, err)
				}
				container[segment] = next
			case []any:
				index, err := strconv.Atoi(segment)
				if err != nil || index < 0 || index >= len(container) {
					return fmt.Errorf("%s: no index %s", path, segment)
				}
				if !last {
					node = container[index]
					continue
				}
				next, err := change(container[index])
				if err != nil {
					return fmt.Errorf("%s: %w", path, err)
				}
				container[index] = next
			default:
				return fmt.Errorf("%s: %s is not in a container", path, segment)
			}
		}
		return nil
	}
	for path, op := range patch.Append {
		at, okAt := op[0].(float64)
		suffix, okSuffix := op[1].(string)
		if !okAt || !okSuffix {
			return nil, fmt.Errorf("%s: append %v", path, op)
		}
		err := edit(path, func(value any) (any, error) {
			text, ok := value.(string)
			if !ok || float64(utf16Len(text)) != at {
				return nil, fmt.Errorf("append at %v to %d code units", at, utf16Len(text))
			}
			return text + suffix, nil
		})
		if err != nil {
			return nil, err
		}
	}
	for path, raw := range patch.Set {
		value, err := decodeChatRowsValue(raw)
		if err != nil {
			return nil, err
		}
		if err := edit(path, func(any) (any, error) { return value, nil }); err != nil {
			return nil, err
		}
	}
	return json.Marshal(row)
}

func (c *chatRowsClient) upsert(t *testing.T, into map[string]json.RawMessage, list json.RawMessage) {
	t.Helper()
	if len(list) == 0 || string(list) == "null" {
		return
	}
	var items []json.RawMessage
	if err := json.Unmarshal(list, &items); err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		var row struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(item, &row); err != nil {
			t.Fatal(err)
		}
		into[row.ID] = item
	}
}

type chatRowsTestRef struct {
	ID       string `json:"id"`
	TurnID   string `json:"turnId"`
	Sequence int64  `json:"sequence"`
	Revision int64  `json:"revision"`
	State    string `json:"state"`
}

func refsOf(t *testing.T, rows map[string]json.RawMessage) []chatRowsTestRef {
	t.Helper()
	var refs []chatRowsTestRef
	for _, raw := range rows {
		var ref chatRowsTestRef
		if err := json.Unmarshal(raw, &ref); err != nil {
			t.Fatal(err)
		}
		refs = append(refs, ref)
	}
	slices.SortFunc(refs, func(a, b chatRowsTestRef) int { return int(a.Sequence - b.Sequence) })
	return refs
}

func (c *chatRowsClient) digestAbove(t *testing.T, from int64) string {
	t.Helper()
	read := chatRowsRead{rows: map[string]chatRowsRow{}}
	chat := &chatRowsChat{rows: read.rows}
	for _, list := range []map[string]json.RawMessage{c.messages, c.activities} {
		for _, ref := range refsOf(t, list) {
			if ref.Sequence > from {
				chat.rows[ref.ID] = chatRowsRow{id: ref.ID, sequence: ref.Sequence, revision: ref.Revision}
			}
		}
	}
	return chat.rowsDigest()
}

func (c *chatRowsClient) apply(t *testing.T, data string) string {
	t.Helper()
	mode, err := c.applyFrame(t, data)
	if err != nil {
		t.Fatal(err)
	}
	return mode
}

func (c *chatRowsClient) applyFrame(t *testing.T, data string) (string, error) {
	t.Helper()
	var frame struct {
		Mode       string                     `json:"mode"`
		From       int64                      `json:"from"`
		Set        map[string]json.RawMessage `json:"set"`
		Unset      []string                   `json:"unset"`
		Messages   json.RawMessage            `json:"messages"`
		Activities json.RawMessage            `json:"activities"`
		Turns      json.RawMessage            `json:"turns"`
		Removed    *chatRowsRemoved           `json:"removed"`
		RowsDigest string                     `json:"rowsDigest"`
		Page       json.RawMessage            `json:"page"`
		Patches    []chatRowsTestPatch        `json:"patches"`
	}
	if err := json.Unmarshal([]byte(data), &frame); err != nil {
		t.Fatal(err)
	}
	if frame.Mode == "page" {
		c.reset(t, frame.Page)
		return frame.Mode, nil
	}
	if frame.Mode == "sync" {
		c.sent = map[string]json.RawMessage{}
	}
	// The daemon stops following a row once it falls to the floor.
	for key, raw := range c.sent {
		var ref chatRowsTestRef
		if err := json.Unmarshal(raw, &ref); err != nil {
			t.Fatal(err)
		}
		if ref.Sequence <= frame.From {
			delete(c.sent, key)
		}
	}
	for key, value := range frame.Set {
		c.envelope[key] = value
	}
	for _, key := range frame.Unset {
		delete(c.envelope, key)
	}
	if frame.Removed != nil {
		for _, id := range frame.Removed.Messages {
			delete(c.messages, id)
		}
		for _, id := range frame.Removed.Activities {
			delete(c.activities, id)
		}
		for _, id := range frame.Removed.Turns {
			delete(c.turns, id)
		}
	}
	if frame.Removed != nil {
		for _, id := range frame.Removed.Messages {
			delete(c.sent, "message:"+id)
		}
		for _, id := range frame.Removed.Activities {
			delete(c.sent, "activity:"+id)
		}
	}
	c.upsert(t, c.messages, frame.Messages)
	c.upsert(t, c.activities, frame.Activities)
	c.upsert(t, c.turns, frame.Turns)
	c.keep(t, "message", frame.Messages)
	c.keep(t, "activity", frame.Activities)
	for _, patch := range frame.Patches {
		key := patch.Kind + ":" + patch.ID
		held, ok := c.sent[key]
		if !ok {
			return "", fmt.Errorf("a patch for %s, which the stream never sent", key)
		}
		row, err := applyChatRowsTestPatch(held, patch)
		if err != nil {
			return "", fmt.Errorf("patch for %s: %w", key, err)
		}
		c.sent[key] = row
		if patch.Kind == "message" {
			c.messages[patch.ID] = row
		} else {
			c.activities[patch.ID] = row
		}
		c.patches++
	}
	if frame.RowsDigest != "" {
		if got := c.digestAbove(t, frame.From); got != frame.RowsDigest {
			t.Fatalf("after a %s frame the client's rows above %d digest to %s, the daemon's to %s", frame.Mode, frame.From, got, frame.RowsDigest)
		}
	}
	return frame.Mode, nil
}

// view is what a reader sees from the oldest row the client holds: each row's
// identity and content, its turn's state, and the controller.
func (c *chatRowsClient) view(t *testing.T) string {
	t.Helper()
	return chatRowsView(t, c.envelope, c.messages, c.activities, c.turns, 0)
}

func chatRowsView(t *testing.T, envelope, messages, activities, turns map[string]json.RawMessage, from int64) string {
	t.Helper()
	turnState := map[string]string{}
	for _, ref := range refsOf(t, turns) {
		turnState[ref.ID] = ref.State
	}
	var b strings.Builder
	fmt.Fprintf(&b, "controller %s conv %s branch %s compacted %s\n", envelope["controller"], envelope["conversationId"], envelope["activeBranchId"], envelope["compactedAt"])
	rows := map[int64]string{}
	var seqs []int64
	for _, list := range []map[string]json.RawMessage{messages, activities} {
		for _, raw := range list {
			var ref chatRowsTestRef
			if err := json.Unmarshal(raw, &ref); err != nil {
				t.Fatal(err)
			}
			if ref.Sequence < from {
				continue
			}
			// A patched row is spelled with its keys in another order.
			value, err := decodeChatRowsValue(raw)
			if err != nil {
				t.Fatal(err)
			}
			rows[ref.Sequence] = fmt.Sprintf("%s turn=%s", mustJSON(t, value), turnState[ref.TurnID])
			seqs = append(seqs, ref.Sequence)
		}
	}
	slices.Sort(seqs)
	for _, seq := range seqs {
		b.WriteString(rows[seq])
		b.WriteByte('\n')
	}
	return b.String()
}

func freshChatRowsView(t *testing.T, model *modelChat, from, outputLimit int64) string {
	t.Helper()
	page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 100000, outputLimit)
	if err != nil {
		t.Fatal(err)
	}
	client := newChatRowsClient(t, page)
	return chatRowsView(t, client.envelope, client.messages, client.activities, client.turns, from)
}

func (c *chatRowsClient) oldest(t *testing.T) int64 {
	t.Helper()
	oldest := int64(1 << 62)
	for _, list := range []map[string]json.RawMessage{c.messages, c.activities} {
		for _, ref := range refsOf(t, list) {
			oldest = min(oldest, ref.Sequence)
		}
	}
	return oldest
}

func newChatRowsModel() *modelChat {
	model := &modelChat{conv: "conv", branch: "root", controller: "ready"}
	// Settled history: a few turns, so the live page does not hold all of it.
	for i := 1; i <= 6; i++ {
		turn := &modelTurn{id: fmt.Sprintf("turn-%d", i), state: "completed", at: i}
		model.turns = append(model.turns, turn)
		for j := 0; j < 4; j++ {
			model.nextSeq++
			kind := "message"
			if j%2 == 1 {
				kind = "activity"
			}
			model.rows = append(model.rows, &modelRow{kind: kind, id: fmt.Sprintf("%s-%d", kind, model.nextSeq), turn: turn, seq: model.nextSeq, rev: 1, status: "completed", text: "settled"})
		}
	}
	return model
}

func chatRowsServer(feed *chatRowsTestFeed, pages chatPageReader) *httptest.Server {
	router := chi.NewRouter()
	(&EventsController{Source: feed, Live: feed, ChatPages: pages}).Register(router)
	return httptest.NewServer(router)
}

// After every change, the client's chat built only from frames equals a fresh
// read of the conversation over the rows it holds, in either page shape: one
// that cuts each output to outputLimit, as desktop's local and remote streams
// ask, and one with no outputLimit, which keeps outputs whole for a client that
// sends none.
func TestChatRowsFramesKeepTheClientEqualToAFreshRead(t *testing.T) {
	for _, shape := range []struct {
		name        string
		outputLimit int64
	}{{"capped", 512}, {"uncapped", 0}} {
		for _, mode := range []string{"whole", "append"} {
			t.Run(shape.name+"/"+mode, func(t *testing.T) {
				const seeds = 40
				patches, ran := 0, 0
				for seed := int64(1); seed <= seeds; seed++ {
					t.Run(fmt.Sprintf("seed-%d", seed), func(t *testing.T) {
						ran++
						patches += checkChatRowsAgainstFreshReads(t, seed, shape.outputLimit, mode == "append")
					})
				}
				if mode == "append" && ran == seeds && patches == 0 {
					t.Fatal("no frame carried a patch")
				}
				if mode == "whole" && patches != 0 {
					t.Fatalf("a stream that did not ask for patches got %d", patches)
				}
				t.Logf("%d patches", patches)
			})
		}
	}
}

func checkChatRowsAgainstFreshReads(t *testing.T, seed, outputLimit int64, appendPatches bool) int {
	t.Helper()
	rng := rand.New(rand.NewSource(seed))
	model := newChatRowsModel()
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, model)
	defer ts.Close()

	page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 6, outputLimit)
	if err != nil {
		t.Fatal(err)
	}
	client := newChatRowsClient(t, page)
	query := "after=latest&chatRows=1&chatSessions=chat-1&chatPageSize=6"
	if outputLimit > 0 {
		query += fmt.Sprintf("&outputLimit=%d", outputLimit)
	}
	if appendPatches {
		query += "&chatAppend=1"
	}
	frames, stop := openChatRowsStream(t, ts, query)
	defer stop()
	// At head the ready frame stands in for the cursor frame, and names the
	// page shape the stream pushes.
	ready := nextChatRowsFrame(t, frames)
	if ready.event != "chat_rows_ready" {
		t.Fatalf("first frame %q, want chat_rows_ready", ready.event)
	}
	var shape chatRowsReady
	if err := json.Unmarshal([]byte(ready.data), &shape); err != nil {
		t.Fatal(err)
	}
	if shape.PageSize != 6 || shape.OutputLimit != outputLimit {
		t.Fatalf("ready frame %s, want page size 6 and output limit %d", ready.data, outputLimit)
	}
	if got := strings.Contains(ready.data, `"append":true`); got != appendPatches {
		t.Fatalf("ready frame %s for a stream that asked for patches: %v", ready.data, appendPatches)
	}
	first := nextChatRowsFrame(t, frames)
	if mode := client.apply(t, first.data); mode != "sync" {
		t.Fatalf("first chat frame %q, want sync", mode)
	}
	var synced struct{ Oldest int64 }
	if err := json.Unmarshal([]byte(first.data), &synced); err != nil || synced.Oldest != page.OldestSequence {
		t.Fatalf("sync oldest = %d (%v), want the page's %d", synced.Oldest, err, page.OldestSequence)
	}
	pages := 0
	for i := 0; i < 120; i++ {
		op, conversation := model.step(rng)
		if op == "" {
			continue
		}
		seq := feed.publish(chatRowsTestSession, conversation)
		// Read until the frame or notice that carries seq.
		for last := int64(0); last < seq; {
			frame := nextChatRowsFrame(t, frames)
			if frame.id > 0 {
				last = frame.id
			}
			switch frame.event {
			case "chat_rows":
				if client.apply(t, frame.data) == "page" {
					pages++
				}
			case "session_updated":
				if conversation {
					t.Fatalf("step %d (%s): the conversation notice the frame replaces was sent", i, op)
				}
			}
		}
		if got, want := client.view(t), freshChatRowsView(t, model, client.oldest(t), outputLimit); got != want {
			t.Fatalf("step %d (%s): client differs from a fresh read\nclient:\n%s\nfresh:\n%s", i, op, got, want)
		}
	}
	t.Logf("%d whole pages, %d patches", pages, client.patches)
	return client.patches
}

func TestChatRowsNeedTheirParameterAndAReader(t *testing.T) {
	feed := &chatRowsTestFeed{}
	cases := map[string]struct {
		pages chatPageReader
		query string
	}{
		"no chatRows":        {newChatRowsModel(), "after=latest&chatSessions=chat-1"},
		"unknown version":    {newChatRowsModel(), "after=latest&chatRows=2&chatSessions=chat-1"},
		"no reader on route": {nil, "after=latest&chatRows=1&chatSessions=chat-1"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			ts := chatRowsServer(feed, tc.pages)
			defer ts.Close()
			frames, stop := openChatRowsStream(t, ts, tc.query)
			defer stop()
			if first := nextChatRowsFrame(t, frames); first.event != "cursor" {
				t.Fatalf("first frame %q, want today's cursor frame", first.event)
			}
		})
	}
}

func TestChatRowsSyncLeavesOutRowsTheClientHolds(t *testing.T) {
	model := newChatRowsModel()
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, model)
	defer ts.Close()
	page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 6, 512)
	if err != nil {
		t.Fatal(err)
	}
	client := newChatRowsClient(t, page)
	read, err := decodeChatRowsPage(page)
	if err != nil {
		t.Fatal(err)
	}
	chat := &chatRowsChat{synced: true, frozenTurns: map[string]bool{}}
	chat.adopt(read)
	chat.advanceFloorFrom(read)

	for _, tc := range []struct {
		name  string
		have  string
		empty bool
	}{
		{"matching", fmt.Sprintf("chat-1~%d~%s", chat.floor, client.digestAbove(t, chat.floor)), true},
		{"stale digest", fmt.Sprintf("chat-1~%d~0-0000000000000000", chat.floor), false},
		{"other floor", fmt.Sprintf("chat-1~%d~%s", chat.floor+1, client.digestAbove(t, chat.floor+1)), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1&chatPageSize=6&outputLimit=512&chatHave="+tc.have)
			defer stop()
			nextChatRowsFrame(t, frames)
			sync := nextChatRowsFrame(t, frames)
			var frame struct {
				Messages []json.RawMessage `json:"messages"`
				Set      map[string]any    `json:"set"`
			}
			if err := json.Unmarshal([]byte(sync.data), &frame); err != nil {
				t.Fatal(err)
			}
			if got := len(frame.Messages) == 0; got != tc.empty {
				t.Fatalf("sync with %s carried %d messages", tc.have, len(frame.Messages))
			}
			if frame.Set["controller"] != "ready" {
				t.Fatalf("sync left out the page fields: %v", frame.Set)
			}
			if got := client.apply(t, sync.data); got != "sync" {
				t.Fatalf("mode %q", got)
			}
		})
	}
}

func TestChatRowsUnreadableChatEndsWithAnError(t *testing.T) {
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, newChatRowsModel())
	defer ts.Close()
	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=missing")
	defer stop()
	nextChatRowsFrame(t, frames)
	frame := nextChatRowsFrame(t, frames)
	if frame.event != "chat_rows" || !strings.Contains(frame.data, `"mode":"error"`) {
		t.Fatalf("got %s %s, want an error frame", frame.event, frame.data)
	}
	// Notices for it flow again, as for any chat the stream does not follow.
	seq := feed.publish("missing", true)
	if got := nextChatRowsFrame(t, frames); got.event != "session_updated" || got.id != seq {
		t.Fatalf("got %s id %d, want the notice %d", got.event, got.id, seq)
	}
}

// A stream that starts at head sends one frame before the chats' rows, the
// ready frame carrying the cursor's id; a resumed stream's ready frame has no
// id, so it never moves the client's cursor.
func TestChatRowsReadyFrameTakesTheCursorFramesPlace(t *testing.T) {
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, newChatRowsModel())
	defer ts.Close()
	seq := feed.publish("other", false)

	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	ready := nextChatRowsFrame(t, frames)
	if ready.event != "chat_rows_ready" || ready.id != seq {
		t.Fatalf("first frame at head %q id %d, want chat_rows_ready id %d", ready.event, ready.id, seq)
	}
	if next := nextChatRowsFrame(t, frames); next.event != "chat_rows" {
		t.Fatalf("second frame at head %q, want the chat's sync and no cursor frame", next.event)
	}
	stop()

	frames, stop = openChatRowsStream(t, ts, fmt.Sprintf("after=%d&chatRows=1&chatSessions=chat-1", seq))
	defer stop()
	if ready := nextChatRowsFrame(t, frames); ready.event != "chat_rows_ready" || ready.id != 0 {
		t.Fatalf("first frame on resume %q id %d, want chat_rows_ready without an id", ready.event, ready.id)
	}
}

// A reviewer chat's notices ride on the reviewed session with a reviewId. They
// speak for the reviewer's conversation, so following the reviewed chat must
// neither swallow them nor read the followed chat for them.
func TestChatRowsLeaveReviewerNoticesAlone(t *testing.T) {
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, newChatRowsModel())
	defer ts.Close()
	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	defer stop()
	if ready := nextChatRowsFrame(t, frames); ready.event != "chat_rows_ready" {
		t.Fatalf("first frame %q, want chat_rows_ready", ready.event)
	}
	if sync := nextChatRowsFrame(t, frames); sync.event != "chat_rows" {
		t.Fatalf("second frame %q, want the chat's sync", sync.event)
	}
	seq := feed.publishPayload("chat-1", `{"id":"chat-1","sessionId":"chat-1","reviewId":"review-1","conversationId":"reviewer-conv"}`)
	if got := nextChatRowsFrame(t, frames); got.event != "session_updated" || got.id != seq {
		t.Fatalf("got %s id %d, want the reviewer notice %d passed through", got.event, got.id, seq)
	}
}

// A turn-settings notice also tells the client to refresh the chat's options
// picker, which no frame does. Following the chat must not swallow it.
func TestChatRowsPassTurnSettingsNoticesThrough(t *testing.T) {
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, newChatRowsModel())
	defer ts.Close()
	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	defer stop()
	if ready := nextChatRowsFrame(t, frames); ready.event != "chat_rows_ready" {
		t.Fatalf("first frame %q, want chat_rows_ready", ready.event)
	}
	if sync := nextChatRowsFrame(t, frames); sync.event != "chat_rows" {
		t.Fatalf("second frame %q, want the chat's sync", sync.event)
	}
	seq := feed.publishPayload("chat-1", `{"id":"chat-1","sessionId":"chat-1","conversationId":"conv-1","turnSettings":true}`)
	for {
		got := nextChatRowsFrame(t, frames)
		if got.event == "chat_rows" {
			continue
		}
		if got.event != "session_updated" || got.id != seq {
			t.Fatalf("got %s id %d, want the turn-settings notice %d passed through", got.event, got.id, seq)
		}
		return
	}
}

// countingChatPages counts the reads it passes to the chat model.
type countingChatPages struct {
	*modelChat
	reads  atomic.Int64
	onRead func()
}

func (c *countingChatPages) ReadPage(ctx context.Context, session domain.SessionID, before, after, limit, outputLimit int64) (controllers.ConversationSnapshotResponse, error) {
	c.reads.Add(1)
	if c.onRead != nil {
		c.onRead()
	}
	return c.modelChat.ReadPage(ctx, session, before, after, limit, outputLimit)
}

// A stream outlives the check that let it in. Once its credential is revoked
// it must stop reading transcripts and end, whatever path carries it.
func TestChatRowsEndOnceTheCredentialIsRevoked(t *testing.T) {
	feed := &chatRowsTestFeed{}
	pages := &countingChatPages{modelChat: newChatRowsModel()}
	var revoked atomic.Bool
	router := chi.NewRouter()
	(&EventsController{Source: feed, Live: feed, ChatPages: pages, CredentialRevoked: func(requestscope.Credential) bool { return revoked.Load() }}).Register(router)
	ts := httptest.NewServer(router)
	defer ts.Close()

	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	defer stop()
	if ready := nextChatRowsFrame(t, frames); ready.event != "chat_rows_ready" {
		t.Fatalf("first frame %q, want chat_rows_ready", ready.event)
	}
	if sync := nextChatRowsFrame(t, frames); sync.event != "chat_rows" {
		t.Fatalf("second frame %q, want the chat's sync", sync.event)
	}
	readsBefore := pages.reads.Load()
	revoked.Store(true)
	feed.publish(chatRowsTestSession, true)
	for {
		select {
		case frame, ok := <-frames:
			if !ok {
				if got := pages.reads.Load(); got != readsBefore {
					t.Fatalf("read the chat %d more times after revocation", got-readsBefore)
				}
				return
			}
			if frame.event == "chat_rows" {
				t.Fatalf("pushed rows after revocation: %s", frame.data)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("stream stayed open after revocation")
		}
	}
}

// A device with view only access may read, so its stream keeps getting rows
// until its own credential is retired.
func TestChatRowsReachAViewOnlyDevice(t *testing.T) {
	feed := &chatRowsTestFeed{}
	pages := newChatRowsModel()
	router := chi.NewRouter()
	(&EventsController{Source: feed, Live: feed, ChatPages: pages}).Register(router)
	state := &authState{}
	state.setAccountHash(mobilebridge.HashPassword("account-token"))
	state.viewOnly.Store(true)
	authed := authMiddleware(state, newLockout(time.Now), nil)(router)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer account-token")
		authed.ServeHTTP(w, r)
	}))
	defer ts.Close()

	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	defer stop()
	for _, want := range []string{"chat_rows_ready", "chat_rows"} {
		if frame := nextChatRowsFrame(t, frames); frame.event != want {
			t.Fatalf("frame %q, want %q", frame.event, want)
		}
	}
	pages.mu.Lock()
	pages.rows[len(pages.rows)-1].text += " more"
	pages.rows[len(pages.rows)-1].rev++
	pages.mu.Unlock()
	feed.publish(chatRowsTestSession, true)
	if frame := nextChatRowsFrame(t, frames); frame.event != "chat_rows" {
		t.Fatalf("frame %q after a change, want its rows", frame.event)
	}

	state.setAccountHash(mobilebridge.HashPassword("replacement"))
	feed.publish(chatRowsTestSession, true)
	select {
	case frame, ok := <-frames:
		if ok {
			t.Fatalf("got %q after the credential was retired", frame.event)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stream stayed open after the credential was retired")
	}
}

// A revocation that lands while the stream reads a chat keeps that read's frame.
func TestChatRowsDropFramesReadAsTheCredentialIsRevoked(t *testing.T) {
	feed := &chatRowsTestFeed{}
	var revoked, armed atomic.Bool
	pages := &countingChatPages{modelChat: newChatRowsModel()}
	pages.onRead = func() {
		if armed.Load() {
			revoked.Store(true)
		}
	}
	router := chi.NewRouter()
	(&EventsController{Source: feed, Live: feed, ChatPages: pages, CredentialRevoked: func(requestscope.Credential) bool { return revoked.Load() }}).Register(router)
	ts := httptest.NewServer(router)
	defer ts.Close()

	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1")
	defer stop()
	nextChatRowsFrame(t, frames)
	if sync := nextChatRowsFrame(t, frames); sync.event != "chat_rows" {
		t.Fatalf("second frame %q, want the chat's sync", sync.event)
	}
	armed.Store(true)
	// A change the stream reads and would push.
	rng := rand.New(rand.NewSource(1))
	for {
		if op, conversation := pages.step(rng); op != "" && conversation {
			break
		}
	}
	feed.publish(chatRowsTestSession, true)
	for {
		select {
		case frame, ok := <-frames:
			if !ok {
				return
			}
			if frame.event == "chat_rows" {
				t.Fatalf("pushed rows read during revocation: %s", frame.data)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("stream stayed open after revocation")
		}
	}
}

// A stream that carries live deltas leaves out the notices the deltas stand
// for, but a chat change next to them still reaches the client as a frame, and
// the stream goes on.
func TestChatRowsAlongsideLiveDeltas(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	model := newChatRowsModel()
	feed := &chatRowsTestFeed{}
	deltas := make(chan domain.ChatDeltaEvent)
	router := chi.NewRouter()
	(&EventsController{
		Source: feed, Live: feed, ChatPages: model,
		ChatDeltas: func() (<-chan domain.ChatDeltaEvent, func()) { return deltas, func() {} },
	}).Register(router)
	ts := httptest.NewServer(router)
	defer ts.Close()

	page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 6, 512)
	if err != nil {
		t.Fatal(err)
	}
	client := newChatRowsClient(t, page)
	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1&chatPageSize=6&outputLimit=512&deltas=1")
	defer stop()
	if ready := nextChatRowsFrame(t, frames); ready.event != "chat_rows_ready" {
		t.Fatalf("first frame %q, want chat_rows_ready", ready.event)
	}
	if mode := client.apply(t, nextChatRowsFrame(t, frames).data); mode != "sync" {
		t.Fatalf("first chat frame %q, want sync", mode)
	}
	for round := 0; round < 20; round++ {
		for {
			if op, conversation := model.step(rng); op != "" && conversation {
				break
			}
		}
		changed := feed.publish(chatRowsTestSession, true)
		delta := feed.publishPayload(chatRowsTestSession, fmt.Sprintf(`{"id":%q,"sessionId":%q,"conversationId":"conv","chatDelta":true}`, chatRowsTestSession, chatRowsTestSession))
		after := feed.publish(chatRowsTestSession, false)
		sawFrame := false
		for last := int64(0); last < after; {
			frame := nextChatRowsFrame(t, frames)
			if frame.id > 0 {
				last = frame.id
			}
			switch frame.event {
			case "chat_rows":
				client.apply(t, frame.data)
				sawFrame = true
			case "session_updated":
				if frame.id == changed || frame.id == delta {
					t.Fatalf("round %d: notice %d was sent", round, frame.id)
				}
			}
		}
		if !sawFrame {
			t.Fatalf("round %d: no chat frame for change %d", round, changed)
		}
		if got, want := client.view(t), freshChatRowsView(t, model, client.oldest(t), 512); got != want {
			t.Fatalf("round %d: client differs from a fresh read\nclient:\n%s\nfresh:\n%s", round, got, want)
		}
	}
}
