package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// exitedRelayHarness is agent-orchestrator-2 after a relaunch: a chat session
// whose agent was idle when the app quit, so it has no controller and no sleep
// marker. relay is a fresh service, as after the relaunch, whose wake starts
// the agent once released.
func exitedRelayHarness(t *testing.T) (*harness, *chatsvc.Service, *fakeConversation, chan struct{}, *atomic.Int32) {
	t.Helper()
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	resumed := newFakeConversation()
	var nextID atomic.Int32
	relay := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers:  fakeRegistry{driver: fakeDriver{conv: resumed}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return fmt.Sprintf("exited-wake-%d", nextID.Add(1)) },
	})
	t.Cleanup(func() { _ = relay.Stop(context.Background(), testSession) })
	release := make(chan struct{})
	wakes := &atomic.Int32{}
	relay.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		wakes.Add(1)
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found {
			return fmt.Errorf("read session: found=%v, err=%w", found, err)
		}
		if _, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil); err != nil {
			return err
		}
		_, err = relay.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: rec.Metadata.ProviderConversationID,
		})
		return err
	})
	return h, relay, resumed, release, wakes
}

func TestRelayToAnExitedChatSessionWakesItAndDeliversTheMessage(t *testing.T) {
	h, relay, resumed, release, wakes := exitedRelayHarness(t)
	ctx := context.Background()
	turnID, err := relay.RelaySessionChatTurn(ctx, testSession, "[from agent-orchestrator-4] carry on", "", ports.MessageDeliveryOptions{SenderSessionID: "agent-orchestrator-4", WakeIfExited: true})
	if err != nil || turnID == "" {
		t.Fatalf("relay to an exited session = %q, %v; want it queued", turnID, err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || rec.HibernatedAt == nil {
		t.Fatalf("session marker = %v, %v; want it asleep until the wake", rec.HibernatedAt, err)
	}
	if got := resumed.sentTexts(); len(got) != 0 {
		t.Fatalf("message reached the agent before it woke: %v", got)
	}
	close(release)
	deadline := time.Now().Add(2 * time.Second)
	for len(resumed.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := resumed.sentTexts(); len(got) != 1 || got[0] != "[from agent-orchestrator-4] carry on" {
		t.Fatalf("delivered = %v, want the queued message once the agent is up", got)
	}
	if wakes.Load() != 1 {
		t.Fatalf("wakes = %d, want 1", wakes.Load())
	}
}

// An agent that exits again right after a wake is not restarted by every
// message: one wake per session per five minutes, as report delivery does.
func TestRelayWakesAnExitedChatSessionAtMostOnceEveryFiveMinutes(t *testing.T) {
	h, relay, resumed, release, wakes := exitedRelayHarness(t)
	ctx := context.Background()
	close(release)
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "first", "", ports.MessageDeliveryOptions{WakeIfExited: true}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(resumed.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if err := relay.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.advance(4 * time.Minute)
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "second", "", ports.MessageDeliveryOptions{WakeIfExited: true}); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("relay within five minutes of a wake = %v, want ErrNoController", err)
	}
	h.advance(2 * time.Minute)
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "third", "", ports.MessageDeliveryOptions{WakeIfExited: true}); err != nil {
		t.Fatalf("relay after five minutes = %v, want it queued and the agent woken", err)
	}
	for wakes.Load() < 2 && time.Now().Before(deadline.Add(2*time.Second)) {
		time.Sleep(10 * time.Millisecond)
	}
	if wakes.Load() != 2 {
		t.Fatalf("wakes = %d, want 2", wakes.Load())
	}
}

// AO's own relays (a CI nudge, a review comment) leave an exited agent to its
// resume rules: only a message someone sent wakes it.
func TestAnAutomatedRelayDoesNotWakeAnExitedChatSession(t *testing.T) {
	h, relay, _, release, wakes := exitedRelayHarness(t)
	close(release)
	ctx := context.Background()
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "CI failed", "", ports.MessageDeliveryOptions{}); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("automated relay to an exited session = %v, want ErrNoController", err)
	}
	rec, _, _ := h.st.GetSession(ctx, testSession)
	if rec.HibernatedAt != nil || wakes.Load() != 0 {
		t.Fatalf("marker = %v, wakes = %d; want neither", rec.HibernatedAt, wakes.Load())
	}
}

