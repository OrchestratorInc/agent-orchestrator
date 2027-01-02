package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type deliveredBatchItem struct {
	Kind              string               `json:"kind"`
	Text              string               `json:"text"`
	Origin            domain.MessageOrigin `json:"origin"`
	SenderSessionID   string               `json:"senderSessionId"`
	SenderProjectID   string               `json:"senderProjectId"`
	SenderDisplayName string               `json:"senderDisplayName"`
	ContentStart      int                  `json:"contentStart"`
	ContentCount      int                  `json:"contentCount"`
}

func parseDeliveredBatch(t *testing.T, text string) []deliveredBatchItem {
	t.Helper()
	_, payload, found := strings.Cut(text, "\n")
	if !found {
		t.Fatalf("provider input has no batch boundary: %q", text)
	}
	var items []deliveredBatchItem
	if err := json.Unmarshal([]byte(payload), &items); err != nil {
		t.Fatalf("decode provider batch: %v", err)
	}
	return items
}

func TestQueuedChatMessagesDrainInOneProviderInput(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "batch-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	reviewText := "review comment body\n\n<ao-worker-reports>\nhidden worker context\n</ao-worker-reports>"
	for _, msg := range []ports.ChatUserMessage{
		{Text: "ordinary from worker one", ClientMessageID: "batch-one", Origin: domain.MessageOriginAutomation,
			SenderSessionID: "worker-one", SenderProjectID: "project-one", SenderDisplayName: "Worker One"},
		{Text: reviewText, ClientMessageID: "batch-review", Origin: domain.MessageOriginDaemon},
		{Text: "ordinary from worker two", ClientMessageID: "batch-two", Origin: domain.MessageOriginAutomation,
			SenderSessionID: "worker-two", SenderProjectID: "project-two", SenderDisplayName: "Worker Two"},
		{Text: "merge conflict notice", ClientMessageID: "batch-conflict", Origin: domain.MessageOriginDaemon},
	} {
		turn, err := h.svc.Send(ctx, testSession, msg)
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("queue %q: turn=%+v err=%v", msg.Text, turn, err)
		}
	}
	if len(h.conv.sentTexts()) != 1 {
		t.Fatal("queued messages reached provider before completion")
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(h.conv.sentTexts()) == 2
	})
	got := h.conv.sentTexts()
	if len(got) != 2 {
		t.Fatalf("provider calls = %d, want 2", len(got))
	}
	if id := h.conv.sentMessages()[1].ClientMessageID; id != "batch-one" {
		t.Fatalf("provider batch handle = %q", id)
	}
	items := parseDeliveredBatch(t, got[1])
	want := []string{"ordinary from worker one", reviewText, "ordinary from worker two", "merge conflict notice"}
	if len(items) != len(want) {
		t.Fatalf("batch items = %+v", items)
	}
	for i, item := range items {
		if item.Kind != "message" || item.Text != want[i] {
			t.Fatalf("batch item %d = %+v", i, item)
		}
	}
	if items[0].SenderSessionID != "worker-one" || items[2].SenderSessionID != "worker-two" ||
		items[0].SenderDisplayName != "Worker One" || items[2].SenderProjectID != "project-two" {
		t.Fatalf("sender metadata = %+v", items)
	}
	snapshot := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true })
	metadata := map[string]domain.ConversationMessage{}
	for _, message := range snapshot.Messages {
		metadata[message.ClientMessageID] = message
	}
	if metadata["batch-one"].SenderDisplayName != "Worker One" ||
		metadata["batch-two"].SenderProjectID != "project-two" ||
		metadata["batch-review"].Origin != domain.MessageOriginDaemon ||
		metadata["batch-review"].Text != reviewText {
		t.Fatalf("transcript attribution = %+v", metadata)
	}
	providerTurn, err := h.st.TurnByID(ctx, metadata["batch-one"].TurnID)
	if err != nil || providerTurn.ProviderInputText != got[1] {
		t.Fatalf("native replay identity = %+v, %v", providerTurn, err)
	}
	for _, id := range []string{"batch-one", "batch-review", "batch-two", "batch-conflict"} {
		found := false
		for _, message := range snapshot.Messages {
			if message.ClientMessageID == id {
				found = true
			}
		}
		if !found {
			t.Fatalf("transcript lost %s", id)
		}
	}
}

func TestQueuedBatchAttachmentIndicesMatchDeliveredContent(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityImages] = true
	h.conv.setCapabilities(caps)
	active, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "indexed-active", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range []ports.ChatUserMessage{
		{Text: "context message", ClientMessageID: "indexed-context", Origin: domain.MessageOriginAutomation,
			Content: []ports.ChatContent{{Type: "text", Text: "verified context", Internal: true}}},
		{Text: "image message", ClientMessageID: "indexed-image", Origin: domain.MessageOriginAutomation,
			Content: []ports.ChatContent{{Type: "image", Data: "aW1hZ2U=", MIMEType: "image/png"}}},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: active.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentMessages()) == 2 })
	delivered := h.conv.sentMessages()[1]
	items := parseDeliveredBatch(t, delivered.Text)
	if len(items) != 2 || !strings.Contains(items[0].Text, "verified context") ||
		items[0].ContentCount != 0 || items[1].ContentStart != 0 || items[1].ContentCount != 1 ||
		len(delivered.Content) != 1 || delivered.Content[0].Data != "aW1hZ2U=" {
		t.Fatalf("batch indices disagree with delivered content: items=%+v content=%+v", items, delivered.Content)
	}
}

