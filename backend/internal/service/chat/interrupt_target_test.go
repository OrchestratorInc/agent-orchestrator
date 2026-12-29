package chat_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// startRecordedTurn sends text and has the provider acknowledge it, returning
// AO's turn row for it.
func startRecordedTurn(t *testing.T, h *harness, conv *interruptRecorder, text, providerTurnID string) domain.ConversationTurn {
	t.Helper()
	turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: text, ClientMessageID: "client-" + text, Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send %q: %v", text, err)
	}
	conv.markActive(providerTurnID)
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: providerTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)[text] == domain.TurnStateRunning
	})
	return turn
}

// A Stop aimed at a turn that has since finished must not cancel the turn that
// started after it, even though that turn is now the one in flight.
func TestInterruptTurnDoesNotStopALaterTurn(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	first := startRecordedTurn(t, h, conv, "first", "provider-turn-1")
	conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["first"] == domain.TurnStateCompleted
	})
	startRecordedTurn(t, h, conv, "second", "provider-turn-2")

	if err := h.svc.InterruptTurn(ctx, testSession, first.ID); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("delayed Stop for a finished turn = %v, want ErrNoActiveTurn", err)
	}
	if got := conv.attemptCount(); got != 0 {
		t.Fatalf("provider interrupt attempts = %d; a delayed Stop reached the later turn", got)
	}
	snapshot := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true })
	if state := turnStateByText(t, snapshot)["second"]; state != domain.TurnStateRunning {
		t.Fatalf("later turn = %q, want it still running", state)
	}
}

// Stop pressed again after the first one landed answers "already stopped", not
// "nothing to stop", and does not reach the provider a second time.
func TestInterruptTurnAlreadyStoppedIsIdempotent(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	turn := startRecordedTurn(t, h, conv, "long job", "provider-turn-1")
	if err := h.svc.InterruptTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateInterrupted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["long job"] == domain.TurnStateInterrupted
	})

	if err := h.svc.InterruptTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrTurnAlreadyStopped) {
		t.Fatalf("repeated Stop for a stopped turn = %v, want ErrTurnAlreadyStopped", err)
	}
	if got := conv.attemptCount(); got != 1 {
		t.Fatalf("provider interrupt attempts = %d, want 1", got)
	}
}

// The targeted Stop still stops the turn it names.
func TestInterruptTurnStopsTheNamedRunningTurn(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)

	turn := startRecordedTurn(t, h, conv, "long job", "provider-turn-1")
	if err := h.svc.InterruptTurn(context.Background(), testSession, turn.ID); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	conv.activeMu.Lock()
	attempts := append([]string(nil), conv.attempts...)
	conv.activeMu.Unlock()
	if len(attempts) != 1 || attempts[0] != "provider-turn-1" {
		t.Fatalf("provider interrupt attempts = %v, want [provider-turn-1]", attempts)
	}
}

// heldStopConversation holds a targeted Stop after its first check, before it gets the dispatch lock.
type heldStopConversation struct {
	*fakeConversation
	interruptErr  error
	held, release chan struct{}
	restore       func()
}

func (c *heldStopConversation) Interrupt(context.Context, string) error { return c.interruptErr }

func (c *heldStopConversation) WithdrawPendingSteersFor(string) func() {
	close(c.held)
	<-c.release
	return c.restore
}

