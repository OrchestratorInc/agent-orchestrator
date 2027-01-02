package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sqlite "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type receiptConversation struct {
	*terminatingConversation
	ack     func(string) error
	eventMu sync.Mutex
}

func (c *receiptConversation) Close() error {
	c.eventMu.Lock()
	defer c.eventMu.Unlock()
	return c.fakeConversation.Close()
}

func (c *receiptConversation) emit(events ...ports.ChatEvent) {
	c.eventMu.Lock()
	defer c.eventMu.Unlock()
	c.fakeConversation.emit(events...)
}

func (c *receiptConversation) AcknowledgeProviderEvent(_ context.Context, id string) error {
	return c.ack(id)
}

type flakyReceiptStore struct {
	chatsvc.Store
	failures atomic.Int32 // -1 fails permanently; positive counts transient failures.
}

func (s *flakyReceiptStore) ProjectProviderEvent(
	ctx context.Context, conversationID string, session domain.SessionID,
	generation, providerEventID, method, payloadJSON string, now time.Time,
	project func(context.Context) error,
) (bool, error) {
	return s.Store.ProjectProviderEvent(ctx, conversationID, session, generation,
		providerEventID, method, payloadJSON, now, func(txCtx context.Context) error {
			if err := project(txCtx); err != nil {
				return err
			}
			if method == string(ports.ChatEventMessageDelta) && s.failures.Load() != 0 {
				if s.failures.Load() > 0 {
					s.failures.Add(-1)
				}
				return errors.New("injected event transaction rollback")
			}
			return nil
		})
}

func TestPersistentProjectionNeverAcknowledgesPastFailedOutput(t *testing.T) {
	for _, failures := range []int32{1, -1} {
		name := "transient failure retries in order"
		if failures < 0 {
			name = "permanent failure detaches without acknowledging completion"
		}
		t.Run(name, func(t *testing.T) {
			acknowledged := make(chan string, 4)
			conv := &receiptConversation{
				terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()},
				ack:                     func(id string) error { acknowledged <- id; return nil },
			}
			h := newHarnessWithConversationAndStore(t, conv, func(st *sqlite.Store) chatsvc.Store {
				flaky := &flakyReceiptStore{Store: st}
				flaky.failures.Store(failures)
				return flaky
			})
			turn, err := h.ctrl.Send(context.Background(), ports.ChatUserMessage{Text: "first"})
			if err != nil {
				t.Fatal(err)
			}
			conv.emit(
				ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
				ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "answer", ProviderEventID: "output", Delta: "retained answer"},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "completion", TurnState: domain.TurnStateCompleted},
			)
			if failures > 0 {
				for _, want := range []string{"output", "completion"} {
					select {
					case got := <-acknowledged:
						if got != want {
							t.Fatalf("ack %q, want %q", got, want)
						}
					case <-time.After(3 * time.Second):
						t.Fatalf("missing ack %s", want)
					}
				}
				snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
					return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
				})
				if len(snapshot.Messages) != 2 || snapshot.Messages[1].Text != "retained answer" {
					t.Fatalf("acknowledged without exactly-once output: %+v", snapshot.Messages)
				}
				return
			}
			done := make(chan struct{})
			go func() { h.ctrl.Wait(); close(done) }()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("failed projection did not detach")
			}
			select {
			case id := <-acknowledged:
				t.Fatalf("acknowledged past failed output: %s", id)
			default:
			}
			if conv.terminated.Load() {
				t.Fatal("projection failure destroyed replay owner")
			}
			snapshot, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
			if err != nil || len(snapshot.Turns) != 1 || snapshot.Turns[0].State != domain.TurnStateRunning {
				t.Fatalf("failed projection falsely settled turn: %+v, %v", snapshot.Turns, err)
			}
			if err := h.svc.Stop(context.Background(), testSession); err != nil || h.hostStops.Load() != 1 {
				t.Fatalf("explicit stop after failed attachment did not destroy host: calls=%d err=%v", h.hostStops.Load(), err)
			}
		})
	}
}