func TestSteeredBatchAttachmentIndicesMatchDeliveredContent(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	caps := provider.Capabilities()
	caps[ports.ChatCapabilityImages] = true
	provider.setCapabilities(caps)
	for _, msg := range []ports.ChatUserMessage{
		{Text: "context message", ClientMessageID: "steer-indexed-context", Origin: domain.MessageOriginHuman,
			Content: []ports.ChatContent{{Type: "text", Text: "verified context", Internal: true}}},
		{Text: "image message", ClientMessageID: "steer-indexed-image", Origin: domain.MessageOriginHuman,
			Content: []ports.ChatContent{{Type: "image", Data: "cXVldWVk", MIMEType: "image/png"}}},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "steer message", ClientMessageID: "steer-indexed-steer", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{
			{Type: "text", Text: "steer context", Internal: true},
			{Type: "image", Data: "c3RlZXI=", MIMEType: "image/png"},
		},
	}, false)
	if err != nil || !result.Steered {
		t.Fatalf("steer = %+v, %v", result, err)
	}
	delivered := provider.steers()[0].msg
	items := parseDeliveredBatch(t, delivered.Text)
	if len(items) != 3 || !strings.Contains(items[0].Text, "verified context") ||
		!strings.Contains(items[2].Text, "steer context") ||
		items[0].ContentCount != 0 || items[1].ContentStart != 0 || items[1].ContentCount != 1 ||
		items[2].ContentStart != 1 || items[2].ContentCount != 1 ||
		len(delivered.Content) != 2 || delivered.Content[0].Data != "cXVldWVk" ||
		delivered.Content[1].Data != "c3RlZXI=" {
		t.Fatalf("steer indices disagree with delivered content: items=%+v content=%+v", items, delivered.Content)
	}
}

func TestFailedQueuedTurnRetryPreservesProviderInput(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	active, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "retry-queued-active", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatal(err)
	}
	caps := productionCaps()
	caps[ports.ChatCapabilityEmbeddedContext] = true
	h.conv.setCapabilities(caps)
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued", ClientMessageID: "retry-queued", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{
			{Type: "text", Text: "verified context", Internal: true},
			{Type: "resource", URI: "file:///worktree/context.txt", Name: "context.txt"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: active.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	// The fake provider records the send before the controller persists its turn ID.
	h.awaitSnapshot(t, func(snap store.ConversationSnapshot) bool {
		for _, turn := range snap.Turns {
			if turn.ID == queued.ID && turn.ProviderTurnID != "" {
				return true
			}
		}
		return false
	})
	original := h.conv.sentMessages()[1]
	if !strings.Contains(original.Text, "verified context") || len(original.Content) != 1 {
		t.Fatalf("original provider input = %+v", original)
	}
	turn, err := h.st.TurnByID(ctx, queued.ID)
	if err != nil || turn.ProviderInputText != original.Text {
		t.Fatalf("recorded provider input = %+v, %v", turn, err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateFailed,
		Err: errors.New("provider failed")})
	failedTurnSnapshot(t, h, turn.ID)
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatal(err)
	}
	retried := h.conv.sentMessages()[2]
	if retried.Text != original.Text || len(retried.Content) != 1 ||
		retried.Content[0].URI != original.Content[0].URI {
		t.Fatalf("retry lost or duplicated queued input: original=%+v retry=%+v", original, retried)
	}
}

func TestRollbackHidesEarlierMembersOfSteerFallbackBatch(t *testing.T) {
	provider := newSteerRecorder()
	h := newHarnessWithConversation(t, provider)
	ctx := context.Background()
	active, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "rollback-active", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted,
		ProviderTurnID: active.ProviderTurnID})
	for _, text := range []string{"pending before fallback one", "pending before fallback two"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	provider.failWith(ports.ErrChatNoSteerableTurn)
	result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "fallback", ClientMessageID: "rollback-fallback", Origin: domain.MessageOriginHuman,
	}, false)
	if err != nil || result.Turn.ID == "" {
		t.Fatalf("fallback = %+v, %v", result, err)
	}
	if count, err := h.st.RollbackTurns(ctx, h.ctrl.ConversationID(), result.Turn.ID, time.Now()); err != nil || count != 3 {
		t.Fatalf("rolled back %d turns: %v", count, err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range snapshot.Messages {
		if strings.Contains(message.Text, "pending before fallback") || message.Text == "fallback" {
			t.Fatalf("rolled back batch member remains visible: %+v", message)
		}
	}
}

func TestQueuedBatchKeepsConcurrentArrivalForNextTurn(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "race-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	for _, text := range []string{"queued one", "queued two"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	started, release := make(chan struct{}), make(chan struct{})
	h.conv.mu.Lock()
	h.conv.onSend = func(id string) {
		if id == "provider-turn-2" {
			close(started)
			<-release
		}
	}
	h.conv.mu.Unlock()
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("batch dispatch did not start")
	}
	late := make(chan error, 1)
	go func() {
		_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "late arrival", ClientMessageID: "late", Origin: domain.MessageOriginHuman,
		})
		late <- err
	}()
	close(release)
	if err := <-late; err != nil {
		t.Fatal(err)
	}
	got := h.conv.sentTexts()
	if len(got) != 2 {
		t.Fatalf("late arrival reached current provider turn: %v", got)
	}
	items := parseDeliveredBatch(t, got[1])
	if len(items) != 2 || items[0].Text != "queued one" || items[1].Text != "queued two" {
		t.Fatalf("claimed batch = %+v", items)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 3 })
	if got := h.conv.sentTexts()[2]; got != "late arrival" {
		t.Fatalf("next provider input = %q", got)
	}
}

