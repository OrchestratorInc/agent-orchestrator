package store_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A wake's final reply is what the orchestrator wrote after its last tool call, once its turn has ended.
func TestWakeTurnReplyIsTheTextAfterTheLastToolCall(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	say := func(turnID, id, text string) {
		t.Helper()
		if err := s.AppendAssistantDelta(ctx, conversation, id, "provider-"+turnID, text, id, histClock); err != nil {
			t.Fatal(err)
		}
	}
	activity := func(turnID, id string, kind domain.ActivityKind) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "provider-"+turnID, domain.ConversationActivity{
			ID: id, Kind: kind, Status: domain.ActivityStatusCompleted, Summary: id, ProviderItemID: id,
		}, histClock); err != nil {
			t.Fatal(err)
		}
	}
	start := func(turnID string) {
		t.Helper()
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: turnID + "-prompt", Text: "Why you woke: B is done.", Origin: domain.MessageOriginAutomation,
		}, turnID, histClock); err != nil || !created {
			t.Fatalf("start %s: created=%v err=%v", turnID, created, err)
		}
		if err := s.BindTurnToProvider(ctx, turnID, "provider-"+turnID, histClock); err != nil {
			t.Fatal(err)
		}
	}
	settle := func(turnID string) {
		t.Helper()
		if err := s.SettleTurn(ctx, conversation, "provider-"+turnID, domain.TurnStateCompleted, "", histClock); err != nil {
			t.Fatal(err)
		}
	}

	start("wake-reply")
	say("wake-reply", "narration", "Checking on D now.")
	activity("wake-reply", "send", domain.ActivityKindCommand)
	say("wake-reply", "final", "D is ready; review it?")
	activity("wake-reply", "usage", domain.ActivityKindUsage)
	if ended, reply, err := s.WakeTurnReply(ctx, "wake-reply"); err != nil || ended || reply != "" {
		t.Fatalf("running turn = %v %q %v, want not ended", ended, reply, err)
	}
	settle("wake-reply")
	if ended, reply, err := s.WakeTurnReply(ctx, "wake-reply"); err != nil || !ended || reply != "D is ready; review it?" {
		t.Fatalf("ended turn = %v %q %v, want only the text after the last tool call", ended, reply, err)
	}

	start("wake-silent")
	say("wake-silent", "narration-2", "Let me message B.")
	activity("wake-silent", "send-2", domain.ActivityKindCommand)
	settle("wake-silent")
	if ended, reply, err := s.WakeTurnReply(ctx, "wake-silent"); err != nil || !ended || reply != "" {
		t.Fatalf("turn ending on a tool call = %v %q %v, want ended with no reply", ended, reply, err)
	}

	if ended, reply, err := s.WakeTurnReply(ctx, "no-such-turn"); err != nil || ended || reply != "" {
		t.Fatalf("unknown turn = %v %q %v, want not ended", ended, reply, err)
	}
}
