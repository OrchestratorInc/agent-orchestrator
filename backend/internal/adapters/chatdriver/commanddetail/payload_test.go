package commanddetail

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestHead(t *testing.T) {
	for _, tt := range []struct {
		text  string
		limit int
		want  string
	}{
		{"abc", 3, "abc"},
		{"abcdef", 2, "ab"},
		{"aéb", 2, "a"},
		{"aéb", 3, "aé"},
	} {
		if got := Head(tt.text, tt.limit); got != tt.want {
			t.Fatalf("Head(%q, %d) = %q, want %q", tt.text, tt.limit, got, tt.want)
		}
	}
}

func TestTailChars(t *testing.T) {
	tests := []struct {
		name  string
		text  string
		limit int
		want  string
		cut   bool
	}{
		{name: "empty", text: "", limit: 3, want: ""},
		{name: "fits", text: "abc", limit: 3, want: "abc"},
		{name: "keeps the end", text: "abcdef", limit: 2, want: "ef", cut: true},
		{name: "counts characters, not bytes", text: "aéé", limit: 2, want: "éé", cut: true},
		{name: "more bytes than the limit but no more characters", text: "éé", limit: 2, want: "éé"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, cut := TailChars(tt.text, tt.limit)
			if got != tt.want || cut != tt.cut {
				t.Fatalf("TailChars(%q, %d) = %q, %v; want %q, %v", tt.text, tt.limit, got, cut, tt.want, tt.cut)
			}
		})
	}
}

func TestTruncatedJSONKeepsSmallPayloads(t *testing.T) {
	raw := json.RawMessage(`{"id":"home"}`)
	if got, ok := TruncatedJSON(raw).(json.RawMessage); !ok || string(got) != string(raw) {
		t.Fatalf("TruncatedJSON = %v, want the payload as it came", got)
	}
}

// A canvas write past the cap keeps which frames it writes, at what size, and
// drops their pages whole.
func TestTruncatedJSONKeepsShortFieldsOfAnOverCapObject(t *testing.T) {
	page := strings.Repeat("<p>x</p>", MaxToolPayloadChars)
	raw, _ := json.Marshal(map[string]any{"frames": []any{
		map[string]any{"id": "home", "title": "Home", "width": 390, "height": 844, "html": page},
		map[string]any{"id": "big", "x": 9007199254740993},
	}})
	kept, ok := TruncatedJSON(raw).(json.RawMessage)
	if !ok || len(kept) > MaxToolPayloadChars {
		t.Fatalf("TruncatedJSON = %v, want the short fields kept under the cap", TruncatedJSON(raw))
	}
	var decoded struct {
		Frames []map[string]json.RawMessage `json:"frames"`
	}
	if err := json.Unmarshal(kept, &decoded); err != nil || len(decoded.Frames) != 2 {
		t.Fatalf("kept %s, want both frames: %v", kept, err)
	}
	if _, stored := decoded.Frames[0]["html"]; stored {
		t.Fatal("a page past the cap was stored")
	}
	for _, want := range []string{`"truncated":true`, `long text fields were not stored`, `"id":"home"`, `"title":"Home"`, `"width":390`, `"height":844`, `"x":9007199254740993`} {
		if !strings.Contains(string(kept), want) {
			t.Fatalf("kept %s, want it to contain %s", kept, want)
		}
	}
}

func TestTruncatedJSONFallsBackToTheStandIn(t *testing.T) {
	stub := func(raw json.RawMessage) bool {
		got, ok := TruncatedJSON(raw).(map[string]any)
		return ok && got["truncated"] == true && got["bytes"] == len(raw) && len(got) == 3
	}
	long := strings.Repeat("x", MaxToolPayloadChars+1)
	list, _ := json.Marshal([]string{long})
	if !stub(list) {
		t.Fatal("a list past the cap was not replaced by the stand-in")
	}
	many := map[string]string{}
	for i := 0; i < MaxToolPayloadChars/8; i++ {
		many[fmt.Sprintf("key-%05d", i)] = "v"
	}
	short, _ := json.Marshal(many)
	if len(short) <= MaxToolPayloadChars || !stub(short) {
		t.Fatalf("an object of %d bytes of short fields was not replaced by the stand-in", len(short))
	}
}