func TestUncertainSteeredBatchDoesNotReplay(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	for _, text := range []string{"pending one", "pending two"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	provider.failWith(errors.New("transport outcome unknown"))
	msg := ports.ChatUserMessage{Text: "steer now", ClientMessageID: "uncertain-batch-steer", Origin: domain.MessageOriginHuman}
	if _, err := h.svc.SteerOrSend(ctx, testSession, msg, false); !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("steer error = %v", err)
	}
	if _, err := h.svc.SteerOrSend(ctx, testSession, msg, false); !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("duplicate error = %v", err)
	}
	if len(provider.steers()) != 1 {
		t.Fatalf("provider got %d steers, want one", len(provider.steers()))
	}
	for _, text := range []string{"pending one", "pending two"} {
		message, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), text)
		if err != nil || !found {
			t.Fatalf("recover %s: found=%v err=%v", text, found, err)
		}
		turn, err := h.st.TurnByID(ctx, message.TurnID)
		if err != nil || turn.State != domain.TurnStateFailed {
			t.Fatalf("uncertain member %s: turn=%+v err=%v", text, turn, err)
		}
	}
}

type blockingBatchSteerer struct {
	*steerRecorder
	started chan struct{}
	release chan struct{}
}

func (s *blockingBatchSteerer) Steer(ctx context.Context, turn string, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	close(s.started)
	select {
	case <-s.release:
		return s.steerRecorder.Steer(ctx, turn, msg)
	case <-ctx.Done():
		return ports.ChatTurnRef{}, ctx.Err()
	}
}

func TestTurnCompletionRacingSteeredBatchDeliversOnce(t *testing.T) {
	provider := &blockingBatchSteerer{
		steerRecorder: newSteerRecorder(), started: make(chan struct{}), release: make(chan struct{}),
	}
	releaseProvider := func() {
		select {
		case <-provider.release:
		default:
			close(provider.release)
		}
	}
	defer releaseProvider()
	h := newHarnessWithConversationAndStore(t, provider, func(st *store.Store) chatsvc.Store { return st })
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "completion-race-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	for _, text := range []string{"waiting one", "waiting two"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	result := make(chan error, 1)
	go func() {
		_, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
			Text: "steer at completion", ClientMessageID: "completion-race-steer", Origin: domain.MessageOriginHuman,
		}, false)
		result <- err
	}()
	select {
	case <-provider.started:
	case <-time.After(15 * time.Second):
		t.Fatal("steer did not reach provider")
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	releaseProvider()
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) > 0 && s.Turns[0].State == domain.TurnStateCompleted
	})
	if len(provider.steers()) != 1 || len(provider.sentTexts()) != 1 {
		t.Fatalf("delivery duplicated: sends=%v steers=%v", provider.sentTexts(), provider.steers())
	}
	items := parseDeliveredBatch(t, provider.steers()[0].msg.Text)
	if len(items) != 3 || items[0].Text != "waiting one" || items[1].Text != "waiting two" || items[2].Kind != "steer" {
		t.Fatalf("steer batch = %+v", items)
	}
}

func TestSteerRefusalFallsBackWithPendingBatch(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	for _, text := range []string{"pending A", "pending B"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	provider.failWith(ports.ErrChatNoSteerableTurn)
	msg := ports.ChatUserMessage{Text: "steer fallback", ClientMessageID: "fallback-handle", Origin: domain.MessageOriginHuman}
	result, err := h.svc.SteerOrSend(ctx, testSession, msg, false)
	if err != nil || result.Steered || result.Turn.ProviderTurnID == "" {
		t.Fatalf("fallback result = %+v, %v", result, err)
	}
	sent := provider.sentTexts()
	if len(sent) != 2 {
		t.Fatalf("provider sends = %+v", sent)
	}
	if id := provider.sentMessages()[1].ClientMessageID; id != "fallback-handle" {
		t.Fatalf("fallback batch handle = %q", id)
	}
	items := parseDeliveredBatch(t, sent[1])
	if len(items) != 3 || items[0].Text != "pending A" || items[1].Text != "pending B" ||
		items[2].Kind != "steer" || items[2].Text != "steer fallback" {
		t.Fatalf("fallback batch = %+v", items)
	}
	duplicate, err := h.svc.SteerOrSend(ctx, testSession, msg, false)
	if err != nil || !duplicate.Duplicate || len(provider.sentTexts()) != 2 {
		t.Fatalf("duplicate fallback = %+v, %v", duplicate, err)
	}
}

func TestFailedSteerFallbackSettlesClaimedBatch(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "pending", ClientMessageID: "failed-fallback-pending", Origin: domain.MessageOriginAutomation,
	})
	if err != nil {
		t.Fatal(err)
	}
	provider.failWith(ports.ErrChatNoSteerableTurn)
	provider.sendErr = errors.New("provider unavailable")
	_, err = h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "steer", ClientMessageID: "failed-fallback-steer", Origin: domain.MessageOriginHuman,
	}, false)
	if err == nil {
		t.Fatal("expected fallback delivery failure")
	}
	if _, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID()); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("failed fallback left a queued message: %v", err)
	}
	settled, err := h.st.TurnByID(ctx, queued.ID)
	if err != nil || settled.State != domain.TurnStateFailed {
		t.Fatalf("claimed batch receipt = %+v, %v", settled, err)
	}
}

