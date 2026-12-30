package chat_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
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

func (s *batchAcceptanceStore) BindDeferredTurnToProvider(ctx context.Context, turnID, providerID string, now time.Time) error {
	if providerID == "provider-turn-2" && s.mode == "deferred_bind_failure" {
		return syscall.ENOSPC
	}
	return s.Store.BindDeferredTurnToProvider(ctx, turnID, providerID, now)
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
	for _, mode := range []string{"completion_failure", "live_reconnect", "bind_failure", "acceptance_write_failure", "never_sent", "deferred_prompt_rejected", "deferred_never_sent", "deferred_bind_failure"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			provider := newFakeConversation()
			var conv ports.ChatConversation = provider
			if strings.HasPrefix(mode, "deferred_") {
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
			want := mode != "never_sent" && !strings.HasPrefix(mode, "deferred_")
			if err != nil || !found || state != domain.TurnStateFailed || started != want {
				t.Fatalf("follower: state=%s started=%v, want failed started=%v; found=%v err=%v", state, started, want, found, err)
			}
			neverSent := mode == "deferred_never_sent" || mode == "deferred_bind_failure"
			turn, _, err := h.svc.TurnByClientMessageID(ctx, testSession, "review-done:run-1:0")
			if err != nil || (turn.QueueEnd == domain.ConversationQueueEndNeverSent) != neverSent {
				t.Fatalf("follower = %+v, err = %v", turn, err)
			}
			if lead, _, err := h.svc.TurnByClientMessageID(ctx, testSession, "leader"); neverSent &&
				(err != nil || lead.State != domain.TurnStateFailed || lead.QueueEnd != domain.ConversationQueueEndNeverSent) {
				t.Fatalf("lead = %+v, err = %v, want it failed and never sent", lead, err)
			}
		})
	}
}

type expiringSendConversation struct {
	*deferredConversation
	expire context.CancelFunc
}

func (c *expiringSendConversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if c.expire != nil {
		c.expire()
		c.expire = nil
		return ports.ChatTurnRef{}, ctx.Err()
	}
	return c.deferredConversation.SendTurn(ctx, msg)
}

func TestExpiredSendDoesNotFailTheNextMessage(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := newHarnessWithConversation(t, &expiringSendConversation{
		deferredConversation: &deferredConversation{
			fakeConversation: newFakeConversation(), start: func(string) error { return nil },
		},
		expire: cancel,
	})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first", ClientMessageID: "first"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("first send = %v, want context canceled", err)
	}
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "second", ClientMessageID: "second"}); err != nil {
		t.Fatalf("second send = %v", err)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["second"] == domain.TurnStateRunning
	})
	if state := turnStateByText(t, snapshot)["first"]; state != domain.TurnStateFailed {
		t.Fatalf("expired turn = %s, want failed", state)
	}
}

type requestEndsAfterSend struct {
	ports.ChatConversation
	cancel context.CancelFunc
}

func (c *requestEndsAfterSend) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	defer c.cancel()
	return c.ChatConversation.SendTurn(ctx, msg)
}

type requestEndsAfterDeferredSend struct {
	*deferredConversation
	cancel context.CancelFunc
}

func (c *requestEndsAfterDeferredSend) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	defer c.cancel()
	return c.deferredConversation.SendTurn(ctx, msg)
}

type contextBoundConversation struct{ ports.ChatConversation }

func (c *contextBoundConversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if err := ctx.Err(); err != nil {
		return ports.ChatTurnRef{}, err
	}
	return c.ChatConversation.SendTurn(ctx, msg)
}

func TestAcceptedTurnIsBoundAfterItsRequestEnds(t *testing.T) {
	for _, deferred := range []bool{false, true} {
		t.Run(fmt.Sprintf("deferred=%v", deferred), func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			provider := newFakeConversation()
			start := func(id string) error {
				provider.emit(
					ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: id},
					ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: domain.TurnStateCompleted},
				)
				return nil
			}
			var conv ports.ChatConversation = &requestEndsAfterSend{ChatConversation: provider, cancel: cancel}
			if deferred {
				conv = &requestEndsAfterDeferredSend{
					deferredConversation: &deferredConversation{fakeConversation: provider, start: start}, cancel: cancel,
				}
			}
			h := newHarnessWithConversation(t, conv)
			_, sendErr := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "hello", ClientMessageID: "hello", Origin: domain.MessageOriginHuman})
			if !deferred {
				_ = start("provider-turn-1")
			}
			snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return turnStateByText(t, s)["hello"] == domain.TurnStateCompleted
			})
			if sendErr != nil || len(snapshot.Turns) != 1 {
				t.Fatalf("send = %v with %d turns, want one accepted turn", sendErr, len(snapshot.Turns))
			}
		})
	}
}

type requestEndsBeforeDispatchStore struct {
	*sqlite.Store
	cancel context.CancelFunc
}

func (s *requestEndsBeforeDispatchStore) RecordProviderInput(ctx context.Context, turnID, text string) error {
	defer s.cancel()
	return s.Store.RecordProviderInput(ctx, turnID, text)
}