func TestPersistentCompletionIsAcknowledgedBeforeQueuedTurnDispatch(t *testing.T) {
	for _, ackFails := range []bool{false, true} {
		name := "acknowledged"
		if ackFails {
			name = "ack failure retains queue"
		}
		t.Run(name, func(t *testing.T) {
			var acknowledged, dispatchedBeforeAck atomic.Bool
			conv := &receiptConversation{
				terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()},
				ack: func(id string) error {
					if id == "completion" {
						if ackFails {
							return errors.New("connection lost before ack")
						}
						acknowledged.Store(true)
					}
					return nil
				},
			}
			conv.onSend = func(id string) {
				if id == "provider-turn-2" && !acknowledged.Load() {
					dispatchedBeforeAck.Store(true)
				}
			}
			h := newHarnessWithConversation(t, conv)
			ctx := context.Background()
			turn, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "first"})
			if err != nil {
				t.Fatal(err)
			}
			conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
			})
			queued, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "second"})
			if err != nil || queued.State != domain.TurnStateQueued {
				t.Fatalf("queue: %+v, %v", queued, err)
			}
			conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "completion", TurnState: domain.TurnStateCompleted})
			if ackFails {
				done := make(chan struct{})
				go func() { h.ctrl.Wait(); close(done) }()
				select {
				case <-done:
				case <-time.After(3 * time.Second):
					t.Fatal("ack failure did not detach")
				}
				if len(conv.sentTexts()) != 1 || conv.terminated.Load() {
					t.Fatal("ack failure dispatched queued work or destroyed provider")
				}
			} else {
				h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
					return turnStateByText(t, s)["second"] == domain.TurnStateRunning
				})
			}
			if dispatchedBeforeAck.Load() {
				t.Fatal("queued turn dispatched before previous completion was acknowledged")
			}
		})
	}
}

type failingConfigOptionsNoteStore struct{ chatsvc.Store }

func (failingConfigOptionsNoteStore) NoteConfigOptionsChanged(context.Context, string, time.Time) error {
	return errors.New("injected revision write failure")
}

func TestPersistentProjectionContinuesPastFailedConfigOptionsNote(t *testing.T) {
	acknowledged := make(chan string, 4)
	conv := &receiptConversation{
		terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()},
		ack:                     func(id string) error { acknowledged <- id; return nil },
	}
	h := newHarnessWithConversationAndStore(t, conv, func(st *sqlite.Store) chatsvc.Store {
		return failingConfigOptionsNoteStore{Store: st}
	})
	turn, err := h.ctrl.Send(context.Background(), ports.ChatUserMessage{Text: "first"})
	if err != nil {
		t.Fatal(err)
	}
	conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventConfigOptions, ProviderEventID: "options"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "completion", TurnState: domain.TurnStateCompleted},
	)
	for _, want := range []string{"options", "completion"} {
		select {
		case got := <-acknowledged:
			if got != want {
				t.Fatalf("ack %q, want %q", got, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("missing ack %s: a failed refresh hint stopped projection", want)
		}
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	if conv.terminated.Load() {
		t.Fatal("a failed refresh hint destroyed the provider")
	}
}

func TestProviderPreservationReportRequiresLiveController(t *testing.T) {
	provider := &terminatingConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, provider)
	if !h.svc.PreservesProviderOnRestart(testSession) || h.svc.PreservesProviderOnRestart("missing") {
		t.Fatal("preservation report does not match established ownership")
	}
	h.svc.StopAll(context.Background())
	if h.hostStops.Load() != 0 {
		t.Fatal("daemon shutdown destroyed persistent ownership")
	}
	if h.svc.PreservesProviderOnRestart(testSession) {
		t.Fatal("missing controller advertised live ownership")
	}
	if err := h.svc.Stop(context.Background(), testSession); err != nil || h.hostStops.Load() != 1 {
		t.Fatalf("explicit stop with no registered controller: calls=%d err=%v", h.hostStops.Load(), err)
	}
	ordinary := newHarness(t)
	if ordinary.svc.PreservesProviderOnRestart(testSession) {
		t.Fatal("ordinary conversation advertised persistent ownership")
	}
}

func TestPersistentTransportFailureRetainsWorkForReconnect(t *testing.T) {
	provider := &terminatingConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, provider)
	ctx := context.Background()
	turn, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "running"})
	if err != nil {
		t.Fatal(err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
	})
	if _, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "queued"}); err != nil {
		t.Fatal(err)
	}
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventControllerState, ControllerState: ports.ChatControllerStopped,
		Err: ports.ErrChatRecoveryInconclusive,
	})
	_ = provider.Close()
	h.ctrl.Wait()
	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	states := turnStateByText(t, snapshot)
	if states["running"] != domain.TurnStateRunning || states["queued"] != domain.TurnStateQueued {
		t.Fatalf("transport failure settled surviving provider work: %v", states)
	}
	if h.ctrl.State() != ports.ChatControllerStopped || provider.terminated.Load() {
		t.Fatal("lost controller remained live or terminated its persistent provider")
	}
}

