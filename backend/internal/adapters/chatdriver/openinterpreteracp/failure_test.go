package openinterpreteracp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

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
