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

// The history command lists a failed turn with the provider's reason, while the
// handoff note keeps only completed exchanges. A rolled-back failure stays out
// of both: the agent no longer remembers it.
func TestChatTurnsListFailedTurnsForHistoryOnly(t *testing.T) {
	message := func(sequence int64, turn string, role domain.MessageRole, text string) domain.ConversationMessage {
		origin := domain.MessageOriginProvider
		if role == domain.MessageRoleUser {
			origin = domain.MessageOriginAutomation
		}
		return domain.ConversationMessage{Sequence: sequence, TurnID: turn, Role: role, Origin: origin, Text: text}
	}
	rolledBack := time.Date(2026, 11, 28, 20, 0, 0, 0, time.UTC)
	turns := []domain.ConversationTurn{
		{ID: "t1", State: domain.TurnStateCompleted},
		{ID: "t2", State: domain.TurnStateFailed, ErrorMessage: "  Internal error: Credit balance is too low \n"},
		{ID: "t3", State: domain.TurnStateFailed},
		{ID: "t4", State: domain.TurnStateFailed, ErrorMessage: "undone", RolledBackAt: &rolledBack},
		{ID: "t5", State: domain.TurnStateInterrupted},
	}
	messages := []domain.ConversationMessage{
		message(1, "t1", domain.MessageRoleUser, "first ask"),
		message(2, "t1", domain.MessageRoleAssistant, "first answer"),
		message(3, "t2", domain.MessageRoleUser, "second ask"),
		message(4, "t2", domain.MessageRoleAssistant, "Credit balance is too low"),
		message(5, "t3", domain.MessageRoleUser, "third ask"),
		message(6, "t4", domain.MessageRoleUser, "rolled back ask"),
		message(7, "t5", domain.MessageRoleUser, "interrupted ask"),
	}

	history := chatTurns(turns, messages, nil, true)
	want := []domain.HandoffTurn{
		{UserRequest: "first ask", AgentResponse: "first answer"},
		{UserRequest: "second ask", AgentResponse: "Credit balance is too low", Failed: true, ErrorMessage: "Internal error: Credit balance is too low"},
		{UserRequest: "third ask", Failed: true},
	}
	if !reflect.DeepEqual(history, want) {
		t.Fatalf("history turns =\n%+v\nwant\n%+v", history, want)
	}

	note := chatHandoffTurns(turns, messages, nil)
	if !reflect.DeepEqual(note, want[:1]) {
		t.Fatalf("handoff turns = %+v, want only the completed exchange", note)
	}
}
