package chat_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// deliveryCheck answers the queue's revalidation from a fixed verdict per
// client message id and records which ids it was asked about.
type deliveryCheck struct {
	mu         sync.Mutex
	stale      map[string]bool
	err        error
	checked    []string
	droppedIDs []string
}

func (c *deliveryCheck) check(_ context.Context, _ domain.SessionID, clientMessageID string) (bool, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.checked = append(c.checked, clientMessageID)
	if c.err != nil {
		return false, "", c.err
	}
	if c.stale[clientMessageID] {
		return true, "the review thread was resolved", nil
	}
	return false, "", nil
}

func (c *deliveryCheck) dropped(_ context.Context, _ domain.SessionID, clientMessageID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.droppedIDs = append(c.droppedIDs, clientMessageID)
	return nil
}

func (c *deliveryCheck) wasDropped(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, got := range c.droppedIDs {
		if got == id {
			return true
		}
	}
	return false
}

func (c *deliveryCheck) wasChecked(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, got := range c.checked {
		if got == id {
			return true
		}
	}
	return false
}

func queueBehindRunningTurn(t *testing.T, h *harness, msgs ...ports.ChatUserMessage) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "long running turn", ClientMessageID: "busy-turn", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	for _, msg := range msgs {
		turn, err := h.svc.Send(ctx, testSession, msg)
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("queue %q: turn=%+v err=%v", msg.ClientMessageID, turn, err)
		}
	}
}

func finishRunningTurn(h *harness) {
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
}

// inTranscript reports whether a message is still listed. A queued message
// that is cancelled before dispatch, by a person in the dock or by the
// delivery check, leaves the transcript.
func inTranscript(snapshot store.ConversationSnapshot, clientMessageID string) bool {
	for _, message := range snapshot.Messages {
		if message.ClientMessageID == clientMessageID {
			return true
		}
	}
	return false
}

func TestStaleQueuedNudgeIsDroppedInsteadOfDelivered(t *testing.T) {
	h := newHarness(t)
	check := &deliveryCheck{stale: map[string]bool{"pr-nudge:stale": true}}
	h.svc.SetQueuedDeliveryCheck(check.check, check.dropped)
	queueBehindRunningTurn(t, h,
		ports.ChatUserMessage{Text: "resolved thread feedback", ClientMessageID: "pr-nudge:stale", Origin: domain.MessageOriginAutomation},
		ports.ChatUserMessage{Text: "failing CI feedback", ClientMessageID: "pr-nudge:live", Origin: domain.MessageOriginAutomation},
	)
	finishRunningTurn(h)
	// The returned snapshot itself must show the cancellation: one loaded just
	// before the cancel committed would still list the stale row.
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(h.conv.sentTexts()) == 2 && !inTranscript(s, "pr-nudge:stale")
	})
	delivered := h.conv.sentTexts()[1]
	if strings.Contains(delivered, "resolved thread feedback") {
		t.Fatalf("a nudge that no longer applies reached the agent: %q", delivered)
	}
	if !strings.Contains(delivered, "failing CI feedback") {
		t.Fatalf("a nudge that still applies was not delivered: %q", delivered)
	}
	if inTranscript(snapshot, "pr-nudge:stale") {
		t.Fatal("the dropped nudge is still listed as a queued message")
	}
	if !inTranscript(snapshot, "pr-nudge:live") {
		t.Fatal("the delivered nudge is missing from the transcript")
	}
	if !check.wasDropped("pr-nudge:stale") || check.wasDropped("pr-nudge:live") {
		t.Fatalf("drop reports = %v, want exactly the cancelled nudge", check.droppedIDs)
	}
}

func TestQueuedNudgeIsDeliveredWhenTheCheckFails(t *testing.T) {
	h := newHarness(t)
	check := &deliveryCheck{stale: map[string]bool{"pr-nudge:x": true}, err: errors.New("store unavailable")}
	h.svc.SetQueuedDeliveryCheck(check.check, check.dropped)
	queueBehindRunningTurn(t, h,
		ports.ChatUserMessage{Text: "review feedback", ClientMessageID: "pr-nudge:x", Origin: domain.MessageOriginAutomation},
	)
	finishRunningTurn(h)
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	if !strings.Contains(h.conv.sentTexts()[1], "review feedback") {
		t.Fatalf("a failed check must deliver as before: %q", h.conv.sentTexts()[1])
	}
}

func TestQueuedHumanMessageIsNeverRevalidated(t *testing.T) {
	h := newHarness(t)
	check := &deliveryCheck{stale: map[string]bool{"typed-by-person": true}}
	h.svc.SetQueuedDeliveryCheck(check.check, check.dropped)
	queueBehindRunningTurn(t, h,
		ports.ChatUserMessage{Text: "please also fix the docs", ClientMessageID: "typed-by-person", Origin: domain.MessageOriginHuman},
	)
	finishRunningTurn(h)
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	if !strings.Contains(h.conv.sentTexts()[1], "please also fix the docs") {
		t.Fatalf("a person's queued message was not delivered: %q", h.conv.sentTexts()[1])
	}
	if check.wasChecked("typed-by-person") {
		t.Fatal("a person's message must never be revalidated")
	}
}

func TestSteerDoesNotFoldInAStaleQueuedNudge(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	check := &deliveryCheck{stale: map[string]bool{"pr-nudge:stale": true}}
	h.svc.SetQueuedDeliveryCheck(check.check, check.dropped)
	for _, msg := range []ports.ChatUserMessage{
		{Text: "resolved thread feedback", ClientMessageID: "pr-nudge:stale", Origin: domain.MessageOriginAutomation},
		{Text: "failing CI feedback", ClientMessageID: "pr-nudge:live", Origin: domain.MessageOriginAutomation},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "steer message", ClientMessageID: "steer-with-queue", Origin: domain.MessageOriginHuman,
	}, false)
	if err != nil || !result.Steered {
		t.Fatalf("steer = %+v, %v", result, err)
	}
	delivered := provider.steers()[0].msg.Text
	if strings.Contains(delivered, "resolved thread feedback") {
		t.Fatalf("the steer folded in a nudge that no longer applies: %q", delivered)
	}
	if !strings.Contains(delivered, "failing CI feedback") || !strings.Contains(delivered, "steer message") {
		t.Fatalf("the steer lost a message that still applies: %q", delivered)
	}
}

func TestQueuedUserAuthoredRelayIsNeverRevalidated(t *testing.T) {
	h := newHarness(t)
	check := &deliveryCheck{stale: map[string]bool{"pr-nudge:relayed": true}}
	h.svc.SetQueuedDeliveryCheck(check.check, check.dropped)
	// A message the user wrote that AO relays as automation keeps its author.
	queueBehindRunningTurn(t, h,
		ports.ChatUserMessage{Text: "annotation the user wrote", ClientMessageID: "pr-nudge:relayed", Origin: domain.MessageOriginAutomation, AuthoredByUser: true},
	)
	finishRunningTurn(h)
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	if !strings.Contains(h.conv.sentTexts()[1], "annotation the user wrote") {
		t.Fatalf("a user-authored relay was not delivered: %q", h.conv.sentTexts()[1])
	}
	if check.wasChecked("pr-nudge:relayed") || check.wasDropped("pr-nudge:relayed") {
		t.Fatal("a user-authored relay must never be revalidated")
	}
}
