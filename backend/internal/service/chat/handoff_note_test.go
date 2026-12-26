package chat

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestChatHandoffTurnsCreditEachProviderAndKeepRequestsSentThroughAO(t *testing.T) {
	marker := func(sequence int64, source, target domain.AgentHarness, branch string) domain.ConversationActivity {
		detail, err := json.Marshal(providerSwitchActivityDetail{
			Event: "provider_switch", SourceHarness: source, TargetHarness: target, BranchID: branch,
		})
		if err != nil {
			t.Fatal(err)
		}
		return domain.ConversationActivity{Sequence: sequence, Kind: domain.ActivityKindSystem, Detail: detail}
	}
	message := func(sequence int64, turn string, role domain.MessageRole, origin domain.MessageOrigin, text string) domain.ConversationMessage {
		return domain.ConversationMessage{Sequence: sequence, TurnID: turn, Role: role, Origin: origin, Text: text}
	}
	turns := []domain.ConversationTurn{
		{ID: "t1", BranchID: "root", State: domain.TurnStateCompleted},
		{ID: "t2", BranchID: "b-claude", State: domain.TurnStateCompleted},
		{ID: "t3", BranchID: "b-claude", State: domain.TurnStateCompleted},
		{ID: "t4", BranchID: "b-kimchi", State: domain.TurnStateCompleted},
		// An edit's branch has no marker of its own.
		{ID: "t5", BranchID: "b-edited", State: domain.TurnStateCompleted},
	}
	messages := []domain.ConversationMessage{
		message(1, "t1", domain.MessageRoleUser, domain.MessageOriginHuman, "typed in the app"),
		message(2, "t1", domain.MessageRoleAssistant, domain.MessageOriginProvider, "codex answered"),
		message(4, "t2", domain.MessageRoleUser, domain.MessageOriginAutomation, "sent with ao send"),
		message(5, "t2", domain.MessageRoleAssistant, domain.MessageOriginProvider, "claude answered"),
		message(6, "t3", domain.MessageRoleUser, domain.MessageOriginDaemon, "review batch from the daemon"),
		message(7, "t3", domain.MessageRoleAssistant, domain.MessageOriginProvider, "claude handled the review"),
		message(9, "t4", domain.MessageRoleUser, domain.MessageOriginHuman, "typed after the second switch"),
		message(10, "t4", domain.MessageRoleAssistant, domain.MessageOriginProvider, "kimchi answered"),
		message(11, "t5", domain.MessageRoleUser, domain.MessageOriginHuman, "an edited message"),
		message(12, "t5", domain.MessageRoleAssistant, domain.MessageOriginProvider, "kimchi answered the edit"),
	}
	activities := []domain.ConversationActivity{
		{Sequence: 2, Kind: domain.ActivityKindSystem, Detail: []byte(`{"event":"something_else"}`)},
		marker(3, domain.HarnessCodex, domain.HarnessClaudeCode, "b-claude"),
		marker(8, domain.HarnessClaudeCode, domain.HarnessKimchi, "b-kimchi"),
	}

	got := chatHandoffTurns(turns, messages, activities)
	want := []domain.HandoffTurn{
		{UserRequest: "typed in the app", AgentResponse: "codex answered", Harness: domain.HarnessCodex},
		{UserRequest: "sent with ao send", AgentResponse: "claude answered", Harness: domain.HarnessClaudeCode},
		{UserRequest: "typed after the second switch", AgentResponse: "kimchi answered", Harness: domain.HarnessKimchi},
		{UserRequest: "an edited message", AgentResponse: "kimchi answered the edit", Harness: domain.HarnessKimchi},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("chatHandoffTurns =\n%+v\nwant\n%+v", got, want)
	}

	// A conversation that never switched cannot say who answered.
	unswitched := chatHandoffTurns(turns[:1], messages[:2], nil)
	if len(unswitched) != 1 || unswitched[0].Harness != "" {
		t.Fatalf("unswitched turns = %+v, want one uncredited turn", unswitched)
	}
}

// A turn stopped before it finished keeps its request, marked unfinished, so an
// agent switched in afterwards can pick it up; withdrawn and live turns, and
// queued messages Stop swept before they were sent, stay out.
func TestChatHandoffTurnsKeepUnfinishedTurns(t *testing.T) {
	message := func(sequence int64, turn string, role domain.MessageRole, text string) domain.ConversationMessage {
		origin := domain.MessageOriginProvider
		if role == domain.MessageRoleUser {
			origin = domain.MessageOriginHuman
		}
		return domain.ConversationMessage{Sequence: sequence, TurnID: turn, Role: role, Origin: origin, Text: text}
	}
	started := time.Unix(1_700_000_000, 0)
	turns := []domain.ConversationTurn{
		{ID: "done", State: domain.TurnStateCompleted},
		{ID: "stopped", State: domain.TurnStateInterrupted, StartedAt: &started},
		{ID: "swept", State: domain.TurnStateInterrupted},
		{ID: "failed", State: domain.TurnStateFailed},
		{ID: "recovered-answered", State: domain.TurnStateRecovered},
		{ID: "recovered-silent", State: domain.TurnStateRecovered},
		{ID: "withdrawn", State: domain.TurnStateCancelled},
		{ID: "live", State: domain.TurnStateRunning},
	}
	messages := []domain.ConversationMessage{
		message(1, "done", domain.MessageRoleUser, "lighter fonts"),
		message(2, "done", domain.MessageRoleAssistant, "done"),
		message(3, "stopped", domain.MessageRoleUser, "copy the colorful fade-in"),
		message(4, "stopped", domain.MessageRoleAssistant, "I'll inspect the intro first."),
		message(5, "failed", domain.MessageRoleUser, "restart the server"),
		message(8, "swept", domain.MessageRoleUser, "queued behind the stopped turn"),
		message(9, "recovered-answered", domain.MessageRoleUser, "check the logs"),
		message(10, "recovered-answered", domain.MessageRoleAssistant, "logs are clean"),
		message(11, "recovered-silent", domain.MessageRoleUser, "push the branch"),
		message(6, "withdrawn", domain.MessageRoleUser, "never sent"),
		message(7, "live", domain.MessageRoleUser, "still running"),
	}
	got := chatHandoffTurns(turns, messages, nil)
	want := []domain.HandoffTurn{
		{UserRequest: "lighter fonts", AgentResponse: "done"},
		{UserRequest: "copy the colorful fade-in", AgentResponse: "I'll inspect the intro first.", Unfinished: true},
		{UserRequest: "restart the server", Unfinished: true, Failed: true},
		{UserRequest: "check the logs", AgentResponse: "logs are clean"},
		{UserRequest: "push the branch", Unfinished: true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("chatHandoffTurns =\n%+v\nwant\n%+v", got, want)
	}
}
