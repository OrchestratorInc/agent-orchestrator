package store_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// An imported prompt keeps the origin its importer gives only when that is
// AO's automation (a session moved from AO Cloud brings back its pull request
// feedback); anything else is the person's.
func TestImportedUserMessageKeepsAnAutomationOrigin(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := conversationFixture(t)
	for i, origin := range []domain.MessageOrigin{domain.MessageOriginAutomation, "", domain.MessageOriginDaemon} {
		turn := []string{"turn-feedback", "turn-person", "turn-daemon"}[i]
		providerTurn := "provider-" + turn
		if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", turn, providerTurn, histClock); err != nil {
			t.Fatal(err)
		}
		message := domain.ConversationMessage{ID: "message-" + turn, Role: domain.MessageRoleUser, Origin: origin, Text: "prompt " + turn}
		if err := s.AppendImportedUserMessage(ctx, conversation, providerTurn, message, histClock); err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]domain.MessageOrigin{}
	for _, message := range snapshot.Messages {
		got[message.ID] = message.Origin
	}
	want := map[string]domain.MessageOrigin{
		"message-turn-feedback": domain.MessageOriginAutomation,
		"message-turn-person":   domain.MessageOriginHuman,
		"message-turn-daemon":   domain.MessageOriginHuman,
	}
	for id, origin := range want {
		if got[id] != origin {
			t.Errorf("%s origin = %q, want %q (all: %v)", id, got[id], origin, got)
		}
	}
}
