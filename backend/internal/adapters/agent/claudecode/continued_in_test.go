package claudecode

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeJSONL(t *testing.T, path string, lines ...string) {
	t.Helper()
	var data []byte
	for _, line := range lines {
		data = append(data, line...)
		data = append(data, '\n')
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestReadAndFollowContinuationHandoff(t *testing.T) {
	dir := t.TempDir()

	// No continued-in -> inactive.
	none := filepath.Join(dir, "none.jsonl")
	writeJSONL(t, none, `{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"hello"}}`)
	if _, ok, err := ReadContinuationHandoff(none); err != nil || ok {
		t.Fatalf("no continued-in: ok=%v err=%v", ok, err)
	}

	// Active continued-in -> target + timestamp parsed.
	a := filepath.Join(dir, "sess-a.jsonl")
	b := filepath.Join(dir, "sess-b.jsonl")
	c := filepath.Join(dir, "sess-c.jsonl")
	writeJSONL(t, a,
		`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"check user@example.com"}}`,
		`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.274Z","sessionId":"sess-a","continuedInSessionId":"sess-b"}`,
	)
	got, ok, err := ReadContinuationHandoff(a)
	wantAt := time.Date(2026, 12, 5, 15, 22, 30, 274_000_000, time.UTC)
	if err != nil || !ok || got.TargetSessionID != "sess-b" || got.TargetPath != b || !got.At.Equal(wantAt) {
		t.Fatalf("active handoff = (%+v, %v, %v)", got, ok, err)
	}

	// Chained handoff A -> B -> C.
	writeJSONL(t, b, `{"type":"continued-in","timestamp":"2026-12-05T15:25:00.000Z","sessionId":"sess-b","continuedInSessionId":"sess-c"}`)
	writeJSONL(t, c, `{"type":"user","timestamp":"2026-12-05T15:25:05.000Z","message":{"content":"continuing"}}`)
	if got, ok, err := FollowContinuationChain(a); err != nil || !ok || got.TargetSessionID != "sess-c" {
		t.Fatalf("chain A->B->C = (%+v, %v, %v)", got, ok, err)
	}

	// 2-cycle (A -> B -> A) proves visited-path check stops at B (8 hops would land on A).
	writeJSONL(t, b, `{"type":"continued-in","timestamp":"2026-12-05T15:26:00.000Z","sessionId":"sess-b","continuedInSessionId":"sess-a"}`)
	if got, ok, err := FollowContinuationChain(a); err != nil || !ok || got.TargetSessionID != "sess-b" {
		t.Fatalf("2-cycle = (%+v, %v, %v), want sess-b", got, ok, err)
	}

	// Stale continued-in followed by newer main-turn user record -> inactive.
	resumed := filepath.Join(dir, "resumed.jsonl")
	writeJSONL(t, resumed,
		`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"resumed","continuedInSessionId":"child-old"}`,
		`{"type":"user","timestamp":"2026-12-05T15:30:00.000Z","message":{"content":"resumed"}}`,
	)
	if _, ok, err := ReadContinuationHandoff(resumed); err != nil || ok {
		t.Fatalf("resumed transcript should clear handoff: ok=%v err=%v", ok, err)
	}

	// Unsafe path traversal and self-loop targets are rejected.
	for _, target := range []string{"../escape", "bad"} {
		bad := filepath.Join(dir, "bad.jsonl")
		writeJSONL(t, bad, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"bad","continuedInSessionId":"`+target+`"}`)
		if _, ok, err := ReadContinuationHandoff(bad); err != nil || ok {
			t.Fatalf("unsafe target %q: ok=%v err=%v", target, ok, err)
		}
	}
}

func TestDetectTranscriptContinuationTargetStates(t *testing.T) {
	plugin := New()
	ctx := context.Background()

	cases := []struct {
		name            string
		childLines      []string // nil means child file does not exist
		wantExists      bool
		wantCompleted   bool
		wantInterrupted bool
		wantFinalReply  string
	}{
		{
			name:       "missing target transcript",
			childLines: nil,
		},
		{
			name: "running tool stays active",
			childLines: []string{
				`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
				`{"type":"assistant","timestamp":"2026-12-05T15:22:45.000Z","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash"}]}}`,
				`{"type":"user","timestamp":"2026-12-05T15:22:46.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}`,
			},
			wantExists: true,
		},
		{
			name: "preventedContinuation stays active",
			childLines: []string{
				`{"type":"assistant","timestamp":"2026-12-05T15:23:00.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"draft"}]}}`,
				`{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-05T15:23:01.000Z","preventedContinuation":true}`,
			},
			wantExists: true,
		},
		{
			name: "stop_hook_summary + turn_duration + bookkeeping completes with reply",
			childLines: []string{
				`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
				`{"type":"assistant","timestamp":"2026-12-05T15:24:00.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Done for user@example.com."}]}}`,
				`{"type":"assistant","timestamp":"2026-12-05T15:24:00.200Z","message":{"content":[{"type":"thinking","thinking":"wrap up"}]}}`,
				`{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-05T15:24:01.000Z","preventedContinuation":false}`,
				`{"type":"system","subtype":"turn_duration","timestamp":"2026-12-05T15:24:01.500Z","durationMs":119000}`,
				`{"type":"last-prompt","sessionId":"child","lastPrompt":"run task"}`,
			},
			wantExists:     true,
			wantCompleted:  true,
			wantFinalReply: "Done for user@example.com.",
		},
		{
			name: "Esc interrupt completes as interrupted without reply",
			childLines: []string{
				`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
				`{"type":"user","timestamp":"2026-12-05T15:24:10.000Z","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
			},
			wantExists:      true,
			wantCompleted:   true,
			wantInterrupted: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			parent := filepath.Join(dir, "parent.jsonl")
			writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
			if tc.childLines != nil {
				writeJSONL(t, filepath.Join(dir, "child.jsonl"), tc.childLines...)
			}
			cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
			if err != nil || !ok {
				t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
			}
			if cont.TargetExists != tc.wantExists || cont.TargetCompleted != tc.wantCompleted || cont.TargetInterrupted != tc.wantInterrupted || cont.FinalAssistantMessage != tc.wantFinalReply {
				t.Fatalf("got %+v, want exists=%v completed=%v interrupted=%v reply=%q", cont, tc.wantExists, tc.wantCompleted, tc.wantInterrupted, tc.wantFinalReply)
			}
		})
	}
}