func TestStopKeepsItsQueueCutoffAcrossADaemonRestart(t *testing.T) {
	for _, restart := range []string{"live", "live after the turn settled", "cold"} {
		t.Run(restart, func(t *testing.T) { testStopAcrossRestart(t, restart) })
	}
}

type stoppedLiveConversation struct {
	*liveReconnectedConversation
	stopped string
}

func (c *stoppedLiveConversation) UnfinishedStop() (string, bool) { return c.stopped, false }

func testStopAcrossRestart(t *testing.T, restart string) {
	ctx := context.Background()
	st := openStore(t)
	var ids atomic.Int32
	start := func(provider ports.ChatConversation, resume string) (*chatsvc.Service, *harness) {
		t.Helper()
		svc := chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers: fakeRegistry{driver: fakeDriver{conv: provider}},
			Log:     slog.New(slog.DiscardHandler), NewID: func() string { return fmt.Sprintf("stop-restart-%d", ids.Add(1)) },
		})
		t.Cleanup(func() { svc.StopAll(ctx) })
		ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: resume,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		return svc, &harness{st: st, svc: svc, ctrl: ctrl}
	}
	before := &terminatingConversation{fakeConversation: newFakeConversation()}
	first, h := start(before, "")
	turn, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "running"})
	if err != nil {
		t.Fatal(err)
	}
	before.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["running"] == domain.TurnStateRunning
	})
	if _, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "before stop"}); err != nil {
		t.Fatal(err)
	}
	if err := h.ctrl.Interrupt(ctx); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}
	if err := first.InterruptTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatalf("InterruptTurn: %v", err)
	}
	if kept, err := st.QueueStops(ctx, h.ctrl.ConversationID()); err != nil || len(kept) != 2 || kept[0].Harness != "" || kept[1].Harness == "" {
		t.Fatalf("kept cutoffs = %+v, %v; want the untargeted Stop and the targeted one", kept, err)
	}
	if _, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "after stop"}); err != nil {
		t.Fatal(err)
	}
	first.StopAll(ctx)

	var after interface {
		ports.ChatConversation
		emit(...ports.ChatEvent)
		sentTexts() []string
	}
	fake := newFakeConversation()
	fake.turnSeq = 1
	after = &stoppedLiveConversation{
		liveReconnectedConversation: &liveReconnectedConversation{nativeHistoryConversation: &nativeHistoryConversation{fakeConversation: fake}},
		stopped:                     turn.ProviderTurnID,
	}
	if restart == "live" {
		// The refusal reached the provider, but the first daemon died before recording it.
		if err := st.UpsertActivity(ctx, h.ctrl.ConversationID(), turn.ProviderTurnID, domain.ConversationActivity{
			ID: "open-approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending, RequestID: "open-approval",
		}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if restart != "live" {
		if err := st.SettleTurn(ctx, h.ctrl.ConversationID(), turn.ProviderTurnID, domain.TurnStateInterrupted, "", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if restart == "cold" {
		after = fake
	}
	_, h = start(after, before.ProviderConversationID())
	if pending, err := st.HasPendingConversationInteractions(ctx, h.ctrl.ConversationID()); err != nil || pending {
		t.Fatalf("stopped turn's approval still open = %v, %v; it blocks a new provider", pending, err)
	}
	if restart == "live" {
		after.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateInterrupted,
		})
	}
	want := "after stop"
	if restart == "cold" {
		want = "next"
		if _, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: want}); err != nil {
			t.Fatal(err)
		}
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		states := turnStateByText(t, s)
		return states["before stop"] != domain.TurnStateQueued && states[want] == domain.TurnStateRunning
	})
	if kept, err := st.QueueStops(ctx, h.ctrl.ConversationID()); err != nil || len(kept) != 0 {
		t.Fatalf("applied cutoffs still kept: %+v, %v", kept, err)
	}
	if restart == "cold" {
		if _, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "held"}); err != nil {
			t.Fatal(err)
		}
		after.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateFailed, Err: errors.New("provider error"),
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)[want] == domain.TurnStateFailed
		})
		assertTurnStaysQueued(t, h, "held")
	}
	// A turn reads as running just before the provider receives it.
	for deadline := time.Now().Add(5 * time.Second); len(after.sentTexts()) == 0 && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	if got := after.sentTexts(); len(got) != 1 || got[0] != want {
		t.Fatalf("provider received %q, want only %q", got, want)
	}
}
