package claudecode

import (
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestDeriveActivityState(t *testing.T) {
	tests := []struct {
		name    string
		event   string
		payload string
		want    domain.ActivityState
		wantOK  bool
	}{
		{"user prompt -> active", "user-prompt-submit", `{}`, domain.ActivityActive, true},
		// The tool-use trio reports active; lifecycle's precedence rule (not
		// this deriver) decides whether it may demote a sticky state.
		{"pre-tool-use -> active", "pre-tool-use", `{"tool_name":"Bash","tool_use_id":"toolu_1"}`, domain.ActivityActive, true},
		{"post-tool-use -> active", "post-tool-use", `{"tool_name":"Bash","tool_use_id":"toolu_1"}`, domain.ActivityActive, true},
		{"post-tool-use-failure -> active", "post-tool-use-failure", `{"tool_name":"Bash","tool_use_id":"toolu_1"}`, domain.ActivityActive, true},
		{"permission-request -> blocked", "permission-request", `{"tool_name":"Bash"}`, domain.ActivityBlocked, true},
		{"stop -> idle", "stop", `{}`, domain.ActivityIdle, true},
		// StopFailure replaces Stop when an API error ends the turn.
		{"stop-failure -> idle", "stop-failure", `{"error":"rate_limit","error_details":"429"}`, domain.ActivityIdle, true},
		{"notification idle_prompt -> idle", "notification", `{"notification_type":"idle_prompt"}`, domain.ActivityIdle, true},
		{"notification permission_prompt -> blocked", "notification", `{"notification_type":"permission_prompt"}`, domain.ActivityBlocked, true},
		{"notification agent_needs_input -> waiting_input", "notification", `{"notification_type":"agent_needs_input"}`, domain.ActivityWaitingInput, true},
		{"notification agent_completed -> idle", "notification", `{"notification_type":"agent_completed"}`, domain.ActivityIdle, true},
		{"notification auth_success -> no signal", "notification", `{"notification_type":"auth_success"}`, "", false},
		{"notification empty type -> no signal", "notification", `{}`, "", false},
		{"notification malformed payload -> no signal", "notification", `not json`, "", false},
		{"session-end logout -> exited", "session-end", `{"reason":"logout"}`, domain.ActivityExited, true},
		{"session-end prompt_input_exit -> exited", "session-end", `{"reason":"prompt_input_exit"}`, domain.ActivityExited, true},
		{"session-end other -> exited", "session-end", `{"reason":"other"}`, domain.ActivityExited, true},
		{"session-end absent reason -> exited", "session-end", `{}`, domain.ActivityExited, true},
		{"session-end clear -> no signal", "session-end", `{"reason":"clear"}`, "", false},
		{"session-end resume -> no signal", "session-end", `{"reason":"resume"}`, "", false},
		{"session-start -> no signal", "session-start", `{}`, "", false},
		{"unknown event -> no signal", "frobnicate", `{}`, "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := DeriveActivityState(tt.event, []byte(tt.payload))
			if got != tt.want || ok != tt.wantOK {
				t.Fatalf("DeriveActivityState(%q, %q) = (%q, %v), want (%q, %v)",
					tt.event, tt.payload, got, ok, tt.want, tt.wantOK)
			}
		})
	}
}

// Claude Code 2.1.358 sends no error_details for a refused request; the limit
// is only in last_assistant_message.
func TestParseStopFailureLimitReadsLastAssistantMessage(t *testing.T) {
	for _, tt := range []struct{ message, reason, reset string }{
		{"API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-24 20:54:16]", "Usage limit (429)", "2026-12-24 20:54:16"},
		{"You've hit your session limit · resets 2pm", "Usage limit reached", "2pm"},
		{"API Error: Request rejected (429) · [1302][Rate limit reached for requests]", "Rate limit (429)", ""},
	} {
		payload, err := json.Marshal(map[string]string{"error": "rate_limit", "last_assistant_message": tt.message})
		if err != nil {
			t.Fatal(err)
		}
		got, ok := ParseStopFailureLimit(payload, nil)
		if !ok || got.Reason != tt.reason || got.ResetText != tt.reset {
			t.Errorf("ParseStopFailureLimit(%q) = %+v, %v; want %q resetting %q", tt.message, got, ok, tt.reason, tt.reset)
		}
	}
}
