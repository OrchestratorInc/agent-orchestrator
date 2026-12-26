package agentexit

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

func TestDeliverPostsOrLeavesANote(t *testing.T) {
	var got Report
	status := http.StatusNoContent
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != Path {
			t.Errorf("%s %s", r.Method, r.URL.Path)
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(status)
	}))
	defer srv.Close()
	dir := t.TempDir()
	runFile := filepath.Join(dir, "running.json")
	if err := runfile.Write(runFile, runfile.Info{PID: os.Getpid(), Port: srv.Listener.Addr().(*net.TCPAddr).Port}); err != nil {
		t.Fatal(err)
	}
	sent := Report{SessionID: "s", LaunchID: "l", ExitCode: 1, Output: "no space left on device\n", At: time.Now().UTC().Round(0)}
	notes := func() (out []Report) {
		Drain(dir, time.Now(), func(r Report) { out = append(out, r) })
		return out
	}
	if err := Deliver(context.Background(), runFile, dir, sent); err != nil || got != sent {
		t.Fatalf("daemon got %+v, %v", got, err)
	}
	if left := notes(); len(left) != 0 {
		t.Fatalf("a delivered report left notes %+v", left)
	}
	// An older daemon has no such route.
	status = http.StatusNotFound
	if err := Deliver(context.Background(), runFile, dir, sent); err != nil {
		t.Fatal(err)
	}
	if left := notes(); len(left) != 1 || left[0] != sent {
		t.Fatalf("notes = %+v, want the report", left)
	}
	if left := notes(); len(left) != 0 {
		t.Fatalf("a note was handed out twice: %+v", left)
	}
	// One process that served several sessions reports each, at the same time.
	other := sent
	other.SessionID = "s2"
	for _, r := range []Report{sent, other} {
		if err := Deliver(context.Background(), runFile, dir, r); err != nil {
			t.Fatal(err)
		}
	}
	unfinished := filepath.Join(notesDir(dir), ".unfinished.json")
	if err := os.WriteFile(unfinished, []byte(`{"sess`), 0o600); err != nil {
		t.Fatal(err)
	}
	if left := notes(); len(left) != 2 || left[0].SessionID == left[1].SessionID {
		t.Fatalf("notes = %+v, want both sessions", left)
	}
	if _, err := os.Stat(unfinished); err != nil {
		t.Fatalf("a note still being written was taken away: %v", err)
	}
	Drain(dir, time.Now().Add(time.Hour), func(r Report) { t.Errorf("an unfinished note was handed out: %+v", r) })
	if _, err := os.Stat(unfinished); err == nil {
		t.Fatal("a note nobody finished was kept")
	}
	if err := Deliver(context.Background(), runFile, filepath.Join(runFile, "not-a-folder"), sent); err == nil {
		t.Fatal("a report nothing took was called delivered")
	}
}

func TestUndeliveredLineSurvivesTheScreen(t *testing.T) {
	want := Report{LaunchID: "launch-1", ExitCode: 3221225773, At: time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)}
	line := Undelivered(want)
	screen := "old " + Undelivered(Report{LaunchID: "launch-0", Signal: 9, At: want.At}) + "\nmore\n" + line[:40] + "\n" + line[40:] + "\n$ "
	if got, ok := ParseUndelivered(screen); !ok || got != want {
		t.Fatalf("parsed %+v %v, want %+v", got, ok, want)
	}
	if _, ok := ParseUndelivered("ao: the agent stopped"); ok {
		t.Fatal("parsed a line that is not one")
	}
}

func TestNewTellsSignalsFromExitCodes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	for script, want := range map[string]Report{
		"exit 7":        {ExitCode: 7},
		"kill -KILL $$": {Signal: 9},
	} {
		err := exec.Command("/bin/sh", "-c", script).Run() //nolint:gosec // fixed scripts.
		if got, ok := New("s", "l", err, ""); !ok || got.ExitCode != want.ExitCode || got.Signal != want.Signal {
			t.Errorf("%s: %+v %v", script, got, ok)
		}
	}
	if _, ok := New("s", "l", nil, ""); ok {
		t.Error("a clean end was reported")
	}
}

func TestTailKeepsTheEnd(t *testing.T) {
	var tail Tail
	_, _ = tail.Write([]byte(strings.Repeat("a", MaxOutput)))
	_, _ = tail.Write([]byte("the end"))
	if got := tail.String(); len(got) != MaxOutput || !strings.HasSuffix(got, "the end") {
		t.Fatalf("tail is %d bytes ending %q", len(got), got[len(got)-10:])
	}
}