func TestBatchReceiptWriteFailurePreservesAcceptedInput(t *testing.T) {
	ctx := context.Background()
	t.Run("dispatch", func(t *testing.T) {
		provider := newFakeConversation()
		h := newHarnessWithConversationAndStore(t, provider, func(st *store.Store) chatsvc.Store {
			return &failedBatchAcceptanceStore{Store: &batchAcceptanceStore{Store: st}}
		})
		for _, text := range []string{"active", "leader", "follower"} {
			if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation}); err != nil {
				t.Fatal(err)
			}
		}
		provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["follower"] == domain.TurnStateFailed
		})
		leader, err := h.st.TurnByProviderID(ctx, h.ctrl.ConversationID(), "provider-turn-2")
		if err != nil || leader.State != domain.TurnStateRunning {
			t.Fatalf("accepted leader: state=%s err=%v, want bound and running", leader.State, err)
		}
		next, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "next", ClientMessageID: "next", Origin: domain.MessageOriginAutomation})
		if err != nil || next.State != domain.TurnStateQueued {
			t.Fatalf("next send: state=%s err=%v, want queued behind accepted leader", next.State, err)
		}
	})
	for _, clientID := range []string{"steer", ""} {
		t.Run("steer="+clientID, func(t *testing.T) {
			h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
				return &failedBatchAcceptanceStore{Store: st}
			})
			if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "follower", ClientMessageID: "follower", Origin: domain.MessageOriginAutomation}); err != nil {
				t.Fatal(err)
			}
			const guidance = "summarize the result"
			_, steerErr := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{Text: guidance, ClientMessageID: clientID, Origin: domain.MessageOriginHuman})
			snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
			if err != nil {
				t.Fatal(err)
			}
			markers := steerMarkers(snapshot)
			if len(provider.steers()) != 1 || len(markers) != 1 || markers[0].detail.Text != guidance || steerErr != nil {
				t.Fatalf("accepted steer: calls=%d transcript entries=%d err=%v, want one recorded steer", len(provider.steers()), len(markers), steerErr)
			}
		})
	}
}

func TestSteerFlushesPendingChatMessages(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	for _, msg := range []ports.ChatUserMessage{
		{Text: "first queued", ClientMessageID: "steer-batch-one", Origin: domain.MessageOriginAutomation,
			SenderSessionID: "one", SenderProjectID: "p1"},
		{Text: "changes requested", ClientMessageID: "steer-batch-two", Origin: domain.MessageOriginDaemon},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "new direction", ClientMessageID: "steer-batch-handle", Origin: domain.MessageOriginHuman,
	}, false)
	if err != nil || !result.Steered {
		t.Fatalf("steer result = %+v, %v", result, err)
	}
	steers := provider.steers()
	if len(steers) != 1 {
		t.Fatalf("steer calls = %+v", steers)
	}
	if steers[0].msg.ClientMessageID != "steer-batch-handle" {
		t.Fatalf("steer batch handle = %q", steers[0].msg.ClientMessageID)
	}
	items := parseDeliveredBatch(t, steers[0].msg.Text)
	if len(items) != 3 || items[0].Text != "first queued" || items[1].Text != "changes requested" ||
		items[2].Kind != "steer" || items[2].Text != "new direction" {
		t.Fatalf("steered batch = %+v", items)
	}
	if _, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID()); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("queue after steer = %v", err)
	}
	target, err := h.st.TurnByProviderID(ctx, h.ctrl.ConversationID(), result.Steer.ProviderTurnID)
	if err != nil || target.ProviderInputText != "do the long thing" {
		t.Fatalf("opening provider input identity = %+v, %v", target, err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	foundSteerInput := false
	for _, activity := range snapshot.Activities {
		var detail struct {
			ProviderInputText     string `json:"providerInputText"`
			ProviderInputCaptured bool   `json:"providerInputCaptured"`
		}
		if err := json.Unmarshal(activity.Detail, &detail); err != nil {
			t.Fatal(err)
		}
		if detail.ProviderInputText == steers[0].msg.Text && detail.ProviderInputCaptured {
			foundSteerInput = true
		}
	}
	if !foundSteerInput {
		t.Fatalf("steered provider input missing from activities: %+v", snapshot.Activities)
	}
}

func TestFailedSteeredBatchRetryKeepsEveryInputAndImage(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	caps := provider.Capabilities()
	caps[ports.ChatCapabilityImages] = true
	provider.setCapabilities(caps)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued guidance", ClientMessageID: "retry-steer-queued", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{Type: "image", Data: "cXVldWVk", MIMEType: "image/png"}},
	}); err != nil {
		t.Fatal(err)
	}
	for i, msg := range []ports.ChatUserMessage{
		{Text: "first correction", ClientMessageID: "retry-steer-first", Origin: domain.MessageOriginHuman,
			Content: []ports.ChatContent{{Type: "image", Data: "Zmlyc3Q=", MIMEType: "image/png"}}},
		{Text: "second correction", ClientMessageID: "retry-steer-second", Origin: domain.MessageOriginHuman,
			Content: []ports.ChatContent{{Type: "image", Data: "c2Vjb25k", MIMEType: "image/png"}}},
	} {
		result, err := h.svc.SteerOrSend(ctx, testSession, msg, false)
		if err != nil || !result.Steered {
			t.Fatalf("steer %d = %+v, %v", i, result, err)
		}
	}
	active, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "turn-1")
	if err != nil || !found {
		t.Fatalf("opening message = %+v, %v", active, err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed,
		Err: errors.New("provider failed")})
	failedTurnSnapshot(t, h, active.TurnID)
	if _, err := h.svc.RetryTurn(ctx, testSession, active.TurnID); err != nil {
		t.Fatal(err)
	}
	sent := provider.sentMessages()
	if len(sent) != 2 {
		t.Fatalf("provider sends = %+v", sent)
	}
	retried := sent[1]
	_, payload, found := strings.Cut(retried.Text, "\n")
	if !found {
		t.Fatalf("retry input has no boundary: %q", retried.Text)
	}
	var inputs []struct {
		Text         string `json:"text"`
		ContentStart int    `json:"contentStart"`
		ContentCount int    `json:"contentCount"`
	}
	if err := json.Unmarshal([]byte(payload), &inputs); err != nil {
		t.Fatal(err)
	}
	if len(inputs) != 3 || inputs[0].Text != "do the long thing" ||
		!strings.Contains(inputs[1].Text, "queued guidance") ||
		!strings.Contains(inputs[1].Text, "first correction") ||
		inputs[2].Text != "second correction" ||
		inputs[0].ContentCount != 0 || inputs[1].ContentStart != 0 ||
		inputs[1].ContentCount != 2 || inputs[2].ContentStart != 2 || inputs[2].ContentCount != 1 {
		t.Fatalf("retry provider input boundaries = %+v", inputs)
	}
	if len(retried.Content) != 3 || retried.Content[0].Data != "cXVldWVk" ||
		retried.Content[1].Data != "Zmlyc3Q=" || retried.Content[2].Data != "c2Vjb25k" {
		t.Fatalf("retry images = %+v", retried.Content)
	}
}

