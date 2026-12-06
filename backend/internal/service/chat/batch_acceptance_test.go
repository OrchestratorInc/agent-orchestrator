package chat_test

import (
	"context"
	"errors"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type batchAcceptanceStore struct {
	chatsvc.Store
	mode string
}

func (s *batchAcceptanceStore) BindTurnToProvider(ctx context.Context, turnID, providerID string, now time.Time) error {
	if providerID == "provider-turn-2" && s.mode == "bind_failure" {
		return syscall.ENOSPC
	}
	if err := s.Store.BindTurnToProvider(ctx, turnID, providerID, now); err != nil {
		return err
	}
	if providerID == "provider-turn-2" && s.mode == "live_reconnect" {
		turn, err := s.TurnByID(ctx, turnID)
		if err != nil {
			return err
		}
		return s.FailReservedQueuedBatch(ctx, turn.ConversationID, now)
	}
	return nil
}

func (s *batchAcceptanceStore) CompleteQueuedBatch(context.Context, string, []string, string, string, time.Time) error {
	return syscall.ENOSPC
}

type failedBatchAcceptanceStore struct{ chatsvc.Store }

func (*failedBatchAcceptanceStore) MarkQueuedBatchStarted(_ context.Context, _ string, turnIDs []string, _ time.Time) error {
	if len(turnIDs) == 0 {
		return nil
	}
	return syscall.ENOSPC
}

func TestBatchFollowerRetainsProviderAcceptance(t *testing.T) {
	for _, mode := range []string{"completion_failure", "live_reconnect", "bind_failure", "acceptance_write_failure", "never_sent", "deferred_prompt_rejected", "deferred_never_sent"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			provider := newFakeConversation()
			var conv ports.ChatConversation = provider
			if mode == "deferred_prompt_rejected" || mode == "deferred_never_sent" {
				conv = &deferredConversation{fakeConversation: provider, start: func(id string) error {
					if id != "provider-turn-2" {
						return nil
					}
					if mode == "deferred_never_sent" {
						return errors.New("prompt never started")
					}
					provider.emit(
						ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: id},
						ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id,
							TurnState: domain.TurnStateFailed, Err: errors.New("provider session missing")},
					)
					return nil
				}}
			}
			h := newHarnessWithConversationAndStore(t, conv, func(st *store.Store) chatsvc.Store {
				var wrapped chatsvc.Store = &batchAcceptanceStore{Store: st, mode: mode}
				if mode == "acceptance_write_failure" {
					wrapped = &failedBatchAcceptanceStore{Store: wrapped}
				}
				return wrapped
			})
			for _, text := range []string{"active", "leader", "review-done:run-1:0"} {
				if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation}); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "never_sent" {
				provider.mu.Lock()
				provider.sendErr = errors.New("provider unavailable")
				provider.mu.Unlock()
			}
			provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				states := turnStateByText(t, s)
				return states["review-done:run-1:0"] == domain.TurnStateFailed &&
					(mode != "deferred_prompt_rejected" || states["leader"] == domain.TurnStateFailed)
			})
			state, _, started, found, err := h.st.ReviewNoticeChatDelivery(ctx, testSession, "review-done:run-1:0")
			want := mode != "never_sent" && mode != "deferred_never_sent" && mode != "deferred_prompt_rejected"
			if err != nil || !found || state != domain.TurnStateFailed || started != want {
				t.Fatalf("follower: state=%s started=%v, want failed started=%v; found=%v err=%v", state, started, want, found, err)
			}
		})
	}
}

