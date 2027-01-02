package chat_test

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func relayParked(t *testing.T, h *harness, text, clientID string) {
	t.Helper()
	if _, err := h.svc.RelaySessionChatTurn(ports.WithParked(context.Background()), testSession, text, clientID, ports.MessageDeliveryOptions{}); err != nil {
		t.Fatalf("parked relay %q: %v", text, err)
	}
}

func settleBriefly() { time.Sleep(50 * time.Millisecond) }

// injectReviews turns on the session's review auto-inject, without which queued
// review feedback is cancelled instead of delivered.
func injectReviews(t *testing.T, h *harness) {
	t.Helper()
	if ok, err := h.st.SetSessionAutoInjectReview(context.Background(), testSession, true, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("SetSessionAutoInjectReview: ok=%v err=%v", ok, err)
	}
}

func TestParkedRelaysWaitAndGoWithTheUsersNextMessage(t *testing.T) {
	h := newHarness(t)
	injectReviews(t, h)
	relayParked(t, h, "CI is failing", domain.SCMFeedbackClientIDPrefix+"ci")
	relayParked(t, h, "New review comment", domain.ReviewFeedbackClientIDPrefix+"c:0")
	settleBriefly()
	if n := len(h.conv.sentTexts()); n != 0 {
		t.Fatalf("parked relays started %d turns on an idle agent", n)
	}

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "please also bump the version", ClientMessageID: "typed", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 1 })
	items := parseDeliveredBatch(t, h.conv.sentTexts()[0])
	if len(items) != 3 || items[0].Text != "please also bump the version" || items[1].Text != "CI is failing" || items[2].Text != "New review comment" {
		t.Fatalf("the user's message should carry the parked items, typed first: %+v", items)
	}
}

func TestReleaseQueuedStartsOneTurnWithEveryParkedItem(t *testing.T) {
	h := newHarness(t)
	injectReviews(t, h)
	for i, text := range []string{"CI is failing", "comment one", "comment two"} {
		relayParked(t, h, text, domain.ReviewFeedbackClientIDPrefix+string(rune('a'+i)))
	}
	if err := h.svc.ReleaseQueued(context.Background(), testSession); err != nil {
		t.Fatal(err)
	}
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 1 })
	if items := parseDeliveredBatch(t, h.conv.sentTexts()[0]); len(items) != 3 {
		t.Fatalf("one turn should carry all three: %+v", items)
	}
	settleBriefly()
	if n := len(h.conv.sentTexts()); n != 1 {
		t.Fatalf("provider inputs = %d, want 1", n)
	}
}

func TestReleaseQueuedOnABusyAgentWaitsForTheTurnToEnd(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	relayParked(t, h, "CI is failing", domain.SCMFeedbackClientIDPrefix+"ci")
	if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	settleBriefly()
	if n := len(h.conv.sentTexts()); n != 1 {
		t.Fatalf("release interrupted a running turn: %d inputs", n)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	if got := h.conv.sentTexts()[1]; got != "CI is failing" {
		t.Fatalf("turn end delivered %q", got)
	}
}

func TestParkedRelayDoesNotWakeAHibernatedSession(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}
	var wakes atomic.Int32
	h.svc.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		wakes.Add(1)
		<-ctx.Done()
		return ctx.Err()
	})
	relayParked(t, h, "CI is failing", domain.SCMFeedbackClientIDPrefix+"ci")
	settleBriefly()
	if n := wakes.Load(); n != 0 {
		t.Fatalf("a parked relay woke the session %d times", n)
	}
	if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for wakes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if wakes.Load() == 0 {
		t.Fatal("release did not wake the hibernated session")
	}
}

func TestComposerDraftClearCallsTheHookOnce(t *testing.T) {
	h := newHarness(t)
	var cleared []domain.SessionID
	h.svc.SetDraftClearedHook(func(id domain.SessionID) { cleared = append(cleared, id) })
	h.svc.SetComposerDraft(testSession, "", true)
	h.svc.SetComposerDraft(testSession, "", true) // a repeat report only extends it
	if !h.svc.HasComposerDraft(testSession) || len(cleared) != 0 {
		t.Fatalf("draft = %v, cleared = %v", h.svc.HasComposerDraft(testSession), cleared)
	}
	h.svc.SetComposerDraft(testSession, "", false)
	h.svc.SetComposerDraft(testSession, "", false) // nothing left to clear
	if h.svc.HasComposerDraft(testSession) || len(cleared) != 1 || cleared[0] != testSession {
		t.Fatalf("draft = %v, cleared = %v; want one clear", h.svc.HasComposerDraft(testSession), cleared)
	}
}

func TestComposerDraftHoldsUntilEveryComposerClears(t *testing.T) {
	h := newHarness(t)
	cleared := 0
	h.svc.SetDraftClearedHook(func(domain.SessionID) { cleared++ })
	for _, composer := range []string{"desktop", "phone", ""} {
		h.svc.SetComposerDraft(testSession, composer, true)
	}
	h.svc.SetComposerDraft(testSession, "phone", false)
	h.svc.SetComposerDraft(testSession, "", false)
	if !h.svc.HasComposerDraft(testSession) || cleared != 0 {
		t.Fatalf("draft = %v, cleared = %d; the desktop's text must still hold", h.svc.HasComposerDraft(testSession), cleared)
	}
	h.svc.SetComposerDraft(testSession, "phone", true)
	h.svc.ExpireComposerDraft(testSession, "desktop")
	if !h.svc.HasComposerDraft(testSession) || cleared != 0 {
		t.Fatalf("draft = %v, cleared = %d; the phone's text must outlive the desktop's expiry", h.svc.HasComposerDraft(testSession), cleared)
	}
	h.svc.SetComposerDraft(testSession, "phone", false)
	if h.svc.HasComposerDraft(testSession) || cleared != 1 {
		t.Fatalf("draft = %v, cleared = %d; want one clear", h.svc.HasComposerDraft(testSession), cleared)
	}
}

func TestReleaseDuringShutdownKeepsTheParkedMessages(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}
	var wakes atomic.Int32
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakes.Add(1)
		return fmt.Errorf("wake: %w", context.Canceled)
	})
	relayParked(t, h, "CI is failing", domain.SCMFeedbackClientIDPrefix+"ci")
	if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for wakes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	settleBriefly()
	snapshot := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true })
	if state := turnStateByText(t, snapshot)["CI is failing"]; state != domain.TurnStateQueued {
		t.Fatalf("parked message = %s after a wake stopped by shutdown, want it kept queued", state)
	}
}