type duplicateFallbackStore struct {
	chatsvc.Store
	duplicate bool
}

func (s *duplicateFallbackStore) AppendUserMessage(ctx context.Context, conversationID string,
	session domain.SessionID, generation string, msg domain.ConversationMessage,
	turnID string, now time.Time) (bool, error) {
	if s.duplicate {
		// Simulate a second writer winning after SteerOrSend's initial lookup.
		return false, nil
	}
	return s.Store.AppendUserMessage(ctx, conversationID, session, generation, msg, turnID, now)
}

func TestDuplicateSteerFallbackReleasesPendingBatch(t *testing.T) {
	var duplicateStore *duplicateFallbackStore
	h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
		duplicateStore = &duplicateFallbackStore{Store: st}
		return duplicateStore
	})
	ctx := context.Background()
	for _, text := range []string{"pending first", "pending second"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	provider.failWith(ports.ErrChatNoSteerableTurn)
	duplicateStore.duplicate = true
	result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "duplicate", ClientMessageID: "duplicate-fallback", Origin: domain.MessageOriginHuman,
	}, false)
	if err != nil || result.Turn.ID != "" {
		t.Fatalf("duplicate fallback = %+v, %v", result, err)
	}
	if len(provider.sentTexts()) != 1 {
		t.Fatalf("duplicate fallback reached provider: %v", provider.sentTexts())
	}
	first, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil || first.Text != "pending first" {
		t.Fatalf("first pending message = %+v, %v", first, err)
	}
	if err := h.st.CancelQueuedTurnByID(ctx, h.ctrl.ConversationID(), first.TurnID, time.Now()); err != nil {
		t.Fatal(err)
	}
	second, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil || second.Text != "pending second" {
		t.Fatalf("second pending message = %+v, %v", second, err)
	}
}

func TestQueuedBatchDoesNotTruncateProviderInput(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "large-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	large := strings.Repeat("complete content ", 9000)
	for i, text := range []string{large, "tail is retained"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: "large-" + string(rune('a'+i)), Origin: domain.MessageOriginAutomation,
		}); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	items := parseDeliveredBatch(t, h.conv.sentTexts()[1])
	if len(items) != 2 {
		t.Fatalf("batch content item count = %d", len(items))
	}
	if items[0].Text != large || items[1].Text != "tail is retained" {
		t.Fatalf("batch content truncated: firstLength=%d", len(items[0].Text))
	}
}

