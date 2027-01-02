package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestAssistantDeltaKeepsTerminalTurnSettled(t *testing.T) {
	for _, state := range []domain.TurnState{
		domain.TurnStateCompleted, domain.TurnStateRecovered, domain.TurnStateInterrupted,
		domain.TurnStateFailed,
	} {
		t.Run(string(state), func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			const providerTurn = "provider-turn"
			if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn", providerTurn, histClock); err != nil {
				t.Fatal(err)
			}
			if err := s.AppendAssistantDelta(ctx, conversation, "existing", providerTurn, "before", "message", histClock); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleTurn(ctx, conversation, providerTurn, state, "", histClock.Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			for _, item := range []string{"existing", "first-seen-after-stop"} {
				if err := s.AppendAssistantDelta(ctx, conversation, item, providerTurn, " late", item+"-message", histClock.Add(2*time.Second)); err != nil {
					t.Fatal(err)
				}
			}
			snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
			if err != nil {
				t.Fatal(err)
			}
			if len(snapshot.Messages) != 2 || len(snapshot.Turns) != 1 || snapshot.Turns[0].State != state {
				t.Fatalf("late output changed the turn or message count: %+v", snapshot)
			}
			for _, message := range snapshot.Messages {
				want := " late"
				if message.ProviderItemID == "existing" {
					want = "before late"
				}
				if message.Text != want || message.Streaming || message.TurnID != "turn" {
					t.Errorf("late message = %+v, want text %q on settled turn", message, want)
				}
			}
		})
	}
}

func TestAssistantDeltaStillStreamsActiveAndUnboundTurns(t *testing.T) {
	for _, providerTurn := range []string{"running", "unknown", ""} {
		t.Run("turn="+providerTurn, func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn", "running", histClock); err != nil {
				t.Fatal(err)
			}
			for _, delta := range []string{"first", " second"} {
				if err := s.AppendAssistantDelta(ctx, conversation, "item", providerTurn, delta, "message", histClock); err != nil {
					t.Fatal(err)
				}
			}
			snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
			if err != nil {
				t.Fatal(err)
			}
			if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "first second" || !snapshot.Messages[0].Streaming {
				t.Fatalf("active or unbound output stopped streaming: %+v", snapshot.Messages)
			}
		})
	}
}

func TestAssistantDeltaResultReportsPostUpdateStreamingState(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	const providerTurn = "provider-turn"
	if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn", providerTurn, histClock); err != nil {
		t.Fatal(err)
	}

	first, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, "hello", "msg-1", histClock)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Streaming || first.Revision != 0 {
		t.Fatalf("first delta = %+v, want streaming=true rev=0", first)
	}

	if err := s.SettleAssistantMessage(ctx, conversation, "item-1", providerTurn, "hello", "msg-1", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	reopened, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, " world", "msg-1", histClock.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if !reopened.Streaming || reopened.Revision != 2 || reopened.MessageID != first.MessageID || reopened.Sequence != first.Sequence {
		t.Fatalf("reopened delta = %+v, want streaming=true rev=2 message=%s seq=%d", reopened, first.MessageID, first.Sequence)
	}

	if err := s.SettleTurn(ctx, conversation, providerTurn, domain.TurnStateCompleted, "", histClock.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}

	late, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, "!", "msg-1", histClock.Add(4*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if late.Streaming || late.Revision != 4 {
		t.Fatalf("late delta on settled turn = %+v, want streaming=false rev=4", late)
	}
}

func TestConversationMessageDeltaCDCPayloadTagsOnlyStreamingSessionDeltas(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	const providerTurn = "provider-turn"
	if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn-1", providerTurn, histClock); err != nil {
		t.Fatal(err)
	}

	readLatestChatDeltaFlag := func(t *testing.T, label string) (bool, string) {
		t.Helper()
		seq, err := s.LatestSeq(ctx)
		if err != nil {
			t.Fatalf("%s latest seq: %v", label, err)
		}
		events, err := s.EventsAfter(ctx, seq-1, 10)
		if err != nil || len(events) == 0 {
			t.Fatalf("%s events after %d: %v (len=%d)", label, seq-1, err, len(events))
		}
		var payload struct {
			ChatDelta bool   `json:"chatDelta"`
			ReviewID  string `json:"reviewId"`
		}
		if err := json.Unmarshal(events[len(events)-1].Payload, &payload); err != nil {
			t.Fatalf("%s unmarshal payload %s: %v", label, events[len(events)-1].Payload, err)
		}
		return payload.ChatDelta, payload.ReviewID
	}

	if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "user-1", Text: "hi", Origin: domain.MessageOriginHuman,
	}, "turn-user", histClock); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "user insert"); got {
		t.Fatal("user message insert unexpectedly tagged chatDelta=true")
	}

	if _, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, "Hel", "msg-1", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "assistant streaming insert"); !got {
		t.Fatal("streaming assistant insert missing chatDelta=true")
	}

	if _, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, "lo", "msg-1", histClock.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "assistant streaming update"); !got {
		t.Fatal("streaming assistant update missing chatDelta=true")
	}

	if err := s.UpsertActivity(ctx, conversation, providerTurn, domain.ConversationActivity{
		ID: "act-1", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusRunning, Summary: "go test", ProviderItemID: "cmd-1",
	}, histClock.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "activity upsert"); got {
		t.Fatal("activity upsert unexpectedly tagged chatDelta=true")
	}

	if err := s.SettleAssistantMessage(ctx, conversation, "item-1", providerTurn, "Hello", "msg-1", histClock.Add(4*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "assistant settle"); got {
		t.Fatal("assistant message settle unexpectedly tagged chatDelta=true")
	}

	if _, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-1", providerTurn, " again", "msg-1", histClock.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "reopen settled assistant"); got {
		t.Fatal("reopening settled assistant message unexpectedly tagged chatDelta=true")
	}

	if err := s.SettleTurn(ctx, conversation, providerTurn, domain.TurnStateCompleted, "", histClock.Add(6*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AppendAssistantDeltaResult(ctx, conversation, "item-late", providerTurn, "late", "msg-late", histClock.Add(7*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readLatestChatDeltaFlag(t, "late terminal insert"); got {
		t.Fatal("late delta on terminal turn unexpectedly tagged chatDelta=true")
	}

	review := domain.Review{
		ID: "rev-1", SessionID: session, ProjectID: "hist", Harness: domain.ReviewerCodex,
		CreatedAt: histClock, UpdatedAt: histClock,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatal(err)
	}
	reviewConv, err := s.CreateReviewConversation(ctx, "conv-review", review.ID, "hist", session, histClock)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AppendAssistantDeltaResult(ctx, reviewConv.ID, "rev-item", "", "note", "rev-msg", histClock.Add(8*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, reviewID := readLatestChatDeltaFlag(t, "review assistant insert"); got || reviewID != review.ID {
		t.Fatalf("review insert = (chatDelta=%v, reviewId=%q), want (false, %q)", got, reviewID, review.ID)
	}
	if _, err := s.AppendAssistantDeltaResult(ctx, reviewConv.ID, "rev-item", "", " more", "rev-msg", histClock.Add(9*time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, reviewID := readLatestChatDeltaFlag(t, "review assistant update"); got || reviewID != review.ID {
		t.Fatalf("review update = (chatDelta=%v, reviewId=%q), want (false, %q)", got, reviewID, review.ID)
	}
}