func TestInterruptTurnCancelsTheQueueWhenAOStopsTheTurnFirst(t *testing.T) {
	for name, tc := range map[string]struct {
		interruptErr error
		byAO         bool
		ends         domain.TurnState
		want         error
		sent         []string
	}{
		"AO's interrupt ends the turn":       {byAO: true, ends: domain.TurnStateInterrupted, want: chatsvc.ErrTurnAlreadyStopped, sent: []string{"running", "after Stop"}},
		"the turn had ended at the provider": {interruptErr: ports.ErrChatNoActiveTurn, byAO: true, want: chatsvc.ErrTurnAlreadyStopped, sent: []string{"running", "after Stop"}},
		"the turn completes by itself":       {ends: domain.TurnStateCompleted, want: chatsvc.ErrNoActiveTurn, sent: []string{"running", "queued"}},
	} {
		t.Run(name, func(t *testing.T) {
			conv := &heldStopConversation{newFakeConversation(), tc.interruptErr, make(chan struct{}), make(chan struct{}), nil}
			h := newHarnessWithConversation(t, conv)
			ctx := context.Background()
			send := func(text string) domain.ConversationTurn {
				turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, Origin: domain.MessageOriginHuman})
				if err != nil {
					t.Fatal(err)
				}
				return turn
			}
			running := send("running")
			conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
			send("queued")
			stopped := make(chan error, 1)
			go func() { stopped <- h.svc.InterruptTurn(ctx, testSession, running.ID) }()
			<-conv.held
			if tc.byAO {
				h.advance(time.Second)
				send("after Stop")
				if err := h.svc.InterruptPreservingQueue(ctx, testSession); err != nil {
					t.Fatal(err)
				}
			}
			if tc.ends != "" {
				conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: tc.ends})
			}
			h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(conv.sentTexts()) == 2 })
			close(conv.release)
			if err := <-stopped; !errors.Is(err, tc.want) {
				t.Fatalf("Stop = %v, want %v", err, tc.want)
			}
			if got := conv.sentTexts(); !slices.Equal(got, tc.sent) {
				t.Fatalf("sent %q, want %q", got, tc.sent)
			}
		})
	}
}

func TestInterruptTurnThatFailedDoesNotCancelTheQueueWhenAOStopsTheTurn(t *testing.T) {
	restoring, finish := make(chan struct{}), make(chan struct{})
	conv := &heldStopConversation{newFakeConversation(), nil, make(chan struct{}), make(chan struct{}), func() { close(restoring); <-finish }}
	close(conv.release)
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()
	running, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "running", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.InterruptPreservingQueue(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	conv.interruptErr = ports.ErrChatInterruptRefused
	stopped := make(chan error, 1)
	go func() { stopped <- h.svc.InterruptTurn(ctx, testSession, running.ID) }()
	<-restoring
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateInterrupted})
	got := awaitSentTexts(conv.fakeConversation, 2)
	close(finish)
	if err := <-stopped; !errors.Is(err, ports.ErrChatInterruptRefused) {
		t.Fatalf("Stop = %v, want it refused", err)
	}
	if want := []string{"running", "queued"}; !slices.Equal(got, want) {
		t.Fatalf("sent %q, want %q", got, want)
	}
}

func TestInterruptTurnRejectsAnUnknownTurn(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	startRecordedTurn(t, h, conv, "long job", "provider-turn-1")

	err := h.svc.InterruptTurn(context.Background(), testSession, "not-a-turn")
	if !errors.Is(err, domain.ErrNoConversationTurn) {
		t.Fatalf("Stop for an unknown turn = %v, want ErrNoConversationTurn", err)
	}
	if got := conv.attemptCount(); got != 0 {
		t.Fatalf("provider interrupt attempts = %d, want 0", got)
	}
}

// Stop aimed at a message still waiting in the queue is not a Stop of the turn
// running ahead of it: that turn keeps running and the queue keeps its message.
func TestInterruptTurnForAQueuedMessageLeavesTheRunningTurnAlone(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	startRecordedTurn(t, h, conv, "long job", "provider-turn-1")
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "next", ClientMessageID: "client-next", Origin: domain.MessageOriginHuman,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue behind the running turn: turn=%+v err=%v", queued, err)
	}

	if err := h.svc.InterruptTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("Stop for a queued message = %v, want ErrNoActiveTurn", err)
	}
	if got := conv.attemptCount(); got != 0 {
		t.Fatalf("provider interrupt attempts = %d; Stop for a queued message reached the running turn", got)
	}
	snapshot := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true })
	states := turnStateByText(t, snapshot)
	if states["long job"] != domain.TurnStateRunning || states["next"] != domain.TurnStateQueued {
		t.Fatalf("turn states = %v, want the running turn running and the message still queued", states)
	}
}