func TestQueuedTypedMessagesJoinTheBatchFirst(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "typed-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	for _, msg := range []ports.ChatUserMessage{
		{Text: "CI is failing", ClientMessageID: domain.SCMFeedbackClientIDPrefix + "ci", Origin: domain.MessageOriginAutomation},
		{Text: "worker two", ClientMessageID: "typed-worker-two", Origin: domain.MessageOriginDaemon},
		{Text: "typed one", ClientMessageID: "typed-one", Origin: domain.MessageOriginHuman},
		{Text: "typed two", ClientMessageID: "typed-two", Origin: domain.MessageOriginHuman},
		{Text: "worker three", ClientMessageID: "typed-worker-three", Origin: domain.MessageOriginAutomation},
	} {
		if turn, err := h.svc.Send(ctx, testSession, msg); err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("queue %q: turn=%+v err=%v", msg.Text, turn, err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	items := parseDeliveredBatch(t, h.conv.sentTexts()[1])
	want := []string{"typed one", "typed two", "CI is failing", "worker two", "worker three"}
	if len(items) != len(want) {
		t.Fatalf("one input should carry all %d queued messages: %+v", len(want), items)
	}
	for i, item := range items {
		if item.Text != want[i] {
			t.Fatalf("item %d = %q, want %q (typed messages first, the rest in arrival order)", i, item.Text, want[i])
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
	time.Sleep(50 * time.Millisecond)
	if n := len(h.conv.sentTexts()); n != 2 {
		t.Fatalf("provider inputs = %d, want 2: nothing should be left for another turn", n)
	}
}

func TestQueuedPRFeedbackOverTheLimitGoesToAFile(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessClaudeCode, workspace)
	injectReviews(t, h)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "cap-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	long := strings.Repeat("x", 2500)
	for _, msg := range []ports.ChatUserMessage{
		{Text: "New review comment on a.go\n" + long, ClientMessageID: domain.ReviewFeedbackClientIDPrefix + "a:0", Origin: domain.MessageOriginAutomation},
		{Text: "typed while busy", ClientMessageID: "cap-typed", Origin: domain.MessageOriginHuman},
		{Text: "New review comment on b.go\n" + long, ClientMessageID: domain.ReviewFeedbackClientIDPrefix + "b:0", Origin: domain.MessageOriginAutomation},
		{Text: "a worker's note", ClientMessageID: "cap-worker", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	items := parseDeliveredBatch(t, h.conv.sentTexts()[1])
	if len(items) != 3 || items[0].Text != "typed while busy" || items[2].Text != "a worker's note" {
		t.Fatalf("items = %+v", items)
	}
	pointer := items[1].Text
	if !strings.Contains(pointer, "Read .ao/attachments/attachment-updates-") ||
		!strings.Contains(pointer, "- New review comment on a.go\n- New review comment on b.go") {
		t.Fatalf("pointer = %q", pointer)
	}
	matches, _ := filepath.Glob(filepath.Join(workspace, ".ao", "attachments", "attachment-updates-*.md"))
	if len(matches) != 1 {
		t.Fatalf("overflow files = %v", matches)
	}
	data, _ := os.ReadFile(matches[0])
	if !strings.Contains(string(data), "a.go\n"+long) || !strings.Contains(string(data), "b.go\n"+long) {
		t.Fatalf("overflow file is missing the full text (%d bytes)", len(data))
	}
}

func TestRelayStateIsNotQueuedOnceTheSendDrainsIt(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	// An older automation message waits in the queue of an idle controller, so
	// the next relay finds it ahead and drains both in one provider input.
	created, err := h.st.AppendUserMessage(ctx, h.ctrl.ConversationID(), testSession, h.ctrl.Generation(),
		domain.ConversationMessage{ID: "older-message", Text: "older relay", Origin: domain.MessageOriginAutomation,
			ClientMessageID: "older-relay"},
		"older-turn", time.Now())
	if err != nil || !created {
		t.Fatalf("queue older message: created=%v err=%v", created, err)
	}

	_, state, err := h.svc.RelaySessionChatTurnState(ctx, testSession, "newer relay", "newer-relay",
		ports.MessageDeliveryOptions{SenderSessionID: "worker-one"})
	if err != nil {
		t.Fatalf("relay: %v", err)
	}
	sent := h.conv.sentTexts()
	if len(sent) != 1 || !strings.Contains(sent[0], "newer relay") {
		t.Fatalf("provider input = %q, want the drained batch carrying the newer relay", sent)
	}
	if state == domain.TurnStateQueued {
		t.Fatalf("state = %q for a message the provider already received", state)
	}

	// While that batch's turn runs, a further relay really is queued.
	_, state, err = h.svc.RelaySessionChatTurnState(ctx, testSession, "while busy", "while-busy",
		ports.MessageDeliveryOptions{SenderSessionID: "worker-one"})
	if err != nil || state != domain.TurnStateQueued {
		t.Fatalf("relay while busy: state=%q err=%v, want queued", state, err)
	}
}

type heldDrainStore struct {
	*store.Store
	turnID    string
	beforeGet func()
	claimed   chan struct{}
	release   chan struct{}
}

func (s *heldDrainStore) TurnByID(ctx context.Context, id string) (domain.ConversationTurn, error) {
	if hook := s.beforeGet; hook != nil {
		s.beforeGet, s.turnID = nil, id
		hook()
	}
	return s.Store.TurnByID(ctx, id)
}

func (s *heldDrainStore) ClaimQueuedBatch(ctx context.Context, conversationID string, dispatch bool, limit int, now time.Time) ([]domain.QueuedTurn, error) {
	batch, err := s.Store.ClaimQueuedBatch(ctx, conversationID, dispatch, limit, now)
	if len(batch) > 0 {
		close(s.claimed)
		<-s.release
	}
	return batch, err
}

func TestRelayStateStaysAcceptedWhileADrainHasOnlyClaimedIt(t *testing.T) {
	held := &heldDrainStore{claimed: make(chan struct{}), release: make(chan struct{})}
	h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
		held.Store = st
		return held
	})
	var once sync.Once
	release := func() { once.Do(func() { close(held.release) }) }
	t.Cleanup(release)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "held-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	held.beforeGet = func() {
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
		select {
		case <-held.claimed:
		case <-time.After(5 * time.Second):
			t.Error("the drain never claimed the queued relay")
		}
	}
	_, state, err := h.svc.RelaySessionChatTurnState(ctx, testSession, "claimed relay", "claimed-relay",
		ports.MessageDeliveryOptions{SenderSessionID: "worker-one"})
	if err != nil {
		t.Fatal(err)
	}
	current, err := h.st.TurnByID(ctx, held.turnID)
	if err != nil || current.State != domain.TurnStateRunning || len(h.conv.sentTexts()) != 1 {
		t.Fatalf("turn = %+v err=%v sent=%q, want it claimed but not sent", current, err, h.conv.sentTexts())
	}
	if state != "" {
		t.Fatalf("state = %q for a message the provider has not received, want none", state)
	}
	release()
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
}

type deadlineAfterAppendStore struct {
	*store.Store
	clientMessageID string
}

func (s *deadlineAfterAppendStore) AppendUserMessage(ctx context.Context, conversationID string, sessionID domain.SessionID, generation string, msg domain.ConversationMessage, turnID string, now time.Time) (bool, error) {
	created, err := s.Store.AppendUserMessage(ctx, conversationID, sessionID, generation, msg, turnID, now)
	if msg.ClientMessageID == s.clientMessageID {
		<-ctx.Done()
	}
	return created, err
}

// An automation fails its run on a send error, so a prompt that was recorded
// before the deadline must not be reported as one.
func TestRelayRecordedBeforeItsDeadlineIsAccepted(t *testing.T) {
	h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
		return &deadlineAfterAppendStore{Store: st, clientMessageID: "run-1"}
	})
	relayParked(t, h, "waiting", "parked-1")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	turnID, _, err := h.svc.RelaySessionChatTurnState(ctx, testSession, "scheduled prompt", "run-1", ports.MessageDeliveryOptions{})
	if err != nil || turnID == "" {
		t.Fatalf("relay = %q, %v, want the recorded turn accepted", turnID, err)
	}
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool {
		return strings.Contains(strings.Join(h.conv.sentTexts(), "\n"), "scheduled prompt")
	})
}

