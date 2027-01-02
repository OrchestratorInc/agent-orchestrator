package openinterpreteracp

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// Open Interpreter's ACP server ends a failed turn like a good one, so only its record tells them apart.
func TestPromptFailureComesFromTheNativeRecord(t *testing.T) {
	const (
		started   = `{"type":"event_msg","payload":{"type":"task_started","turn_id":"t"}}`
		aborted   = `{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t","reason":"interrupted"}}`
		completed = `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"t","last_agent_message":"hi"}}`
		failed    = `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"t","error":{"message":"unexpected status 401 Unauthorized"}}}`
		rejected  = `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"t","error":{"message":"{\"type\":\"error\",\"error\":{\"message\":\"effort is not supported\"}}"}}}`
	)
	for _, tt := range []struct {
		name     string
		record   []string
		answered bool
		stop     acpsdk.StopReason
		want     string
	}{
		{name: "failed without a reply", record: []string{started, failed}, want: "401 Unauthorized"},
		{name: "failed after a partial reply", record: []string{started, rejected}, answered: true, want: "effort is not supported"},
		{name: "completed", record: []string{started, completed}, answered: true},
		{name: "completed without output", record: []string{started, completed}},
		{name: "earlier failure, good turn now", record: []string{started, failed, started, completed}, answered: true},
		{name: "no record and no reply", want: "returned no response"},
		{name: "no record but a reply", answered: true},
		{name: "aborted", record: []string{started, failed, started, aborted}},
		{name: "cancelled", record: []string{started, failed}, stop: acpsdk.StopReasonCancelled},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			home := t.TempDir()
			homes := &nativeHomes{}
			if _, _, err := launch(homes)(t.Context(), acpdriver.LaunchConfig{Env: map[string]string{"INTERPRETER_HOME": home}}); err != nil {
				t.Fatal(err)
			}
			if tt.record != nil {
				day := filepath.Join(home, "sessions", "2026", "12", "27")
				if err := os.MkdirAll(day, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(day, "rollout-2026-12-27T00-00-00-thread-1.jsonl"), []byte(strings.Join(tt.record, "\n")+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tt.stop == "" {
				tt.stop = acpsdk.StopReasonEndTurn
			}
			err := homes.promptFailure("thread-1", acpsdk.PromptResponse{StopReason: tt.stop}, tt.answered)
			if (err != nil) != (tt.want != "") || (err != nil && !strings.Contains(err.Error(), tt.want)) {
				t.Fatalf("failure = %v, want %q", err, tt.want)
			}
		})
	}
}

func TestPromptFailureReadsTheRecordWrittenLast(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	homes := &nativeHomes{}
	for i, line := range []string{
		`{"type":"event_msg","payload":{"type":"task_complete","error":{"message":"old failure"}}}`,
		`{"type":"event_msg","payload":{"type":"task_complete"}}`,
	} {
		home := filepath.Join(t.TempDir(), "[profile]")
		record := filepath.Join(home, "sessions", "2026", "12", "27", "rollout-2026-12-27T00-00-00-thread-1.jsonl")
		if err := os.MkdirAll(filepath.Dir(record), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(record, []byte(line+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		written := time.Now().Add(time.Duration(i-2) * time.Hour)
		if err := os.Chtimes(record, written, written); err != nil {
			t.Fatal(err)
		}
		homes.add(map[string]string{"INTERPRETER_HOME": home})
		if err := homes.promptFailure("thread-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, true); (err != nil) != (i == 0) {
			t.Fatalf("after %d records, failure = %v", i+1, err)
		}
	}
}

func TestPromptFailureWaitsForTheCurrentTurn(t *testing.T) {
	const (
		failed    = `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"%s","error":{"message":"refused"}}}` + "\n"
		completed = `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"%s"}}` + "\n"
	)
	for name, turns := range map[string][2]string{"good after failed": {failed, completed}, "failed after good": {completed, failed}} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			home := t.TempDir()
			homes := &nativeHomes{}
			homes.add(map[string]string{"INTERPRETER_HOME": home})
			day := filepath.Join(home, "sessions", "2026", "12", "27")
			if err := os.MkdirAll(day, 0o700); err != nil {
				t.Fatal(err)
			}
			record, err := os.Create(filepath.Join(day, "rollout-2026-12-27T00-00-00-thread-1.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = record.Close() }()
			for i, turn := range turns {
				written := make(chan error, 1)
				write := func() {
					_, err := fmt.Fprintf(record, turn, fmt.Sprintf("turn-%d", i))
					written <- err
				}
				if i == 0 {
					write()
				} else {
					time.AfterFunc(100*time.Millisecond, write)
				}
				got := homes.promptFailure("thread-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, true)
				if err := <-written; err != nil {
					t.Fatal(err)
				}
				if (got != nil) != (turn == failed) {
					t.Fatalf("turn %d failure = %v", i, got)
				}
				if settled := homes.settledTurn("thread-1"); settled != fmt.Sprintf("turn-%d", i) {
					t.Fatalf("turn %d was settled from %q", i, settled)
				}
			}
		})
	}
}
