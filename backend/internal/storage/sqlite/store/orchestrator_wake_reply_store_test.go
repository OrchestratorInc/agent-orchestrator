package store_test

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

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

func TestUserTurnStartedAtIsOnlyForTurnsTheUserLed(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	turn := func(id string, origin domain.MessageOrigin, at time.Time) {
		t.Helper()
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: id + "-prompt", Text: "look into it", Origin: origin,
		}, id, at); err != nil || !created {
			t.Fatalf("start %s: created=%v err=%v", id, created, err)
		}
		if err := s.BindTurnToProvider(ctx, id, "provider-"+id, at); err != nil {
			t.Fatal(err)
		}
		if err := s.SettleTurn(ctx, conversation, "provider-"+id, domain.TurnStateCompleted, "", at.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	turn("asked", domain.MessageOriginHuman, histClock)
	turn("woken", domain.MessageOriginAutomation, histClock.Add(time.Hour))
	if _, ok, err := s.UserTurnStartedAt(ctx, session, histClock.Add(-time.Minute)); err != nil || ok {
		t.Fatalf("before any turn: ok=%v err=%v", ok, err)
	}
	if at, ok, err := s.UserTurnStartedAt(ctx, session, histClock.Add(30*time.Second)); err != nil || !ok || !at.Equal(histClock) {
		t.Fatalf("user's turn: at=%v ok=%v err=%v", at, ok, err)
	}
	if _, ok, err := s.UserTurnStartedAt(ctx, session, histClock.Add(2*time.Minute)); err != nil || ok {
		t.Fatalf("after the user's turn ended: ok=%v err=%v", ok, err)
	}
	if _, ok, err := s.UserTurnStartedAt(ctx, session, histClock.Add(time.Hour+time.Second)); err != nil || ok {
		t.Fatalf("background turn: ok=%v err=%v", ok, err)
	}
	if joined, err := s.TurnAbsorbedBy(ctx, "asked"); err != nil || joined != "" {
		t.Fatalf("absorbed by %q, err=%v", joined, err)
	}
}

// A wake stopped for the user's message ends in the turn its work ran again in; what that turn said after the user joined it is the user's.
func TestWakeTurnUserFollowsTheRedeliveredWakeAndReadsWhatTheUserHeard(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	prompt := domain.ConversationMessage{ID: "wake-prompt", Text: "Why you woke: B is done.", Origin: domain.MessageOriginAutomation}
	_, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", prompt, "wake", histClock)
	must(err)
	must(s.BindTurnToProvider(ctx, "wake", "provider-wake", histClock))
	must(s.SettleTurn(ctx, conversation, "provider-wake", domain.TurnStateInterrupted, "", histClock))
	if state, _, err := s.WakeTurnReply(ctx, "wake"); err != nil || state != domain.TurnStateInterrupted {
		t.Fatalf("stopped wake = %q %v, want interrupted", state, err)
	}

	prompt.ID = "again-prompt"
	_, err = s.AppendRetryUserMessage(ctx, conversation, session, "gen-1", prompt, "again", "wake", histClock)
	must(err)
	if state, _, err := s.WakeTurnReply(ctx, "wake"); err != nil || state != "" {
		t.Fatalf("wake sent again = %q %v, want still open", state, err)
	}
	must(s.BindTurnToProvider(ctx, "again", "provider-again", histClock))
	must(s.AppendAssistantDelta(ctx, conversation, "before", "provider-again", "Noted privately.", "before", histClock))
	if endedIn, joined, said, err := s.WakeTurnUser(ctx, "wake"); err != nil || endedIn != "again" || joined || len(said) != 0 {
		t.Fatalf("before the user = %q %v %v %v", endedIn, joined, said, err)
	}
	must(s.UpsertActivity(ctx, conversation, "provider-again", domain.ConversationActivity{
		ID: "ask", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "Status?", ProviderItemID: "ask",
		Detail: []byte(`{"event":"steer","origin":"human","text":"Status?"}`),
	}, histClock))
	must(s.AppendAssistantDelta(ctx, conversation, "after", "provider-again", "All green.", "after", histClock))
	if endedIn, joined, said, err := s.WakeTurnUser(ctx, "wake"); err != nil || endedIn != "again" || !joined || !slices.Equal(said, []string{"All green."}) {
		t.Fatalf("after the user = %q %v %v %v", endedIn, joined, said, err)
	}
	must(s.UpsertActivity(ctx, conversation, "provider-again", domain.ConversationActivity{
		ID: "ask-2", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "And CI?", ProviderItemID: "ask-2",
		Detail: []byte(`{"event":"steer","origin":"human","text":"And CI?"}`),
	}, histClock))
	must(s.AppendAssistantDelta(ctx, conversation, "digest", "provider-again", "[digest] CI is green.", "digest", histClock))
	must(s.SettleTurn(ctx, conversation, "provider-again", domain.TurnStateCompleted, "", histClock))
	if _, joined, said, err := s.WakeTurnUser(ctx, "wake"); err != nil || !joined || !slices.Equal(said, []string{"[digest] CI is green."}) {
		t.Fatalf("after the user's second message = %v %v %v, want only what answers it", joined, said, err)
	}
}

func TestAWakeSentAgainManyTimesIsStillOpenWhileItsLastTurnRuns(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i := range 40 {
		id := fmt.Sprintf("wake-%d", i)
		prompt := domain.ConversationMessage{ID: "prompt-" + id, Text: "Why you woke: B is done.", Origin: domain.MessageOriginAutomation}
		var err error
		if i == 0 {
			_, err = s.AppendUserMessage(ctx, conversation, session, "gen-1", prompt, id, histClock)
		} else {
			_, err = s.AppendRetryUserMessage(ctx, conversation, session, "gen-1", prompt, id, fmt.Sprintf("wake-%d", i-1), histClock)
		}
		if err == nil {
			err = s.BindTurnToProvider(ctx, id, "provider-"+id, histClock)
		}
		if err == nil && i < 39 {
			err = s.SettleTurn(ctx, conversation, "provider-"+id, domain.TurnStateInterrupted, "", histClock)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if state, _, err := s.WakeTurnReply(ctx, "wake-0"); err != nil || state != "" {
		t.Fatalf("wake = %q %v, want still open", state, err)
	}
}