func TestTurnIsNotLeftQueuedWhenItsRequestEndsBeforeDispatch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	provider := newFakeConversation()
	h := newHarnessWithConversationAndStore(t, &contextBoundConversation{provider}, func(st *sqlite.Store) chatsvc.Store {
		return &requestEndsBeforeDispatchStore{Store: st, cancel: cancel}
	})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "hello", ClientMessageID: "hello", Origin: domain.MessageOriginHuman}); !errors.Is(err, context.Canceled) {
		t.Fatalf("send = %v, want the request's end", err)
	}
	if state := turnStateByText(t, h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true }))["hello"]; state != domain.TurnStateFailed {
		t.Fatalf("turn = %s, want failed so the user can retry it", state)
	}
}

func TestQueuedReviewTurnsCancelledWhenAutoInjectDisabled(t *testing.T) {
	clientID := domain.PRNudgeClientID("comment:https://github.com/org/repo/pull/1:42", "0123456789abcdef:0")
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
		ClientMessageID: clientID,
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

	// Disable AutoInjectReview while the review turn is still queued.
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
		return cancelled == 1 &&
			(states["queued human follow-up"] == domain.TurnStateRunning || states["queued human follow-up"] == domain.TurnStateCompleted)
	})
	for _, sent := range h.conv.sentTexts() {
		if strings.Contains(sent, "queued review") {
			t.Fatalf("disabled review turn was dispatched to provider: %q", sent)
		}
	}
}

func TestSteeringDoesNotDeliverQueuedReviewFeedbackAfterDisable(t *testing.T) {
	clientID := domain.PRNudgeClientID("comment:https://github.com/org/repo/pull/1:42", "0123456789abcdef:0")
	for _, path := range []string{"steer", "fallback"} {
		t.Run(path, func(t *testing.T) {
			ctx := context.Background()
			h, provider := steerHarness(t)
			if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, true, time.Now().UTC()); err != nil || !ok {
				t.Fatalf("enable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
			}
			queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text:            "private queued review feedback",
				ClientMessageID: clientID,
				Origin:          domain.MessageOriginAutomation,
			})
			if err != nil || queued.State != domain.TurnStateQueued {
				t.Fatalf("queue review feedback: turn=%+v err=%v", queued, err)
			}
			if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, false, time.Now().UTC()); err != nil || !ok {
				t.Fatalf("disable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
			}

			if path == "fallback" {
				provider.failWith(ports.ErrChatNoSteerableTurn)
				if _, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
					Text: "continue", ClientMessageID: "disabled-review-fallback", Origin: domain.MessageOriginHuman,
				}, false); err != nil {
					t.Fatalf("SteerOrSend fallback: %v", err)
				}
				for _, input := range provider.sentTexts() {
					if strings.Contains(input, "private queued review feedback") {
						t.Fatalf("disabled review feedback was sent in fallback: %q", input)
					}
				}
			} else {
				if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
					Text: "continue", ClientMessageID: "disabled-review-steer", Origin: domain.MessageOriginHuman,
				}); err != nil {
					t.Fatalf("Steer: %v", err)
				}
				steers := provider.steers()
				if len(steers) != 1 || strings.Contains(steers[0].msg.Text, "private queued review feedback") {
					t.Fatalf("disabled review feedback was steered: %+v", steers)
				}
			}

			message, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), clientID)
			if err != nil || !found {
				t.Fatalf("load queued feedback: found=%v err=%v", found, err)
			}
			turn, err := h.st.TurnByID(ctx, message.TurnID)
			if err != nil || turn.State != domain.TurnStateCancelled {
				t.Fatalf("disabled review feedback turn=%+v err=%v", turn, err)
			}
		})
	}
}

type reviewDoneQueueStore struct {
	chatsvc.Store
	run domain.ReviewRun
}

func (s *reviewDoneQueueStore) GetReviewRun(_ context.Context, id string) (domain.ReviewRun, bool, error) {
	return s.run, id == s.run.ID, nil
}

func TestQueuedReviewDoneNoticeCancelledAfterNoticeCleared(t *testing.T) {
	ctx := context.Background()
	h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
		return &reviewDoneQueueStore{
			Store: st,
			run: domain.ReviewRun{
				ID: "run-cleared", SessionID: testSession, Status: domain.ReviewRunFailed,
				WorkerNotice: domain.ReviewWorkerNoticeNone,
			},
		}
	})
	if ok, err := h.st.SetSessionAutoInjectReview(ctx, testSession, true, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("enable SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "review-done-clear-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "review done notice", ClientMessageID: "review-done:run-cleared:0", Origin: domain.MessageOriginAutomation,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue review done notice: turn=%+v err=%v", queued, err)
	}

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	deadline := time.Now().Add(5 * time.Second)
	cancelled := false
	var reviewTurn domain.ConversationTurn
	for time.Now().Before(deadline) {
		reviewTurn, err = h.st.TurnByID(ctx, queued.ID)
		if err != nil {
			t.Fatal(err)
		}
		if reviewTurn.State == domain.TurnStateCancelled {
			cancelled = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !cancelled {
		t.Fatalf("cleared review done notice turn=%+v was not cancelled; sent=%v",
			reviewTurn, h.conv.sentTexts())
	}
	for _, input := range h.conv.sentTexts() {
		if strings.Contains(input, "review done notice") {
			t.Fatalf("cleared review done notice was dispatched: %q", input)
		}
	}
}
