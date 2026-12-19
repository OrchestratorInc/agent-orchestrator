package store_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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
	settle := func(turnID string, state domain.TurnState) {
		t.Helper()
		if err := s.SettleTurn(ctx, conversation, "provider-"+turnID, state, "", histClock); err != nil {
			t.Fatal(err)
		}
	}

	start("wake-reply")
	say("wake-reply", "narration", "Checking on D now.")
	activity("wake-reply", "send", domain.ActivityKindCommand)
	say("wake-reply", "final", "D is ready; review it?")
	activity("wake-reply", "usage", domain.ActivityKindUsage)
	if state, reply, err := s.WakeTurnReply(ctx, "wake-reply"); err != nil || state != "" || reply != "" {
		t.Fatalf("running turn = %q %q %v, want not ended", state, reply, err)
	}
	settle("wake-reply", domain.TurnStateCompleted)
	if state, reply, err := s.WakeTurnReply(ctx, "wake-reply"); err != nil || state != domain.TurnStateCompleted || reply != "D is ready; review it?" {
		t.Fatalf("ended turn = %q %q %v, want only the text after the last tool call", state, reply, err)
	}

	start("wake-silent")
	say("wake-silent", "narration-2", "Let me message B.")
	activity("wake-silent", "send-2", domain.ActivityKindCommand)
	settle("wake-silent", domain.TurnStateCompleted)
	if state, reply, err := s.WakeTurnReply(ctx, "wake-silent"); err != nil || state != domain.TurnStateCompleted || reply != "" {
		t.Fatalf("turn ending on a tool call = %q %q %v, want ended with no reply", state, reply, err)
	}

	for _, ended := range []domain.TurnState{domain.TurnStateFailed, domain.TurnStateInterrupted} {
		id := "wake-" + string(ended)
		start(id)
		say(id, "cut-short-"+string(ended), "Let me check B's PR.")
		settle(id, ended)
		if state, reply, err := s.WakeTurnReply(ctx, id); err != nil || state != ended || reply != "" {
			t.Fatalf("%s turn = %q %q %v, want its unfinished narration left out", ended, state, reply, err)
		}
	}

	if state, reply, err := s.WakeTurnReply(ctx, "no-such-turn"); err != nil || state != "" || reply != "" {
		t.Fatalf("unknown turn = %q %q %v, want not ended", state, reply, err)
	}
}