func TestSingleQueuedPRFeedbackOverTheLimitGoesToAFileWithoutRewritingTranscript(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessCodex, workspace)
	ctx := context.Background()
	long := "CI is failing on PR #1\n" + strings.Repeat("x", 4500)
	relayParked(t, h, long, domain.PRNudgeClientIDPrefix+"ci:1")
	if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	snap := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 1 })
	got := h.conv.sentTexts()[0]
	if !strings.Contains(got, "Read .ao/attachments/attachment-updates-") {
		t.Fatalf("provider input = %q, want overflow pointer", got)
	}
	var found bool
	for _, msg := range snap.Messages {
		if msg.Text == long {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("transcript should keep original PR nudge text")
	}
}

func keepStore(st *store.Store) chatsvc.Store { return st }

func longText(first string) string {
	return first + "\n" + strings.Repeat("detail line that only the file keeps\n", 60)
}

func overflowFile(t *testing.T, workspace, pointer string) string {
	t.Helper()
	_, rest, ok := strings.Cut(pointer, "Read .ao/attachments/")
	name, _, _ := strings.Cut(rest, " ")
	if !ok || name == "" {
		t.Fatalf("provider input is not an overflow pointer: %q", pointer)
	}
	data, err := os.ReadFile(filepath.Join(workspace, ".ao", "attachments", name))
	if err != nil {
		t.Fatalf("overflow file: %v", err)
	}
	return string(data)
}

func transcriptHas(t *testing.T, h *harness, text string) bool {
	t.Helper()
	snap, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range snap.Messages {
		if msg.Text == text {
			return true
		}
	}
	return false
}

func TestCodexGetsAPointerForOrchestratorText(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
	msg := ports.ChatUserMessage{Text: longText("[from worker-1] build finished"), ClientMessageID: "x-1",
		Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}
	ctx := context.Background()
	turn, err := h.svc.Send(ctx, testSession, msg)
	if err != nil {
		t.Fatal(err)
	}
	sent := awaitSentTexts(h.conv, 1)
	if len(sent) != 1 || len(sent[0]) > 1024 || !strings.Contains(sent[0], "for the full text of 1 update:") ||
		!strings.Contains(sent[0], "- [from worker-1] build finished") {
		t.Fatalf("provider input = %q, want a short pointer naming the message", sent)
	}
	if got := overflowFile(t, workspace, sent[0]); got != msg.Text {
		t.Fatalf("overflow file holds %d bytes, want the full %d", len(got), len(msg.Text))
	}
	if ignore, err := os.ReadFile(filepath.Join(workspace, ".ao", "attachments", ".gitignore")); err != nil || string(ignore) != "*\n" {
		t.Fatalf("overflow files are not kept out of git: %q, %v", ignore, err)
	}
	if !transcriptHas(t, h, msg.Text) {
		t.Fatal("transcript should keep the full text")
	}

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: errors.New("provider failed")})
	failedTurnSnapshot(t, h, turn.ID)
	if err := os.RemoveAll(filepath.Join(workspace, ".ao")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, ".ao"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err == nil || len(h.conv.sentMessages()) != 1 {
		t.Fatalf("retry with an unrestorable file = %v after %d sends, want it refused unsent", err, len(h.conv.sentMessages()))
	}
	if err := os.Remove(filepath.Join(workspace, ".ao")); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatal(err)
	}
	sent = awaitSentTexts(h.conv, 2)
	if sent[1] != sent[0] || overflowFile(t, workspace, sent[1]) != msg.Text {
		t.Fatalf("retry = %q, want the same pointer with its file restored", sent[1])
	}
	if _, err := os.Stat(filepath.Join(workspace, ".ao", "attachments", ".gitignore")); err != nil {
		t.Fatalf("retry left overflow files visible to git: %v", err)
	}
}

