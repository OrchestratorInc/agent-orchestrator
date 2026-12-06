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

func TestReadContinuationHandoff(t *testing.T) {
	dir := t.TempDir()

	t.Run("no continued-in", func(t *testing.T) {
		p := filepath.Join(dir, "parent-none.jsonl")
		writeJSONL(t, p,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"hello"}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:22:10.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"hi"}]}}`,
		)
		if _, ok, err := ReadContinuationHandoff(p); err != nil || ok {
			t.Fatalf("ReadContinuationHandoff = (_, %v, %v), want false, nil", ok, err)
		}
	})

	t.Run("active continued-in", func(t *testing.T) {
		p := filepath.Join(dir, "parent-1.jsonl")
		writeJSONL(t, p,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"check user@example.com"}}`,
			`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.274Z","sessionId":"parent-1","continuedInSessionId":"child-1"}`,
		)
		got, ok, err := ReadContinuationHandoff(p)
		if err != nil || !ok {
			t.Fatalf("ReadContinuationHandoff = (%+v, %v, %v), want ok", got, ok, err)
		}
		if got.TargetSessionID != "child-1" || got.TargetPath != filepath.Join(dir, "child-1.jsonl") {
			t.Fatalf("handoff = %+v, want child-1 in %s", got, dir)
		}
		wantAt := time.Date(2026, 12, 5, 15, 22, 30, 274_000_000, time.UTC)
		if !got.At.Equal(wantAt) {
			t.Fatalf("At = %v, want %v", got.At, wantAt)
		}
	})

	t.Run("stale continued-in superseded by later user message", func(t *testing.T) {
		p := filepath.Join(dir, "parent-resumed.jsonl")
		writeJSONL(t, p,
			`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.274Z","sessionId":"parent-resumed","continuedInSessionId":"child-old"}`,
			`{"type":"user","timestamp":"2026-12-05T15:30:00.000Z","message":{"content":"back in original"}}`,
		)
		if _, ok, err := ReadContinuationHandoff(p); err != nil || ok {
			t.Fatalf("stale continued-in should be inactive: ok=%v err=%v", ok, err)
		}
	})

	t.Run("rejects unsafe or self-loop target id", func(t *testing.T) {
		for name, line := range map[string]string{
			"traversal": `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent-bad","continuedInSessionId":"../escape"}`,
			"self-loop": `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent-bad","continuedInSessionId":"parent-bad"}`,
		} {
			t.Run(name, func(t *testing.T) {
				p := filepath.Join(dir, "parent-bad.jsonl")
				writeJSONL(t, p, line)
				if _, ok, err := ReadContinuationHandoff(p); err != nil || ok {
					t.Fatalf("%s: ok=%v err=%v, want false, nil", name, ok, err)
				}
			})
		}
	})
}