func TestQueuedReviewTurnsCancelledWhenAutoInjectDisabled(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)

	// Start with AutoInjectReview enabled before queueing review turns.
	if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, true, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("enable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}

	// Start an active turn so subsequent sends are queued.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "active", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "queued review feedback",
		ClientMessageID: "review-feedback:abc:0",
		Origin:          domain.MessageOriginAutomation,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "queued review done",
		ClientMessageID: "review-done:run-1:0",
		Origin:          domain.MessageOriginAutomation,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:   "queued human follow-up",
		Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}

	// Disable AutoInjectReview while those review turns are still queued.
	if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, false, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}

	// Complete the active turn so drainLockedWithLimit runs.
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})

	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		cancelled := 0
		for _, turn := range s.Turns {
			if turn.State == domain.TurnStateCancelled {
				cancelled++
			}
		}
		states := turnStateByText(t, s)
		return cancelled == 2 &&
			(states["queued human follow-up"] == domain.TurnStateRunning || states["queued human follow-up"] == domain.TurnStateCompleted)
	})
	for _, sent := range h.conv.sentTexts() {
		if strings.Contains(sent, "queued review") {
			t.Fatalf("disabled review turn was dispatched to provider: %q", sent)
		}
	}
}

type failAfterClaimStore struct {
	*store.Store
	failNextGetSession bool
	armed              bool
	awaitRelease       bool
	released           chan struct{}
}

func (s *failAfterClaimStore) ClaimQueuedBatch(ctx context.Context, conversationID string, dispatch bool, limit int, now time.Time) ([]domain.QueuedTurn, error) {
	batch, err := s.Store.ClaimQueuedBatch(ctx, conversationID, dispatch, limit, now)
	if err == nil && s.armed {
		s.armed = false
		s.failNextGetSession = true
	}
	return batch, err
}

func (s *failAfterClaimStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if s.failNextGetSession {
		s.failNextGetSession = false
		s.awaitRelease = true
		return domain.SessionRecord{}, false, errors.New("transient session lookup failure")
	}
	return s.Store.GetSession(ctx, id)
}

func (s *failAfterClaimStore) ReleaseQueuedBatch(ctx context.Context, conversationID string, turnIDs []string) error {
	err := s.Store.ReleaseQueuedBatch(ctx, conversationID, turnIDs)
	if err == nil && s.awaitRelease {
		s.awaitRelease = false
		close(s.released)
	}
	return err
}

func TestDrainReleasesClaimedBatchWhenReviewFilterErrors(t *testing.T) {
	ctx := context.Background()
	conv := newFakeConversation()
	var wrapped *failAfterClaimStore
	h := newHarnessWithConversationAndStore(t, conv, func(st *store.Store) chatsvc.Store {
		wrapped = &failAfterClaimStore{Store: st, released: make(chan struct{})}
		return wrapped
	})

	if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, true, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("enable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "active", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "queued review feedback",
		ClientMessageID: "review-feedback:abc:0",
		Origin:          domain.MessageOriginAutomation,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:   "queued human follow-up",
		Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}

	wrapped.armed = true
	// Complete the active turn; preview passes, ClaimQueuedBatch reserves both
	// queued turns, and the claimed-batch filter errors on GetSession.
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})

	// Wait deterministically for the injected GetSession failure to trigger ReleaseQueuedBatch.
	select {
	case <-wrapped.released:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for ReleaseQueuedBatch after filter error")
	}

	// Both queued turns must be released back to queued (lead not stuck running).
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		states := turnStateByText(t, s)
		return states["active"] == domain.TurnStateCompleted &&
			states["queued review feedback"] == domain.TurnStateQueued &&
			states["queued human follow-up"] == domain.TurnStateQueued
	})

	// Now disable AutoInjectReview and drain again: the review turn is cancelled
	// and the released human turn still dispatches.
	if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, false, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("disable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}
	if err := h.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatalf("DrainQueued: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		cancelled := 0
		for _, turn := range s.Turns {
			if turn.State == domain.TurnStateCancelled {
				cancelled++
			}
		}
		states := turnStateByText(t, s)
		return cancelled == 1 &&
			(states["queued human follow-up"] == domain.TurnStateRunning || states["queued human follow-up"] == domain.TurnStateCompleted)
	})
}