func TestInterruptTurnOnInterruptHookRunsOnlyForConfirmedActiveTurn(t *testing.T) {
	t.Run("active targeted stop invokes hook once and repeated stop does not re-invoke", func(t *testing.T) {
		conv := newInterruptRecorder()
		h := newHarnessWithConversation(t, conv)
		ctx := context.Background()

		turn := startRecordedTurn(t, h, conv, "long job", "provider-turn-1")
		if err := h.svc.InterruptTurn(ctx, testSession, turn.ID); err != nil {
			t.Fatalf("Stop: %v", err)
		}
		if got := h.interruptHookSessions(); len(got) != 1 || got[0] != testSession {
			t.Fatalf("OnInterrupt sessions = %v, want [%s]", got, testSession)
		}

		conv.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateInterrupted,
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["long job"] == domain.TurnStateInterrupted
		})

		if err := h.svc.InterruptTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrTurnAlreadyStopped) {
			t.Fatalf("repeated Stop = %v, want ErrTurnAlreadyStopped", err)
		}
		if got := h.interruptHookSessions(); len(got) != 1 {
			t.Fatalf("repeated Stop invoked OnInterrupt again: %v", got)
		}
	})

	t.Run("stale stop for finished turn never cancels newer active turn", func(t *testing.T) {
		conv := newInterruptRecorder()
		h := newHarnessWithConversation(t, conv)
		ctx := context.Background()

		first := startRecordedTurn(t, h, conv, "first", "provider-turn-1")
		conv.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateCompleted,
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first"] == domain.TurnStateCompleted
		})
		startRecordedTurn(t, h, conv, "second", "provider-turn-2")

		if err := h.svc.InterruptTurn(ctx, testSession, first.ID); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
			t.Fatalf("stale Stop = %v, want ErrNoActiveTurn", err)
		}
		if got := h.interruptHookSessions(); len(got) != 0 {
			t.Fatalf("stale Stop invoked OnInterrupt: %v", got)
		}
	})

	t.Run("unknown turn, queued turn, and idle untargeted stop do not invoke hook", func(t *testing.T) {
		conv := newInterruptRecorder()
		h := newHarnessWithConversation(t, conv)
		ctx := context.Background()

		if err := h.svc.Interrupt(ctx, testSession); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
			t.Fatalf("idle Interrupt = %v, want ErrNoActiveTurn", err)
		}
		if got := h.interruptHookSessions(); len(got) != 0 {
			t.Fatalf("idle Interrupt invoked OnInterrupt: %v", got)
		}

		startRecordedTurn(t, h, conv, "running", "provider-turn-1")
		queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "queued", ClientMessageID: "client-queued", Origin: domain.MessageOriginHuman,
		})
		if err != nil || queued.State != domain.TurnStateQueued {
			t.Fatalf("queue message: turn=%+v err=%v", queued, err)
		}

		if err := h.svc.InterruptTurn(ctx, testSession, "unknown-turn"); !errors.Is(err, domain.ErrNoConversationTurn) {
			t.Fatalf("unknown turn Stop = %v, want ErrNoConversationTurn", err)
		}
		if err := h.svc.InterruptTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
			t.Fatalf("queued turn Stop = %v, want ErrNoActiveTurn", err)
		}
		if got := h.interruptHookSessions(); len(got) != 0 {
			t.Fatalf("rejected Stops invoked OnInterrupt: %v", got)
		}
	})
}

