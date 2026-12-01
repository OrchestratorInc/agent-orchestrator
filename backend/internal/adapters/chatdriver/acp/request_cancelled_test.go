package acp

import (
	"log/slog"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A session/prompt the remote side cancelled (-32800, JSON-RPC "Request
// cancelled") was stopped on purpose: the turn reads as interrupted, with no
// error for the chat to show or for telemetry to report.
func TestPromptRequestCancelledSettlesInterrupted(t *testing.T) {
	for _, tc := range []struct {
		name      string
		err       *acpsdk.RequestError
		wantState domain.TurnState
	}{
		{"remote cancel", &acpsdk.RequestError{Code: -32800, Message: "Request cancelled", Data: map[string]any{"error": "context canceled"}}, domain.TurnStateInterrupted},
		{"other error still fails", &acpsdk.RequestError{Code: -32603, Message: "Internal error"}, domain.TurnStateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{activeTurn: "turn-1", events: make(chan ports.ChatEvent, 16), log: slog.New(slog.DiscardHandler)}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{}, tc.err)
			close(conv.events)
			var completed *ports.ChatEvent
			for event := range conv.events {
				if event.Kind == ports.ChatEventError {
					t.Fatalf("unexpected error event: %v", event.Err)
				}
				if event.Kind == ports.ChatEventTurnCompleted {
					completed = &event
				}
			}
			if completed == nil {
				t.Fatal("missing turn completion")
			}
			if completed.TurnState != tc.wantState {
				t.Fatalf("turn state = %q, want %q", completed.TurnState, tc.wantState)
			}
			if (completed.Err == nil) != (tc.wantState == domain.TurnStateInterrupted) {
				t.Fatalf("turn error = %v for state %q", completed.Err, tc.wantState)
			}
		})
	}
}
