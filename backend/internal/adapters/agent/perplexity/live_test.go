package perplexity

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestObserveNativeSessions(t *testing.T) {
	home := t.TempDir()
	t.Setenv(homeEnv, home)
	base := filepath.Join(home, ".perplexity", "computer", "runtime", "prod")
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(base, path)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(base, path), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	terminal := func(id, pane, status, updated string) string {
		return `{"sessionId":"` + id + `","cwd":"/ws","pane":"` + pane + `","status":"` + status + `","updatedAt":` + updated + `}`
	}
	write("sessions/1.json", terminal(firstID, "custom:ao:s-1:l-1", "working", "100"))
	write("sessions/2.json", terminal(firstID, "custom:ao:s-1:l-2", "ready", "200"))
	write("sessions/3.json", terminal(secondID, "custom:ao:s-2:l-1", "waiting", "300"))
	write("sessions/5.json", terminal(secondID, "custom:ao:s-2:l-0", "working", "250"))
	write("sessions/4.json", terminal(secondID, "tmux:%1", "working", "400"))
	write("transcripts/"+firstID+".jsonl", `{"ts":"2026-12-23T10:02:13.7Z","type":"item","item":{"id":"a/user","kind":"user_message","text":"/ao-standing-instructions Fix it","created_at":"2026-12-23T10:02:13.5Z"}}
{"ts":"2026-12-23T10:02:14Z","type":"item","item":{"id":"a/note","kind":"note","markdown":"Looking"}}
{"ts":"2026-12-23T10:02:22Z","type":"item","item":{"id":"a/answer","kind":"answer_markdown","markdown":"Fi"}}
{"ts":"2026-12-23T10:02:23Z","type":"item","item":{"id":"a/answer","kind":"answer_markdown","markdown":"Fixed"}}
{"ts":"2026-12-23T10:02:24Z","type":"item","item":{"id":"b/user","kind":"user_message","text":"","created_at":"2026-12-23T10:02:24Z"}}
{"ts":"2026-12-23T10:09:00Z","type":"item","item":{"id":"a/user","kind":"user_message","text":"/ao-standing-instructions Fix it","created_at":"2026-12-23T10:02:13.5Z"}}
`)
	sessions, ok, err := New().ObserveNativeSessions(context.Background(), "")
	if err != nil || !ok || len(sessions) != 1 {
		t.Fatalf("sessions = %+v, %v, %v", sessions, ok, err)
	}
	got := sessions[0]
	if got.Working || got.AgentSessionID != firstID || got.WorkspacePath != "/ws" || got.SessionID != "s-1" || got.LaunchID != "l-2" {
		t.Fatalf("a killed terminal's leftover status won: %+v", got)
	}
	if len(got.Messages) != 2 || got.Messages[0].Text != "Fix it" || !got.Messages[0].At.Equal(time.Date(2026, 12, 23, 10, 2, 13, 5e8, time.UTC)) ||
		!got.Messages[1].Assistant || got.Messages[1].Text != "Fixed" {
		t.Fatalf("messages = %+v", got.Messages)
	}
}