func TestInterruptPreservingQueueKeepsQueuedHumanFollowUpForStuckReport(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	startRecordedTurn(t, h, conv, "active work", "provider-turn-1")
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "human follow-up", ClientMessageID: "client-human-followup", Origin: domain.MessageOriginHuman,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue human follow-up: turn=%+v err=%v", queued, err)
	}

	if err := h.svc.InterruptPreservingQueue(ctx, testSession); err != nil {
		t.Fatalf("InterruptPreservingQueue: %v", err)
	}
	stuck, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "worker stuck report",
		ClientMessageID: "report-batch:stuck-1",
		Origin:          domain.MessageOriginAutomation,
	})
	if err != nil || stuck.State != domain.TurnStateQueued {
		t.Fatalf("queue stuck report: turn=%+v err=%v", stuck, err)
	}

	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1",
		TurnState:      domain.TurnStateInterrupted,
	})

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		states := turnStateByText(t, s)
		return states["active work"] == domain.TurnStateInterrupted &&
			states["human follow-up"] == domain.TurnStateRunning
	})
	states := turnStateByText(t, snapshot)
	if states["human follow-up"] == domain.TurnStateInterrupted {
		t.Fatalf("human follow-up was marked interrupted: %v", states)
	}

	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-2",
		TurnState:      domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["human follow-up"] == domain.TurnStateCompleted
	})

	dispatched := conv.sentTexts()
	if len(dispatched) != 2 {
		t.Fatalf("dispatched turns = %d (%v), want 2", len(dispatched), dispatched)
	}
	if got := strings.Count(strings.Join(dispatched, "\n"), "human follow-up"); got != 1 {
		t.Fatalf("human follow-up dispatched %d times in %v, want 1", got, dispatched)
	}
	if got := strings.Count(strings.Join(dispatched, "\n"), "worker stuck report"); got != 1 {
		t.Fatalf("worker stuck report dispatched %d times in %v, want 1", got, dispatched)
	}
}

func TestExplicitStopStillCancelsQueuedHumanFollowUp(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	active := startRecordedTurn(t, h, conv, "active work", "provider-turn-1")
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued human", ClientMessageID: "client-queued-human", Origin: domain.MessageOriginHuman,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue human follow-up: turn=%+v err=%v", queued, err)
	}

	if err := h.svc.InterruptTurn(ctx, testSession, active.ID); err != nil {
		t.Fatalf("explicit Stop: %v", err)
	}
	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1",
		TurnState:      domain.TurnStateInterrupted,
	})

	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		states := turnStateByText(t, s)
		return states["active work"] == domain.TurnStateInterrupted &&
			states["queued human"] == domain.TurnStateInterrupted
	})
	if got := conv.sendCallCount(); got != 1 {
		t.Fatalf("dispatched turns = %d, want 1", got)
	}
}

func TestInterruptPreservingQueueHoldsQueueOnFailedTurn(t *testing.T) {
	conv := newInterruptRecorder()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	startRecordedTurn(t, h, conv, "active work", "provider-turn-1")
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "human follow-up", ClientMessageID: "client-human-followup", Origin: domain.MessageOriginHuman,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue human follow-up: turn=%+v err=%v", queued, err)
	}

	if err := h.svc.InterruptPreservingQueue(ctx, testSession); err != nil {
		t.Fatalf("InterruptPreservingQueue: %v", err)
	}
	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1",
		TurnState:      domain.TurnStateFailed,
		Err:            errors.New("provider failure"),
	})

	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["active work"] == domain.TurnStateFailed
	})
	assertTurnStaysQueued(t, h, "human follow-up")
	if got := conv.sendCallCount(); got != 1 {
		t.Fatalf("dispatched turns = %d, want 1", got)
	}
}

func TestInterruptTurnLeavesParkedQueueAloneWhileIdle(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	relayParked(t, h, "first", "parked-first")
	relayParked(t, h, "second", "parked-second")
	head, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.InterruptTurn(ctx, testSession, head.TurnID); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("Stop for a parked message = %v, want ErrNoActiveTurn", err)
	}
	if got := queuedTurns(t, h); got != 2 {
		t.Fatalf("remaining queued turns = %d, want both parked messages", got)
	}
}
