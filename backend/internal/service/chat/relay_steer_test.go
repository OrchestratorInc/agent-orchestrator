package chat_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// `ao send` from another agent must reach a chat session during a running turn,
// in the same way as a message that the user types. Before this, such a message
// waited above the composer until the turn ended.

func queuedTurns(s store.ConversationSnapshot) int {
	count := 0
	for _, turn := range s.Turns {
		if turn.State == domain.TurnStateQueued {
			count++
		}
	}
	return count
}

func TestAgentRelaySteersIntoTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)

	if _, err := h.svc.RelaySessionChatTurn(context.Background(), testSession,
		"[from worker-1] the build is green", "", ports.MessageDeliveryOptions{SenderSessionID: "worker-1"}); err != nil {
		t.Fatalf("RelaySessionChatTurn: %v", err)
	}

	calls := provider.steers()
	if len(calls) != 1 || calls[0].msg.Text != "[from worker-1] the build is green" {
		t.Fatalf("provider steers = %+v, want the agent message in the running turn", calls)
	}
	if calls[0].msg.Origin != domain.MessageOriginAutomation || calls[0].msg.SenderSessionID != "worker-1" {
		t.Errorf("steer origin = %q sender = %q, want automation from worker-1", calls[0].msg.Origin, calls[0].msg.SenderSessionID)
	}
	if calls[0].msg.ClientMessageID == "" {
		t.Error("the relay gave the steer no delivery handle")
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(steerMarkers(s)) == 1 })
	if len(snapshot.Turns) != 1 || queuedTurns(snapshot) != 0 {
		t.Fatalf("turns = %+v, want only the running turn and nothing queued", snapshot.Turns)
	}
	if got := provider.sentTexts(); len(got) != 1 {
		t.Fatalf("provider started %v, want no second turn", got)
	}
}

func TestUserAuthoredRelaySteersIntoTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)

	if _, err := h.svc.RelaySessionChatTurn(context.Background(), testSession,
		"stop and summarize", "relay-1", ports.MessageDeliveryOptions{AuthoredByUser: true}); err != nil {
		t.Fatalf("RelaySessionChatTurn: %v", err)
	}
	calls := provider.steers()
	if len(calls) != 1 || calls[0].msg.ClientMessageID != "relay-1" {
		t.Fatalf("provider steers = %+v, want one steer with the caller's handle", calls)
	}
	// A retry with the same handle is the same message.
	if _, err := h.svc.RelaySessionChatTurn(context.Background(), testSession,
		"stop and summarize", "relay-1", ports.MessageDeliveryOptions{AuthoredByUser: true}); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if got := len(provider.steers()); got != 1 {
		t.Fatalf("provider steers after retry = %d, want 1", got)
	}
}

func TestSystemRelayStillQueuesBehindTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)

	if _, err := h.svc.RelayChatTurn(context.Background(), testSession, "lifecycle nudge"); err != nil {
		t.Fatalf("RelayChatTurn: %v", err)
	}
	if got := len(provider.steers()); got != 0 {
		t.Fatalf("provider steers = %d, want 0: a system relay must not interrupt a turn", got)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return queuedTurns(s) == 1 })
}

func TestAgentRelayQueuesWhenTheHarnessCannotSteerAndDeliversAtTheTurnEnd(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(ports.ErrChatTurnNotSteerable)

	if _, err := h.svc.RelaySessionChatTurn(context.Background(), testSession,
		"[from worker-1] ready for review", "", ports.MessageDeliveryOptions{SenderSessionID: "worker-1"}); err != nil {
		t.Fatalf("RelaySessionChatTurn: %v", err)
	}
	// The refusal is not an error for the sender. The message waits as a queued turn.
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return queuedTurns(s) == 1 })
	if got := provider.sentTexts(); len(got) != 1 {
		t.Fatalf("provider started %v while the turn runs, want only the first turn", got)
	}

	// No message stays queued after the turn ends.
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return queuedTurns(s) == 0 && provider.sendCallCount() == 2 })
	if got := provider.sentTexts(); len(got) != 2 || got[1] != "[from worker-1] ready for review" {
		t.Fatalf("provider received %v, want the queued agent message after the first turn", got)
	}
}

func TestAgentRelayOpensATurnWhenTheSessionIsIdle(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.RelaySessionChatTurn(context.Background(), testSession,
		"[from worker-1] hello", "", ports.MessageDeliveryOptions{SenderSessionID: "worker-1"}); err != nil {
		t.Fatalf("RelaySessionChatTurn: %v", err)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 1 })
	if snapshot.Messages[0].Origin != domain.MessageOriginAutomation {
		t.Errorf("origin = %q, want automation", snapshot.Messages[0].Origin)
	}
	if got := h.conv.sentTexts(); len(got) != 1 || got[0] != "[from worker-1] hello" {
		t.Fatalf("provider received %v, want the message as a normal turn", got)
	}
}
