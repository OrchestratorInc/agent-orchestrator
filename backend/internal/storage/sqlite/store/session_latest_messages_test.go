package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// A chat row's line is the person's prompt until the agent replies, then the
// reply; a session with no transcript text is left out.
func TestSessionLatestMessagesPrefersReplyOverPrompt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	ids := []domain.SessionID{session, "missing"}

	got, err := s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("empty conversation = %v, want none", got)
	}

	msg := domain.ConversationMessage{ID: "u1", Text: "Fix the flaky build", Origin: domain.MessageOriginHuman}
	if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", msg, "turn-u1", histClock); err != nil {
		t.Fatal(err)
	}
	got, err = s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got[session] != "Fix the flaky build" || len(got) != 1 {
		t.Fatalf("before a reply = %v, want the prompt", got)
	}

	if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn-a1", "provider-turn", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation, "item", "provider-turn", "The build is green now.", "a1", histClock.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err = s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got[session] != "The build is green now." {
		t.Fatalf("after a reply = %v, want the reply", got)
	}
}