func TestFollowContinuationChain(t *testing.T) {
	dir := t.TempDir()
	a := filepath.Join(dir, "sess-a.jsonl")
	b := filepath.Join(dir, "sess-b.jsonl")
	c := filepath.Join(dir, "sess-c.jsonl")
	writeJSONL(t, a, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"sess-a","continuedInSessionId":"sess-b"}`)
	writeJSONL(t, b, `{"type":"continued-in","timestamp":"2026-12-05T15:25:00.000Z","sessionId":"sess-b","continuedInSessionId":"sess-c"}`)
	writeJSONL(t, c, `{"type":"user","timestamp":"2026-12-05T15:25:05.000Z","message":{"content":"continuing"}}`)

	got, ok, err := FollowContinuationChain(a)
	if err != nil || !ok {
		t.Fatalf("FollowContinuationChain = (%+v, %v, %v)", got, ok, err)
	}
	if got.TargetSessionID != "sess-c" || got.TargetPath != c {
		t.Fatalf("chain target = %+v, want sess-c (%s)", got, c)
	}

	// Cycle guard: a 2-cycle (A -> B -> A) distinguishes cycle detection from
	// the even 8-hop limit (without visited tracking, 8 hops would land on A).
	writeJSONL(t, b, `{"type":"continued-in","timestamp":"2026-12-05T15:26:00.000Z","sessionId":"sess-b","continuedInSessionId":"sess-a"}`)
	got, ok, err = FollowContinuationChain(a)
	if err != nil || !ok || got.TargetSessionID != "sess-b" {
		t.Fatalf("cyclic chain = (%+v, %v, %v), want sess-b without looping", got, ok, err)
	}
}

func TestDetectTranscriptContinuationTargetStates(t *testing.T) {
	plugin := New()
	ctx := context.Background()

	t.Run("missing target transcript", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"missing-child"}`)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		if cont.TargetExists || cont.TargetCompleted || !cont.TargetEndTurnAt.IsZero() {
			t.Fatalf("missing target = %+v, want TargetExists=false, TargetCompleted=false", cont)
		}
	})

	t.Run("running target stays active", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		child := filepath.Join(dir, "child.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
		writeJSONL(t, child,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:22:45.000Z","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash"}]}}`,
			`{"type":"user","timestamp":"2026-12-05T15:22:46.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}`,
		)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		if !cont.TargetExists || cont.TargetCompleted || !cont.TargetEndTurnAt.IsZero() {
			t.Fatalf("running target = %+v, want TargetExists=true and not completed", cont)
		}
	})

	t.Run("stop_hook_summary with preventedContinuation stays active", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		child := filepath.Join(dir, "child.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
		writeJSONL(t, child,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:23:00.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"draft"}]}}`,
			`{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-05T15:23:01.000Z","preventedContinuation":true}`,
		)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		if !cont.TargetExists || cont.TargetCompleted || !cont.TargetEndTurnAt.IsZero() {
			t.Fatalf("preventedContinuation = %+v, want still running", cont)
		}
	})

	t.Run("completed target with stop_hook_summary and turn_duration", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		child := filepath.Join(dir, "child.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
		writeJSONL(t, child,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:23:55.000Z","message":{"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"..."}]}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:24:00.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Done for user@example.com."}]}}`,
			`{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-05T15:24:01.000Z","preventedContinuation":false}`,
			`{"type":"system","subtype":"turn_duration","timestamp":"2026-12-05T15:24:01.500Z","durationMs":119000}`,
			`{"type":"last-prompt","sessionId":"child","lastPrompt":"run task"}`,
			`{"type":"ai-title","sessionId":"child","aiTitle":"synthetic"}`,
		)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		wantAt := time.Date(2026, 12, 5, 15, 24, 1, 500_000_000, time.UTC)
		if !cont.TargetExists || !cont.TargetCompleted || cont.TargetInterrupted ||
			!cont.TargetCompletedAt.Equal(wantAt) || cont.TargetFinalReply != "Done for user@example.com." {
			t.Fatalf("completed target = %+v, want completed at %v with reply", cont, wantAt)
		}
	})

	t.Run("interrupted target", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		child := filepath.Join(dir, "child.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
		writeJSONL(t, child,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
			`{"type":"user","timestamp":"2026-12-05T15:24:10.000Z","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
		)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		if !cont.TargetCompleted || !cont.TargetInterrupted {
			t.Fatalf("interrupted target = %+v, want completed+interrupted", cont)
		}
	})

	t.Run("bare assistant end_turn yields provisional TargetEndTurnAt", func(t *testing.T) {
		dir := t.TempDir()
		parent := filepath.Join(dir, "parent.jsonl")
		child := filepath.Join(dir, "child.jsonl")
		writeJSONL(t, parent, `{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"parent","continuedInSessionId":"child"}`)
		writeJSONL(t, child,
			`{"type":"user","timestamp":"2026-12-05T15:22:02.000Z","message":{"content":"run task"}}`,
			`{"type":"assistant","timestamp":"2026-12-05T15:24:00.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Finished quietly."}]}}`,
		)
		cont, ok, err := plugin.DetectTranscriptContinuation(ctx, parent)
		if err != nil || !ok {
			t.Fatalf("DetectTranscriptContinuation = (%+v, %v, %v)", cont, ok, err)
		}
		wantAt := time.Date(2026, 12, 5, 15, 24, 0, 0, time.UTC)
		if !cont.TargetExists || cont.TargetCompleted || !cont.TargetEndTurnAt.Equal(wantAt) || cont.TargetFinalReply != "Finished quietly." {
			t.Fatalf("bare end_turn = %+v, want TargetEndTurnAt=%v and TargetCompleted=false", cont, wantAt)
		}
	})
}
