package chat_test

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// messageRollbackRecorder is a provider that names turns by the user message
// that opened them, like `agy acp`.
type messageRollbackRecorder struct {
	*fakeConversation

	mu      sync.Mutex
	targets []ports.ChatRollbackTarget
}

func newMessageRollbackRecorder(caps ports.ChatCapabilities) *messageRollbackRecorder {
	conv := newFakeConversation()
	conv.caps = caps
	return &messageRollbackRecorder{fakeConversation: conv}
}

func (m *messageRollbackRecorder) RollbackToMessage(_ context.Context, target ports.ChatRollbackTarget) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.targets = append(m.targets, target)
	return nil
}

func (m *messageRollbackRecorder) rollbackTargets() []ports.ChatRollbackTarget {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]ports.ChatRollbackTarget(nil), m.targets...)
}

func sendWithClientID(t *testing.T, h *harness, text, clientMessageID, providerTurn string) string {
	t.Helper()
	turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: text, Origin: domain.MessageOriginHuman, ClientMessageID: clientMessageID,
	})
	if err != nil {
		t.Fatalf("Send %q: %v", text, err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: providerTurn},
		ports.ChatEvent{
			Kind: ports.ChatEventMessageCompleted, ProviderTurnID: providerTurn,
			ProviderItemID: "msg-" + providerTurn, Text: "reply to " + text,
		},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurn, TurnState: domain.TurnStateCompleted},
	)
	return turn.ID
}

func rollbackCaps() ports.ChatCapabilities {
	caps := productionCaps()
	caps[ports.ChatCapabilityRollback] = true
	return caps
}

func TestMessageAnchoredRollbackNamesTheTurnByItsClientMessageID(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	second := sendWithClientID(t, h, "second", "client-2", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })

	discarded, err := h.svc.Rollback(ctx, testSession, second, "")
	if err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if discarded != 1 {
		t.Errorf("discarded = %d, want 1", discarded)
	}
	want := ports.ChatRollbackTarget{ProviderTurnID: "provider-turn-2", ClientMessageID: "client-2"}
	if targets := recorder.rollbackTargets(); len(targets) != 1 || targets[0] != want {
		t.Fatalf("rollback targets = %+v, want [%+v]", targets, want)
	}
}

func TestMessageAnchoredRollbackIsRefusedWhenNotAdvertised(t *testing.T) {
	// A shared transport implements the interface for every agent it carries;
	// only the capability says this agent can use it.
	recorder := newMessageRollbackRecorder(productionCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	turn := sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	if _, err := h.svc.Rollback(ctx, testSession, turn, ""); !errors.Is(err, chatsvc.ErrRollbackUnsupported) {
		t.Fatalf("Rollback err = %v, want ErrRollbackUnsupported", err)
	}
	if targets := recorder.rollbackTargets(); len(targets) != 0 {
		t.Fatalf("provider was asked to roll back: %+v", targets)
	}
}
