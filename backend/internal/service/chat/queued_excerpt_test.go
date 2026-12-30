package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func TestCapturedExcerptSurvivesQueueAndSourceDeletion(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	active, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "active", ClientMessageID: "active"})
	if err != nil {
		t.Fatal(err)
	}
	ref := ports.ChatExcerptReference{ConversationID: h.ctrl.ConversationID(), MessageID: "deleted-source", Revision: 12, Text: "selected\n\tcode", Snapshot: &domain.ChatExcerptSnapshot{Version: 1, RawText: "**selected**\n\tcode", CaptureMode: "exact"}}
	msg := ports.ChatUserMessage{Text: "explain", ClientMessageID: "snapshot-queue", Excerpts: []ports.ChatExcerptReference{ref}}
	turn, err := h.svc.Send(ctx, testSession, msg)
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("queue = %+v, %v", turn, err)
	}
	if duplicate, err := h.svc.Send(ctx, testSession, msg); err != nil || duplicate.ID != "" {
		t.Fatalf("duplicate = %+v, %v", duplicate, err)
	}
	changed := *ref.Snapshot
	changed.RawText = "different raw source"
	msg.Excerpts[0].Snapshot = &changed
	if _, err := h.svc.Send(ctx, testSession, msg); !errors.Is(err, domain.ErrClientMessageConflict) {
		t.Fatalf("conflict = %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: active.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["explain"] == domain.TurnStateRunning && len(h.conv.sentMessages()) == 2
	})
	sent := h.conv.sentMessages()
	if len(sent) != 2 || !strings.Contains(sent[1].Text, ref.Text) || !strings.Contains(sent[1].Text, ref.Snapshot.RawText) {
		t.Fatalf("delivery = %+v", sent)
	}
}

// Keep queue writes and settlement real while simulating source changes after
// the excerpt has been accepted. The invalid case simulates a malformed stored
// reference, which must use the same terminal queue handling as stale sources.
type changedExcerptStore struct {
	chatsvc.Store
	mode    string
	changed atomic.Bool
	// onSettleTurn runs inside the transaction that ends a main turn.
	onSettleTurn   func(providerTurnID string)
	onSetArtifacts func(providerTurnID string)
}

func (s *changedExcerptStore) SettleTurnWithFailureCode(ctx context.Context, conversationID, providerTurnID string, state domain.TurnState, message string, code domain.ConversationFailureCode, resetsAt, now time.Time) error {
	if s.onSettleTurn != nil {
		s.onSettleTurn(providerTurnID)
	}
	return s.Store.SettleTurnWithFailureCode(ctx, conversationID, providerTurnID, state, message, code, resetsAt, now)
}

func (s *changedExcerptStore) SetTurnArtifacts(ctx context.Context, conversationID, providerTurnID string, files []domain.ConversationTurnArtifact) (bool, error) {
	if s.onSetArtifacts != nil {
		s.onSetArtifacts(providerTurnID)
	}
	return s.Store.SetTurnArtifacts(ctx, conversationID, providerTurnID, files)
}

func (s *changedExcerptStore) ConversationMessages(ctx context.Context, id string) ([]domain.ConversationMessage, error) {
	messages, err := s.Store.ConversationMessages(ctx, id)
	if err != nil || !s.changed.Load() {
		return messages, err
	}
	for i, message := range messages {
		if message.Text != "Selected source text." {
			continue
		}
		switch s.mode {
		case "revision":
			messages[i].Revision++
		case "missing pair":
			for j := range messages {
				if messages[j].TurnID == message.TurnID && messages[j].Role == domain.MessageRoleUser {
					messages[j].Text = ""
				}
			}
		}
	}
	return messages, nil
}

func (s *changedExcerptStore) TurnByID(ctx context.Context, id string) (domain.ConversationTurn, error) {
	turn, err := s.Store.TurnByID(ctx, id)
	if err == nil && s.changed.Load() && s.mode == "rollback" {
		when := turn.RequestedAt
		turn.RolledBackAt = &when
	}
	return turn, err
}

