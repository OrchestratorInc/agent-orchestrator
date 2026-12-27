package chat_test

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func (r *recordingActivity) ObserveFailure(_ context.Context, id domain.SessionID, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stops = append(r.stops, "failure "+string(id)+": "+err.Error())
}

func (r *recordingActivity) ObserveOwnWrite(_ context.Context, id domain.SessionID, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stops = append(r.stops, "own write "+string(id)+": "+err.Error())
}

func (r *recordingActivity) awaitStop(t *testing.T, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		found := slices.Contains(r.stops, want)
		r.mu.Unlock()
		if found {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	t.Fatalf("observed %q, want %q", r.stops, want)
}

// A chat turn that fails, or cannot be delivered, is what tells the daemon an agent ran out of disk or memory.
func TestFailedTurnsReachTheResourceStopObserver(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "one", ClientMessageID: "one", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	const full = "write notes.md: no space left on device"
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed, Err: errors.New(full)})
	h.activity.awaitStop(t, "failure "+string(testSession)+": "+full)

	h.conv.mu.Lock()
	h.conv.sendErr = errors.New("provider unavailable")
	h.conv.mu.Unlock()
	_, _ = h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "two", ClientMessageID: "two", Origin: domain.MessageOriginHuman})
	h.activity.awaitStop(t, "failure "+string(testSession)+": provider unavailable")
}

// A database with no room for the end of a turn leaves the chat stopped, whatever the agent said.
func TestTurnsAOCannotSaveReachTheResourceStopObserver(t *testing.T) {
	t.Run("direct provider", func(t *testing.T) {
		var failing *failingProjectStore
		h := newHarnessWithConversationAndStore(t, nil, func(st *sqlite.Store) chatsvc.Store {
			failing = &failingProjectStore{Store: st, failMethod: string(ports.ChatEventTurnCompleted), failed: make(chan struct{})}
			return failing
		})
		turn, err := h.ctrl.Send(context.Background(), ports.ChatUserMessage{Text: "one"})
		if err != nil {
			t.Fatal(err)
		}
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		<-failing.failed
		h.activity.awaitStop(t, "own write "+string(testSession)+": project provider event turn.completed: injected projection failure")
	})
	t.Run("persistent provider", func(t *testing.T) {
		conv := &receiptConversation{
			terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()},
			ack:                     func(string) error { return nil },
		}
		h := newHarnessWithConversationAndStore(t, conv, func(st *sqlite.Store) chatsvc.Store {
			flaky := &flakyReceiptStore{Store: st}
			flaky.failures.Store(-1)
			return flaky
		})
		turn, err := h.ctrl.Send(context.Background(), ports.ChatUserMessage{Text: "one"})
		if err != nil {
			t.Fatal(err)
		}
		conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
			ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "answer", ProviderEventID: "output", Delta: "answer"},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "completion", TurnState: domain.TurnStateCompleted},
		)
		h.activity.awaitStop(t, "own write "+string(testSession)+": project provider event message.delta: injected event transaction rollback")
	})
}
