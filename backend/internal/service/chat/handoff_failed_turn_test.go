package chat

import (
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A turn the provider rejected (for example a model the account cannot use)
// leaves the session idle. `ao session history` must show that the request
// failed and why, not "no finished turns yet", or the caller resends blind.
func TestChatHandoffTurnsReportAFailedTurnWithItsError(t *testing.T) {
	turns := []domain.ConversationTurn{{
		ID: "t1", State: domain.TurnStateFailed,
		ErrorMessage: "The 'model-x' model is not available for this account.",
	}}
	messages := []domain.ConversationMessage{{
		Sequence: 1, TurnID: "t1", Role: domain.MessageRoleUser,
		Origin: domain.MessageOriginHuman, Text: "set up tests for ops.py",
	}}

	got := chatHandoffTurns(turns, messages, nil)
	if len(got) != 1 {
		t.Fatalf("chatHandoffTurns = %+v, want the failed turn", got)
	}
	if got[0].UserRequest != "set up tests for ops.py" ||
		!got[0].Failed || got[0].ErrorMessage != turns[0].ErrorMessage ||
		!strings.HasPrefix(got[0].AgentResponse, "(turn failed: ") ||
		!strings.Contains(got[0].AgentResponse, "is not available for this account") {
		t.Fatalf("failed turn = %+v", got[0])
	}

	// A rolled-back failure is not history.
	rolled := turns[0]
	var at time.Time
	rolled.RolledBackAt = &at
	if got := chatHandoffTurns([]domain.ConversationTurn{rolled}, messages, nil); len(got) != 0 {
		t.Fatalf("rolled-back failed turn listed: %+v", got)
	}
}