func (s *changedExcerptStore) ListQueuedBatch(ctx context.Context, id string, limit int) ([]domain.QueuedTurn, error) {
	batch, err := s.Store.ListQueuedBatch(ctx, id, limit)
	if err != nil || !s.changed.Load() || s.mode != "invalid" {
		return batch, err
	}
	for j := range batch {
		if batch[j].DeliveryContentJSON == "" {
			continue
		}
		var content []ports.ChatContent
		if err := json.Unmarshal([]byte(batch[j].DeliveryContentJSON), &content); err != nil {
			return batch, err
		}
		for i := range content {
			if content[i].Excerpt != nil {
				content[i].Excerpt.Reference.ConversationID = "another-conversation"
			}
		}
		encoded, err := json.Marshal(content)
		batch[j].DeliveryContentJSON = string(encoded)
		if err != nil {
			return batch, err
		}
	}
	return batch, nil
}

func TestQueuedExcerptValidationFailureContinuesDrain(t *testing.T) {
	for _, mode := range []string{"revision", "rollback", "missing pair", "invalid"} {
		t.Run(mode, func(t *testing.T) {
			var changed *changedExcerptStore
			h := newHarnessWithConversationAndStore(t, nil, func(st *sqlite.Store) chatsvc.Store {
				changed = &changedExcerptStore{Store: st, mode: mode}
				return changed
			})
			ctx := context.Background()
			send := func(text string, refs ...ports.ChatExcerptReference) domain.ConversationTurn {
				t.Helper()
				turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
					Text: text, ClientMessageID: text, Origin: domain.MessageOriginHuman, Excerpts: refs,
				})
				if err != nil {
					t.Fatal(err)
				}
				return turn
			}
			seed := send("seed")
			h.conv.emit(
				ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: seed.ProviderTurnID},
				ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: seed.ProviderTurnID,
					ProviderItemID: "source", Text: "Selected source text."},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: seed.ProviderTurnID,
					TurnState: domain.TurnStateCompleted},
			)
			snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Messages) == 2 && s.Turns[0].State == domain.TurnStateCompleted
			})
			source := snapshot.Messages[1]
			active := send("active")
			stale := send("stale excerpt", ports.ChatExcerptReference{
				ConversationID: h.ctrl.ConversationID(), MessageID: source.ID,
				Revision: source.Revision, Text: "Selected source",
			})
			if stale.State != domain.TurnStateQueued {
				t.Fatalf("excerpt state = %s, want queued", stale.State)
			}
			send("next valid")
			send("last valid")
			changed.changed.Store(true)
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
				ProviderTurnID: active.ProviderTurnID, TurnState: domain.TurnStateCompleted})
			snapshot = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				states := turnStateByText(t, s)
				return states["stale excerpt"] == domain.TurnStateFailed && states["next valid"] == domain.TurnStateRunning
			})
			// Typed messages waiting together go as one turn: the provider input
			// checked below carries last valid with next valid.
			for _, turn := range snapshot.Turns {
				if turn.ID == stale.ID && !strings.Contains(turn.ErrorMessage, "chat excerpt") {
					t.Fatalf("failure reason = %q", turn.ErrorMessage)
				}
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
				ProviderTurnID: "provider-turn-3", TurnState: domain.TurnStateCompleted})
			snapshot = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				states := turnStateByText(t, s)
				return states["next valid"] == domain.TurnStateCompleted && len(h.conv.sentTexts()) == 3
			})
			if turnStateByText(t, snapshot)["stale excerpt"] != domain.TurnStateFailed {
				t.Fatal("later drains retried the stale turn")
			}
			got := h.conv.sentTexts()
			if len(got) != 3 {
				t.Fatalf("provider sends = %v, want next valid and last valid as one input", got)
			}
			items := parseDeliveredBatch(t, got[2])
			if len(items) != 2 || items[0].Text != "next valid" || items[1].Text != "last valid" {
				t.Fatalf("batched input = %+v", items)
			}
		})
	}
}

func TestQueuedProviderDispatchFailureFailsClaimedBatchOnce(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	for i, text := range []string{"active", "provider failure", "still queued"} {
		origin := domain.MessageOriginAutomation
		if i == 0 {
			origin = domain.MessageOriginHuman
		}
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: origin,
		}); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.mu.Lock()
	h.conv.sendErr = errors.New("provider unavailable")
	h.conv.mu.Unlock()
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["provider failure"] == domain.TurnStateFailed
	})
	if turnStateByText(t, snapshot)["still queued"] != domain.TurnStateFailed {
		t.Fatal("provider failure did not preserve the second batch member as failed")
	}
	if got := h.conv.sendCallCount(); got != 2 {
		t.Fatalf("provider calls = %d, want initial send and one failed dispatch", got)
	}
}