func TestRelayToATerminatedChatSessionIsRefusedAndWakesNothing(t *testing.T) {
	h, relay, _, release, wakes := exitedRelayHarness(t)
	close(release)
	ctx := context.Background()
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rec.IsTerminated = true
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "hello?", "", ports.MessageDeliveryOptions{WakeIfExited: true}); err == nil {
		t.Fatal("relay to a terminated session succeeded")
	}
	rec, _, _ = h.st.GetSession(ctx, testSession)
	if rec.HibernatedAt != nil || wakes.Load() != 0 {
		t.Fatalf("terminated session marker = %v, wakes = %d; want neither", rec.HibernatedAt, wakes.Load())
	}
}

// A move stops the agent and takes the chat's queue with it, so a message
// queued here afterwards would be left behind, and waking the agent would undo
// a move to AO Cloud.
func TestRelayToAMovingChatSessionIsRefusedAndWakesNothing(t *testing.T) {
	for name, move := range map[string]func(*harness) error{
		"to another computer": func(h *harness) error {
			return h.st.RecordPendingTransfer(context.Background(), testSession, domain.SessionMovedTo{TransferID: "transfer-1", HostID: "h_other", Label: "other"}, h.now())
		},
		"to AO Cloud": func(h *harness) error {
			started, err := h.st.SetSessionMoveStarted(context.Background(), testSession, "move-1", h.now())
			if err == nil && !started {
				err = errors.New("move not recorded")
			}
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			h, relay, _, release, wakes := exitedRelayHarness(t)
			close(release)
			if err := move(h); err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			if _, err := relay.RelaySessionChatTurn(ctx, testSession, "hello?", "", ports.MessageDeliveryOptions{WakeIfExited: true}); !errors.Is(err, chatsvc.ErrNoController) {
				t.Fatalf("relay to a moving session = %v, want ErrNoController", err)
			}
			rec, _, _ := h.st.GetSession(ctx, testSession)
			if rec.HibernatedAt != nil || wakes.Load() != 0 {
				t.Fatalf("marker = %v, wakes = %d; want neither", rec.HibernatedAt, wakes.Load())
			}
		})
	}
}

// A message queued for a sleeping agent during daemon startup waits there: the
// wake resumes the agent, and a Codex resume holds the operation gate startup
// takes exclusively (the 12:41 relaunch never bound its port). It is
// delivered once startup ends.
func TestBackgroundWakeWaitsForStartupToEnd(t *testing.T) {
	_, relay, resumed, release, wakes := exitedRelayHarness(t)
	close(release)
	startup := make(chan struct{})
	relay.SetStartupGate(startup)
	ctx := context.Background()
	if _, err := relay.RelaySessionChatTurn(ctx, testSession, "after startup", "", ports.MessageDeliveryOptions{WakeIfExited: true}); err != nil {
		t.Fatalf("relay during startup = %v, want it queued", err)
	}
	time.Sleep(200 * time.Millisecond)
	if wakes.Load() != 0 {
		t.Fatalf("wakes during startup = %d, want none until it ends", wakes.Load())
	}
	close(startup)
	deadline := time.Now().Add(2 * time.Second)
	for len(resumed.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := resumed.sentTexts(); len(got) != 1 || got[0] != "after startup" {
		t.Fatalf("delivered = %v, want the queued message once startup ended", got)
	}
}

func TestRelayDuringAMergeArchiveIsNotAcceptedOnceItsAgentStopped(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wakes := &atomic.Int32{}
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakes.Add(1)
		return errors.New("archived")
	})
	release, ok, err := h.svc.BeginMergeArchive(ctx, testSession, nil)
	if err != nil || !ok {
		t.Fatalf("BeginMergeArchive = %v, %v; want true, nil", ok, err)
	}
	if err := h.svc.StopChat(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	relayed := make(chan error, 1)
	go func() {
		_, err := h.svc.RelaySessionChatTurn(ctx, testSession, "one more thing", "c-late", ports.MessageDeliveryOptions{WakeIfExited: true})
		relayed <- err
	}()
	select {
	case err := <-relayed:
		t.Fatalf("relay answered %v while its session was being archived, want it to wait", err)
	case <-time.After(50 * time.Millisecond):
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rec.IsTerminated = true
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	release()
	if err := <-relayed; !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("relay to the archived session = %v, want ErrNoController", err)
	}
	if _, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "c-late"); err != nil || found || wakes.Load() != 0 {
		t.Fatalf("message recorded = %v (%v), wakes = %d; want neither", found, err, wakes.Load())
	}
}
