package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestTurnStartReadsWhoLedTheTurnAndTheReply(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	prompt := func(turnID string, at time.Time, msg domain.ConversationMessage) {
		t.Helper()
		msg.ID = turnID + "-msg"
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", msg, turnID, at)
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turnID, created, err)
		}
		if err := s.BindTurnToProvider(ctx, turnID, "provider-"+turnID, at); err != nil {
			t.Fatalf("bind %s: %v", turnID, err)
		}
	}

	prompt("turn-task", histClock, domain.ConversationMessage{Text: "build it", Origin: domain.MessageOriginHuman})
	if err := s.AppendAssistantDelta(ctx, conversation, "item-1", "provider-turn-task", "Working on it.", "delta-1", histClock); err != nil {
		t.Fatalf("first reply: %v", err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation, "item-2", "provider-turn-task", "Built it.", "delta-2", histClock); err != nil {
		t.Fatalf("last reply: %v", err)
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-task", domain.TurnStateCompleted, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("settle task turn: %v", err)
	}

	start, ok, err := s.TurnStart(ctx, conversation, "provider-turn-task")
	if err != nil || !ok {
		t.Fatalf("TurnStart task: ok=%v err=%v", ok, err)
	}
	if start.TurnID != "turn-task" || !start.FirstUserMessage || !start.UserSent() || start.Reply != "Built it." {
		t.Fatalf("task turn start = %+v", start)
	}

	later := histClock.Add(2 * time.Minute)
	prompt("turn-feedback", later, domain.ConversationMessage{
		Text: "CI failed", Origin: domain.MessageOriginAutomation, ClientMessageID: domain.SCMFeedbackClientIDPrefix + "1",
	})
	start, ok, err = s.TurnStart(ctx, conversation, "provider-turn-feedback")
	if err != nil || !ok {
		t.Fatalf("TurnStart feedback: ok=%v err=%v", ok, err)
	}
	if start.FirstUserMessage || start.UserSent() || start.Reply != "" {
		t.Fatalf("feedback turn start = %+v", start)
	}

	if _, ok, err := s.TurnStart(ctx, conversation, "provider-unknown"); err != nil || ok {
		t.Fatalf("a turn no message led: ok=%v err=%v", ok, err)
	}
}