func TestCodexGetsAPointerForShortOrchestratorText(t *testing.T) {
	for name, text := range map[string]string{
		"short":         "build finished",
		"one long line": strings.Repeat("é", 400),
	} {
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
			if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: text, ClientMessageID: "s-1",
				Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}); err != nil {
				t.Fatal(err)
			}
			sent := awaitSentTexts(h.conv, 1)
			if len(sent) != 1 || !strings.Contains(sent[0], "for the full text of 1 update:") || len(sent[0]) > 250 || !utf8.ValidString(sent[0]) {
				t.Fatalf("provider input = %q, want a short pointer", sent)
			}
			if got := overflowFile(t, workspace, sent[0]); got != "[from worker-1] "+text {
				t.Fatalf("overflow file = %q", got)
			}
		})
	}
}

func TestRetryIgnoresAQuotedOverflowPathFromAnotherSession(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
	msg := ports.ChatUserMessage{Text: "why did worker-2 miss .ao/attachments/attachment-updates-0123456789abcdef.md?",
		ClientMessageID: "q-1", Origin: domain.MessageOriginHuman}
	ctx := context.Background()
	turn, err := h.svc.Send(ctx, testSession, msg)
	if err != nil {
		t.Fatal(err)
	}
	awaitSentTexts(h.conv, 1)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: errors.New("provider failed")})
	failedTurnSnapshot(t, h, turn.ID)
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatal(err)
	}
	if sent := awaitSentTexts(h.conv, 2); sent[1] != msg.Text {
		t.Fatalf("retry = %q, want the prompt unchanged", sent[1])
	}
	if _, err := os.Stat(filepath.Join(workspace, ".ao")); !os.IsNotExist(err) {
		t.Fatalf("retry of a quoted path wrote into the worktree: %v", err)
	}
}

func TestCodexKeepsTextInlineWhenItShould(t *testing.T) {
	long := longText("words")
	for name, tc := range map[string]struct {
		harness   domain.AgentHarness
		workspace func(t *testing.T) string
		msg       ports.ChatUserMessage
	}{
		"typed by the user": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "h-1", Origin: domain.MessageOriginHuman}},
		"relayed for the user": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "h-2", Origin: domain.MessageOriginAutomation, AuthoredByUser: true}},
		"merge conflict": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: domain.PRNudgeClientID("merge-conflict:1", "a"), Origin: domain.MessageOriginAutomation}},
		"another harness": {domain.HarnessClaudeCode, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "c-1", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
		"no workspace": {domain.HarnessCodex, func(*testing.T) string { return "" },
			ports.ChatUserMessage{Text: long, ClientMessageID: "w-1", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
		"unwritable workspace": {domain.HarnessCodex, func(t *testing.T) string {
			ws := t.TempDir()
			if err := os.WriteFile(filepath.Join(ws, ".ao"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			return ws
		}, ports.ChatUserMessage{Text: long, ClientMessageID: "w-2", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarnessInWorkspace(t, nil, keepStore, tc.harness, tc.workspace(t))
			if _, err := h.svc.Send(context.Background(), testSession, tc.msg); err != nil {
				t.Fatal(err)
			}
			if sent := awaitSentTexts(h.conv, 1); len(sent) != 1 || sent[0] != tc.msg.Text {
				t.Fatalf("provider input = %q, want the message unchanged", sent)
			}
		})
	}
}

func tempWorkspace(t *testing.T) string { return t.TempDir() }

func TestCodexFoldsABurstOfSmallOrchestratorMessagesIntoOnePointer(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
	injectReviews(t, h)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "burst-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	var small []string
	for i := range 12 {
		sender := "worker-" + string(rune('a'+i))
		text := "report " + strings.Repeat("x", 200)
		small = append(small, "[from "+sender+"] "+text)
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: "burst-" + sender,
			Origin: domain.MessageOriginAutomation, SenderSessionID: sender,
		}); err != nil {
			t.Fatal(err)
		}
	}
	conflict := "Merge conflict on PR #1: rebase now"
	for _, msg := range []ports.ChatUserMessage{
		{Text: "typed while busy", ClientMessageID: "burst-typed", Origin: domain.MessageOriginHuman},
		{Text: conflict, ClientMessageID: domain.PRNudgeClientID("merge-conflict:1", "b"), Origin: domain.MessageOriginAutomation},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	sent := awaitSentTexts(h.conv, 2)
	if len(sent) != 2 {
		t.Fatalf("provider inputs = %d", len(sent))
	}
	items := parseDeliveredBatch(t, sent[1])
	if len(items) != 3 || items[0].Text != "typed while busy" || items[2].Text != conflict {
		t.Fatalf("items = %+v, want typed, one pointer, merge conflict", items)
	}
	if len(items[1].Text) > 1024 || !strings.Contains(items[1].Text, "full text of 12 updates:") || items[1].SenderSessionID != "" {
		t.Fatalf("pointer = %q", items[1].Text)
	}
	file := overflowFile(t, workspace, items[1].Text)
	for _, text := range small {
		if !strings.Contains(file, text) {
			t.Fatalf("overflow file is missing %q", text[:20])
		}
		if _, body, _ := strings.Cut(text, "] "); !transcriptHas(t, h, body) {
			t.Fatalf("transcript lost %q", text[:20])
		}
	}
}
