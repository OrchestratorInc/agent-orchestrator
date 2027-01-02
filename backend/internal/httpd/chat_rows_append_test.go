package httpd

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestChatRowsPatchForSaysOnlyWhatChanged(t *testing.T) {
	long := strings.Repeat("a", 400)
	for _, tc := range []struct {
		name, sent, next string
		want             string // "" means the row goes whole
	}{
		{
			name: "top-level append and scalars",
			sent: `{"kind":"message","id":"m","revision":1,"streaming":true,"text":"` + long + `"}`,
			next: `{"kind":"message","id":"m","revision":2,"streaming":false,"text":"` + long + `bc"}`,
			want: `{"kind":"message","id":"m","append":{"text":[400,"bc"]},"set":{"revision":2,"streaming":false}}`,
		},
		{
			name: "nested append",
			sent: `{"kind":"message","id":"m","content":[{"type":"text","text":"` + long + `"}]}`,
			next: `{"kind":"message","id":"m","content":[{"type":"text","text":"` + long + `!"}]}`,
			want: `{"kind":"message","id":"m","append":{"content.0.text":[400,"!"]}}`,
		},
		{
			name: "offset counts UTF-16 code units",
			sent: `{"kind":"activity","id":"a","detail":{"output":"é😀` + long + `"}}`,
			next: `{"kind":"activity","id":"a","detail":{"output":"é😀` + long + `x"}}`,
			want: `{"kind":"activity","id":"a","append":{"detail.output":[403,"x"]}}`,
		},
		{
			name: "a new key is set",
			sent: `{"kind":"activity","id":"a","status":"running","detail":{"output":"` + long + `"}}`,
			next: `{"kind":"activity","id":"a","status":"completed","detail":{"exitCode":0,"output":"` + long + `"}}`,
			want: `{"kind":"activity","id":"a","set":{"detail.exitCode":0,"status":"completed"}}`,
		},
		{
			name: "a rewritten string is set",
			sent: `{"kind":"activity","id":"a","summary":"x","detail":{"output":"` + long + `"}}`,
			next: `{"kind":"activity","id":"a","summary":"y","detail":{"output":"` + long + `"}}`,
			want: `{"kind":"activity","id":"a","set":{"summary":"y"}}`,
		},
		{
			name: "a removed key sends the row",
			sent: `{"kind":"activity","id":"a","detail":{"exitCode":1,"output":"` + long + `"}}`,
			next: `{"kind":"activity","id":"a","detail":{"output":"` + long + `"}}`,
		},
		{
			name: "a key a path cannot spell sends the row",
			sent: `{"kind":"activity","id":"a","detail":{"a.b":"` + long + `"}}`,
			next: `{"kind":"activity","id":"a","detail":{"a.b":"` + long + `c"}}`,
		},
		{
			name: "a patch no smaller than the row sends the row",
			sent: `{"kind":"message","id":"m","text":"a"}`,
			next: `{"kind":"message","id":"m","text":"b"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := chatRowsPatchFor(json.RawMessage(tc.sent), json.RawMessage(tc.next))
			if tc.want == "" {
				if ok {
					t.Fatalf("got patch %s, want the whole row", got)
				}
				return
			}
			if !ok || string(got) != tc.want {
				t.Fatalf("got %s (%v), want %s", got, ok, tc.want)
			}
			// The test client's patch gives back the row.
			var patch chatRowsTestPatch
			if err := json.Unmarshal(got, &patch); err != nil {
				t.Fatal(err)
			}
			row, err := applyChatRowsTestPatch(json.RawMessage(tc.sent), patch)
			if err != nil {
				t.Fatal(err)
			}
			want, _ := decodeChatRowsValue(json.RawMessage(tc.next))
			if string(row) != string(mustJSON(t, want)) {
				t.Fatalf("patched row %s, want %s", row, tc.next)
			}
		})
	}
	if _, ok := chatRowsPatchFor(nil, json.RawMessage(`{"kind":"message","id":"m","text":"`+long+`"}`)); ok {
		t.Fatal("a row the stream never sent was patched")
	}
}

func TestChatRowsKeepSentStaysWithinTheChatBudget(t *testing.T) {
	big := json.RawMessage(`"` + strings.Repeat("x", chatRowsAppendChatBytes/3) + `"`)
	huge := json.RawMessage(`"` + strings.Repeat("x", chatRowsAppendRowBytes) + `"`)
	chat := &chatRowsChat{rows: map[string]chatRowsRow{}}
	raw := map[string]json.RawMessage{}
	for seq := int64(1); seq <= 5; seq++ {
		key := fmt.Sprintf("message:%d", seq)
		chat.rows[key] = chatRowsRow{sequence: seq, hash: uint64(seq)}
		raw[key] = big
	}
	chat.rows["message:6"] = chatRowsRow{sequence: 6, hash: 6}
	raw["message:6"] = huge
	chat.keepSent(nil, raw)
	for seq, want := range map[int64]bool{6: false, 5: true, 4: true, 3: false, 2: false, 1: false} {
		if got := chat.rows[fmt.Sprintf("message:%d", seq)].sent != nil; got != want {
			t.Errorf("row %d kept=%v, want %v", seq, got, want)
		}
	}
	// A row that did not change keeps the copy the client already holds.
	prior := chat.rows
	chat.rows = map[string]chatRowsRow{"message:5": {sequence: 5, hash: 5}, "message:1": {sequence: 1, hash: 1}}
	chat.keepSent(prior, map[string]json.RawMessage{"message:5": json.RawMessage(`"new"`), "message:1": json.RawMessage(`"new"`)})
	if got := string(chat.rows["message:5"].sent); got != string(big) {
		t.Errorf("an unchanged row's copy became %.20s", got)
	}
	if chat.rows["message:1"].sent != nil {
		t.Error("an unchanged row the client was never sent got a copy")
	}
}

// liveChatRowsModel is a chat with a running turn and its streaming reply.
func liveChatRowsModel() (*modelChat, *modelRow) {
	model := newChatRowsModel()
	turn := &modelTurn{id: "turn-7", state: "running", at: 7}
	model.turns = append(model.turns, turn)
	model.nextSeq++
	row := &modelRow{kind: "message", id: "message-live", turn: turn, seq: model.nextSeq, rev: 1, text: "hello"}
	model.rows = append(model.rows, row)
	return model, row
}

// A patch that does not fit what the client holds is caught: a wrong length by
// the patch itself, a wrong suffix by the comparison with a fresh read.
func TestChatRowsPatchMutationsAreCaught(t *testing.T) {
	model, row := liveChatRowsModel()
	feed := &chatRowsTestFeed{}
	ts := chatRowsServer(feed, model)
	defer ts.Close()
	page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 6, 512)
	if err != nil {
		t.Fatal(err)
	}
	client := newChatRowsClient(t, page)
	frames, stop := openChatRowsStream(t, ts, "after=latest&chatRows=1&chatSessions=chat-1&chatPageSize=6&outputLimit=512&chatAppend=1")
	defer stop()
	nextChatRowsFrame(t, frames)
	client.apply(t, nextChatRowsFrame(t, frames).data)

	var data string
	for i := 0; i < 3; i++ {
		model.mu.Lock()
		row.text += strings.Repeat(" more words", 10)
		row.rev++
		model.mu.Unlock()
		feed.publish(chatRowsTestSession, true)
		data = nextChatRowsFrame(t, frames).data
		if i < 2 {
			client.apply(t, data)
		}
	}
	var frame map[string]any
	if err := json.Unmarshal([]byte(data), &frame); err != nil {
		t.Fatal(err)
	}
	patches, _ := frame["patches"].([]any)
	if len(patches) != 1 || frame["messages"] != nil {
		t.Fatalf("a streaming reply's frame %s, want one patch and no whole row", data)
	}
	mutate := func(change func(op []any)) string {
		var copied map[string]any
		_ = json.Unmarshal([]byte(data), &copied)
		patch := copied["patches"].([]any)[0].(map[string]any)
		change(patch["append"].(map[string]any)["text"].([]any))
		return string(mustJSON(t, copied))
	}
	fresh := freshChatRowsView(t, model, client.oldest(t), 512)

	good := client.clone()
	good.apply(t, data)
	if got := good.view(t); got != fresh {
		t.Fatalf("the patch left the client unlike a fresh read\nclient:\n%s\nfresh:\n%s", got, fresh)
	}
	for name, change := range map[string]func(op []any){
		"offset ahead":  func(op []any) { op[0] = op[0].(float64) + 1 },
		"offset behind": func(op []any) { op[0] = op[0].(float64) - 1 },
	} {
		if _, err := client.clone().applyFrame(t, mutate(change)); err == nil {
			t.Errorf("%s: the client applied a patch at the wrong length", name)
		}
	}
	for name, change := range map[string]func(op []any){
		"suffix changed":   func(op []any) { op[1] = strings.ToUpper(op[1].(string)) },
		"suffix shortened": func(op []any) { op[1] = op[1].(string)[1:] },
	} {
		mutated := client.clone()
		if _, err := mutated.applyFrame(t, mutate(change)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if mutated.view(t) == fresh {
			t.Errorf("%s: a wrong suffix went unnoticed", name)
		}
	}
	// A patch for a row the stream never sent is refused too.
	stranger := client.clone()
	delete(stranger.sent, "message:message-live")
	if _, err := stranger.applyFrame(t, data); err == nil {
		t.Error("the client patched a row it was never sent")
	}
}

// A 100 KB reply streamed in 500 chunks: whole rows cost the square of its
// length, patches its length.
func TestChatRowsLongReplyCostsItsLength(t *testing.T) {
	const chunks = 500
	chunk := strings.Repeat("streamed text ", 14) + "é😀 " // 200 bytes
	stream := func(appendRows bool) (total, largest int) {
		model, row := liveChatRowsModel()
		row.text = ""
		req := &chatRowsRequest{sessions: []domain.SessionID{chatRowsTestSession}, pageSize: 6, outputLimit: 512, append: appendRows}
		page, err := model.ReadPage(context.Background(), chatRowsTestSession, 0, 0, 6, 512)
		if err != nil {
			t.Fatal(err)
		}
		client := newChatRowsClient(t, page)
		chat := &chatRowsChat{}
		next := func() []byte {
			frame, err := chat.next(context.Background(), model, chatRowsTestSession, req)
			if err != nil || frame == nil {
				t.Fatalf("frame %s, %v", frame, err)
			}
			client.apply(t, string(frame))
			return frame
		}
		next()
		for i := 0; i < chunks; i++ {
			row.text += chunk
			row.rev++
			frame := next()
			total += len(frame)
			largest = max(largest, len(frame))
		}
		if got, want := client.view(t), freshChatRowsView(t, model, client.oldest(t), 512); got != want {
			t.Fatalf("append=%v: the client differs from a fresh read", appendRows)
		}
		if appendRows && client.patches != chunks {
			t.Fatalf("%d of %d frames were patches", client.patches, chunks)
		}
		return total, largest
	}
	wholeTotal, wholeLargest := stream(false)
	patchTotal, patchLargest := stream(true)
	size := chunks * len(chunk)
	t.Logf("%d KB reply in %d chunks: whole rows %d bytes (largest frame %d), patches %d bytes (largest frame %d)",
		size/1000, chunks, wholeTotal, wholeLargest, patchTotal, patchLargest)
	if patchTotal > 2*size || patchLargest > 2*len(chunk)+200 {
		t.Fatalf("patches cost %d bytes, largest frame %d: not linear in a %d byte reply", patchTotal, patchLargest, size)
	}
	if wholeTotal < 100*size {
		t.Fatalf("whole rows cost only %d bytes", wholeTotal)
	}
}
