package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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

// A retry resends the prompt without its sender, so the sender comes from the
// turn the retries began with; the reply and turn id stay the retry's own.
func TestTurnStartReadsTheSenderOfARetriedPrompt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	brief := domain.ConversationMessage{ID: "brief-msg", Text: "fix the build", Origin: domain.MessageOriginHuman, SenderSessionID: "orchestrator-1"}
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", brief, "turn-brief", histClock); err != nil || !created {
		t.Fatalf("append brief: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-brief", "provider-turn-brief", histClock); err != nil {
		t.Fatalf("bind brief: %v", err)
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-brief", domain.TurnStateFailed, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("fail brief: %v", err)
	}

	later := histClock.Add(2 * time.Minute)
	retry := domain.ConversationMessage{ID: "retry-msg", Text: "fix the build", Origin: domain.MessageOriginHuman, ClientMessageID: "retry:turn-retry"}
	if created, err := s.AppendRetryUserMessage(ctx, conversation, session, "gen-1", retry, "turn-retry", "turn-brief", later); err != nil || !created {
		t.Fatalf("append retry: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-retry", "provider-turn-retry", later); err != nil {
		t.Fatalf("bind retry: %v", err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation, "item-r", "provider-turn-retry", "Fixed.", "delta-r", later); err != nil {
		t.Fatalf("retry reply: %v", err)
	}

	start, ok, err := s.TurnStart(ctx, conversation, "provider-turn-retry")
	if err != nil || !ok {
		t.Fatalf("TurnStart retry: ok=%v err=%v", ok, err)
	}
	if start.TurnID != "turn-retry" || start.SenderSessionID != "orchestrator-1" || start.UserSent() || !start.FirstUserMessage || start.Reply != "Fixed." {
		t.Fatalf("retry turn start = %+v; want the brief's sender with the retry's own id and reply", start)
	}
}
