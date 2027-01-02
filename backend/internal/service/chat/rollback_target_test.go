package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// messageRollbackRecorder is a provider that names turns by the user message
// that opened them, like `agy acp`.
type messageRollbackRecorder struct {
	*fakeConversation

	mu       sync.Mutex
	targets  []ports.ChatRollbackTarget
	recorded []ports.ChatRollbackTarget
	blocked  error
	// applied runs once the provider has discarded the history.
	applied func()
}

func (m *messageRollbackRecorder) SendBlocked() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.blocked
}

func (m *messageRollbackRecorder) block(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.blocked = err
}

func (m *messageRollbackRecorder) RollbackRecorded(_ context.Context, target ports.ChatRollbackTarget) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.recorded = append(m.recorded, target)
	// Like agy, the provider drops its record of the rollback it was told of.
	var pending *ports.ChatRollbackPending
	if errors.As(m.blocked, &pending) && reflect.DeepEqual(pending.Target, target) {
		m.blocked = nil
	}
}

func (m *messageRollbackRecorder) recordedTargets() []ports.ChatRollbackTarget {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]ports.ChatRollbackTarget(nil), m.recorded...)
}

func newMessageRollbackRecorder(caps ports.ChatCapabilities) *messageRollbackRecorder {
	conv := newFakeConversation()
	conv.caps = caps
	return &messageRollbackRecorder{fakeConversation: conv}
}

func (m *messageRollbackRecorder) RollbackToMessage(_ context.Context, target ports.ChatRollbackTarget) error {
	m.mu.Lock()
	m.targets = append(m.targets, target)
	applied := m.applied
	m.mu.Unlock()
	if applied != nil {
		applied()
	}
	return nil
}

// Steer lands guidance on the running turn; only a recorder that advertises
// steering is asked to.
func (m *messageRollbackRecorder) Steer(_ context.Context, providerTurnID string, _ ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	return ports.ChatTurnRef{ProviderTurnID: providerTurnID}, nil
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
	awaitTurnSettled(t, h, turn.ID)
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
	want := ports.ChatRollbackTarget{
		ProviderTurnID: "provider-turn-2", ClientMessageID: "client-2", UserMessages: []string{"second"},
	}
	if targets := recorder.rollbackTargets(); len(targets) != 1 || !reflect.DeepEqual(targets[0], want) {
		t.Fatalf("rollback targets = %+v, want [%+v]", targets, want)
	}
}

func TestMessageAnchoredRollbackSendsEveryLaterMessageInOrder(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	// The same text twice: only the position tells the two turns apart.
	first := sendWithClientID(t, h, "same", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	sendWithClientID(t, h, "same", "client-2", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	sendWithClientID(t, h, "third", "client-3", "provider-turn-3")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 6 })

	if _, err := h.svc.Rollback(ctx, testSession, first, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 {
		t.Fatalf("rollback targets = %+v, want one", targets)
	}
	if want := []string{"same", "same", "third"}; !reflect.DeepEqual(targets[0].UserMessages, want) {
		t.Fatalf("user messages = %q, want %q", targets[0].UserMessages, want)
	}
	if targets[0].ProviderTurnID != "provider-turn-1" || targets[0].ClientMessageID != "client-1" {
		t.Fatalf("target = %+v, want the first turn", targets[0])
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

// replyWithItem sends text and has the provider answer it with reply under
// itemID, the way agy names a reply after its step number.
func replyWithItem(t *testing.T, h *harness, text, clientMessageID, providerTurn, itemID, reply string) string {
	t.Helper()
	turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: text, Origin: domain.MessageOriginHuman, ClientMessageID: clientMessageID,
	})
	if err != nil {
		t.Fatalf("Send %q: %v", text, err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: providerTurn},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: providerTurn, ProviderItemID: itemID, Text: reply},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurn, TurnState: domain.TurnStateCompleted},
	)
	awaitTurnSettled(t, h, turn.ID)
	return turn.ID
}

// A provider that names items by position reuses a rolled-back reply's id for
// its next reply. That reply must show, not fold into the hidden row.
func TestReplyReusingARolledBackItemIDShowsInTheTimeline(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	replyWithItem(t, h, "APPLE", "client-1", "provider-turn-1", "step-1", "OK apple")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	banana := replyWithItem(t, h, "BANANA", "client-2", "provider-turn-2", "step-3", "OK banana")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })

	if _, err := h.svc.Rollback(ctx, testSession, banana, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	replyWithItem(t, h, "which words?", "client-3", "provider-turn-3", "step-3", "APPLE")

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, message := range s.Messages {
			if message.Text == "APPLE" && message.Role == domain.MessageRoleAssistant {
				return true
			}
		}
		return false
	})
	requireMessageTexts(t, snapshot.Messages, []string{"APPLE", "OK apple", "which words?", "APPLE"})
}

func TestMessageAnchoredRollbackMarksAFailedTurnsMessageAsMaybeUndelivered(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	first := sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	// The second prompt fails because agy had lost the session: it keeps its
	// provider turn id though agy never recorded it.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "continue", Origin: domain.MessageOriginHuman, ClientMessageID: "client-2",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateFailed,
			Err: ports.ErrChatProviderSessionLost,
		},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-2" && turn.State == domain.TurnStateFailed {
				return true
			}
		}
		return false
	})

	if _, err := h.svc.Rollback(ctx, testSession, first, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 {
		t.Fatalf("rollback targets = %+v, want one", targets)
	}
	if want := []string{"first", "continue"}; !reflect.DeepEqual(targets[0].UserMessages, want) {
		t.Fatalf("user messages = %q, want %q", targets[0].UserMessages, want)
	}
	if want := []bool{false, true}; !reflect.DeepEqual(targets[0].MaybeUndelivered, want) {
		t.Fatalf("maybe undelivered = %v, want %v", targets[0].MaybeUndelivered, want)
	}
}

func TestMessageAnchoredRollbackIncludesSteersInTheirTurn(t *testing.T) {
	caps := rollbackCaps()
	caps[ports.ChatCapabilitySteer] = true
	recorder := newMessageRollbackRecorder(caps)
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "second", Origin: domain.MessageOriginHuman, ClientMessageID: "client-2",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"})
	if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
		Text: "use the other file", Origin: domain.MessageOriginHuman, ClientMessageID: "steer-1",
	}); err != nil {
		t.Fatalf("Steer: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{
			Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-2",
			ProviderItemID: "msg-provider-turn-2", Text: "done",
		},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	second := ""
	sendWithClientID(t, h, "third", "client-3", "provider-turn-3")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-2" {
				second = turn.ID
			}
		}
		return len(s.Messages) == 6
	})

	if _, err := h.svc.Rollback(ctx, testSession, second, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 {
		t.Fatalf("rollback targets = %+v, want one", targets)
	}
	if want := []string{"second", "use the other file", "third"}; !reflect.DeepEqual(targets[0].UserMessages, want) {
		t.Fatalf("user messages = %q, want %q", targets[0].UserMessages, want)
	}
	// The agent may record the steer as an input of its own or fold it in.
	if want := []bool{false, true, false}; !reflect.DeepEqual(targets[0].MaybeUndelivered, want) {
		t.Fatalf("maybe undelivered = %v, want %v", targets[0].MaybeUndelivered, want)
	}
	if targets[0].ClientMessageID != "client-2" {
		t.Fatalf("target = %+v, want the second turn's opening message", targets[0])
	}
}

// A resume after every turn was rolled back is the agent's first prompt again,
// so the standing instructions must lead it; one that kept a turn is not. A
// prompt queued while the session slept has not reached the agent yet.
func TestResumeAfterEveryTurnRolledBackHasNoPriorTurns(t *testing.T) {
	for _, tc := range []struct {
		name        string
		rollBack    string
		queueBefore bool
		failBefore  bool
		keptFailed  bool
		wantPrior   bool
	}{
		{"every turn rolled back", "turn-1", false, false, false, false},
		{"first turn kept", "turn-2", false, false, false, true},
		{"every turn rolled back, a prompt queued before resume", "turn-1", true, false, false, false},
		{"first turn kept, a prompt queued before resume", "turn-2", true, false, false, true},
		{"every turn rolled back, a prompt failed before it was sent", "turn-1", false, true, false, false},
		{"first turn kept, a prompt failed before it was sent", "turn-2", false, true, false, true},
		// A turn the agent took and then failed is still its history.
		{"first turn kept, failed after the agent took it", "turn-2", false, false, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessAgy,
				Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
			})
			if err != nil {
				t.Fatal(err)
			}
			newService := func(resumed *ports.ChatResumeConfig) *chatsvc.Service {
				conv := newFakeConversation()
				conv.providerConversationID = "agy-cascade"
				return chatsvc.New(chatsvc.Options{
					Store: st, Reader: fullSnapshotReader(st), Sessions: st,
					Drivers: fakeRegistry{driver: fakeDriver{conv: conv, resumeCfg: resumed}},
					Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
				})
			}
			cfg := chatsvc.StartConfig{
				SessionID: created.ID, ProjectID: testProject, Harness: domain.HarnessAgy,
				WorkspacePath: t.TempDir(),
			}
			svc := newService(nil)
			if _, err := svc.Start(ctx, cfg); err != nil {
				t.Fatal(err)
			}
			if err := svc.Stop(ctx, created.ID); err != nil {
				t.Fatal(err)
			}
			conversation, err := st.ConversationForSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			session, _, err := st.GetSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			for _, n := range []string{"1", "2"} {
				if _, err := st.AppendUserMessage(ctx, conversation.ID, created.ID, session.Metadata.ControllerGeneration,
					domain.ConversationMessage{ID: "message-" + n, Origin: domain.MessageOriginHuman, Text: "prompt " + n},
					"turn-"+n, time.Now()); err != nil {
					t.Fatalf("AppendUserMessage %s: %v", n, err)
				}
				if err := st.BindTurnToProvider(ctx, "turn-"+n, "provider-turn-"+n, time.Now()); err != nil {
					t.Fatalf("BindTurnToProvider %s: %v", n, err)
				}
			}
			if _, err := st.RollbackTurns(ctx, conversation.ID, tc.rollBack, time.Now()); err != nil {
				t.Fatalf("RollbackTurns: %v", err)
			}
			if tc.keptFailed {
				if err := st.SettleTurnByID(ctx, "turn-1", domain.TurnStateFailed, "the agent stopped", time.Now()); err != nil {
					t.Fatalf("SettleTurnByID: %v", err)
				}
			}
			if tc.failBefore {
				// A prompt AO recorded, then failed before the provider took it.
				if _, err := st.AppendUserMessage(ctx, conversation.ID, created.ID, session.Metadata.ControllerGeneration,
					domain.ConversationMessage{ID: "message-unsent", Origin: domain.MessageOriginHuman, Text: "unsent prompt"},
					"turn-unsent", time.Now()); err != nil {
					t.Fatalf("AppendUserMessage: %v", err)
				}
				if err := st.SettleTurnByID(ctx, "turn-unsent", domain.TurnStateFailed, "provider input could not be recorded", time.Now()); err != nil {
					t.Fatalf("SettleTurnByID: %v", err)
				}
			}
			if tc.queueBefore {
				// A prompt sent while the session sleeps is queued before it resumes.
				record, _, err := st.GetSession(ctx, created.ID)
				if err != nil {
					t.Fatal(err)
				}
				now := time.Now()
				if changed, err := st.SetSessionHibernated(ctx, created.ID, record.Revision, &now); err != nil || !changed {
					t.Fatalf("hibernate session: %v, changed=%v", err, changed)
				}
				queued, err := svc.QueueUserMessage(ctx, created.ID, ports.ChatUserMessage{
					Text: "queued prompt", Origin: domain.MessageOriginHuman, ClientMessageID: "queued-1",
				})
				if err != nil || queued.State != domain.TurnStateQueued {
					t.Fatalf("queue a prompt: turn=%+v err=%v", queued, err)
				}
			}

			var resumed ports.ChatResumeConfig
			svc = newService(&resumed)
			cfg.ProviderConversationID = "agy-cascade"
			if _, err := svc.Start(ctx, cfg); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = svc.Stop(ctx, created.ID) })
			if resumed.HasPriorTurns != tc.wantPrior {
				t.Fatalf("HasPriorTurns = %v, want %v", resumed.HasPriorTurns, tc.wantPrior)
			}
		})
	}
}

// failingRollbackStore fails AO's write of a rollback.
type failingRollbackStore struct{ chatsvc.Store }

func (failingRollbackStore) RollbackTurns(context.Context, string, string, time.Time) (int, error) {
	return 0, errors.New("disk full")
}

// The provider keeps what it needs to finish a rollback until AO records it,
// so it is told only once AO has.
func TestMessageAnchoredRollbackTellsTheProviderOnlyOnceAORecordedIt(t *testing.T) {
	for _, tc := range []struct {
		name         string
		failWrite    bool
		wantRecorded int
	}{
		{"recorded", false, 1},
		{"AO write failed", true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := newMessageRollbackRecorder(rollbackCaps())
			h := newHarnessWithConversationAndStore(t, recorder, func(st *store.Store) chatsvc.Store {
				if tc.failWrite {
					return failingRollbackStore{st}
				}
				return st
			})
			turn := sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

			_, err := h.svc.Rollback(context.Background(), testSession, turn, "")
			if tc.failWrite != (err != nil) {
				t.Fatalf("Rollback err = %v", err)
			}
			if len(recorder.rollbackTargets()) != 1 {
				t.Fatalf("provider rollbacks = %+v, want one", recorder.rollbackTargets())
			}
			recorded := recorder.recordedTargets()
			if len(recorded) != tc.wantRecorded {
				t.Fatalf("recorded = %+v, want %d", recorded, tc.wantRecorded)
			}
			if tc.wantRecorded == 1 && !reflect.DeepEqual(recorded[0], recorder.rollbackTargets()[0]) {
				t.Fatalf("recorded %+v, want the rolled-back target %+v", recorded[0], recorder.rollbackTargets()[0])
			}
		})
	}
}

// While a rollback is unsettled the provider can take no prompt. The send is
// refused before AO records it, so the composer can hand the draft back
// without a failed copy in the timeline.
func TestSendIsRefusedBeforeItIsRecordedWhileARollbackIsUnsettled(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	recorder.block(fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed))
	_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "next", Origin: domain.MessageOriginHuman, ClientMessageID: "client-2",
	})
	if !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("Send err = %v, want the unsettled rollback", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range snapshot.Messages {
		if message.ClientMessageID == "client-2" {
			t.Fatalf("refused send was recorded: %+v", message)
		}
	}

	// A retry of a message AO recorded before gets its usual answer.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("retry of a recorded message refused: %v", err)
	}
}

// A send refused for a pending rollback names the turn to roll back, so a
// client that did not start that rollback can act on it.
func TestRefusedSendNamesThePendingRollbackTurn(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	first := sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	recorder.block(&ports.ChatRollbackPending{
		Target: ports.ChatRollbackTarget{ProviderTurnID: "provider-turn-1", ClientMessageID: "client-1", UserMessages: []string{"first"}},
		Err:    fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed),
	})
	_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "next", Origin: domain.MessageOriginHuman, ClientMessageID: "client-2",
	})
	var pending *chatsvc.RollbackPendingError
	if !errors.As(err, &pending) || !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("Send err = %v, want the pending rollback named", err)
	}
	if pending.TurnID != first || pending.Text != "first" {
		t.Fatalf("pending = %+v, want turn %s beginning \"first\"", pending, first)
	}
}

// The provider holds what AO sent it, not what the user wrote: a shared skill
// named by the opening message or a steer goes as its instructions instead.
func TestMessageAnchoredRollbackNamesInputsAsTheProviderReceivedThem(t *testing.T) {
	caps := rollbackCaps()
	caps[ports.ChatCapabilitySteer] = true
	recorder := newMessageRollbackRecorder(caps)
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	shareSkills(t, h, shareSkill(t, "deploy", "Ship it with ./ship.sh"))

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "/deploy to staging", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
		Text: "/deploy to production too", Origin: domain.MessageOriginHuman, ClientMessageID: "steer-1",
	}); err != nil {
		t.Fatalf("Steer: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{
			Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "msg-provider-turn-1", Text: "deployed",
		},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	first := ""
	sendWithClientID(t, h, "second", "client-2", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-1" {
				first = turn.ID
			}
		}
		return len(s.Messages) == 4
	})
	h.conv.mu.Lock()
	sent := h.conv.sent[0].Text
	h.conv.mu.Unlock()
	if !strings.HasPrefix(sent, "Use the \"deploy\" skill.\n\nto staging") {
		t.Fatalf("sent %q, want the skill expanded", sent)
	}

	if _, err := h.svc.Rollback(ctx, testSession, first, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 || len(targets[0].UserMessages) != 3 {
		t.Fatalf("rollback targets = %+v, want one with three inputs", targets)
	}
	got := targets[0].UserMessages
	if got[0] != sent {
		t.Fatalf("opening input = %q, want what the provider was sent %q", got[0], sent)
	}
	if !strings.HasPrefix(got[1], "Use the \"deploy\" skill.\n\nto production too") {
		t.Fatalf("steer input = %q, want what the provider was sent", got[1])
	}
	if got[2] != "second" {
		t.Fatalf("later input = %q, want %q", got[2], "second")
	}
}

// Queued messages that drained into one prompt are one input to the provider.
func TestMessageAnchoredRollbackNamesADrainedBatchAsOneInput(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	for _, msg := range []ports.ChatUserMessage{
		{Text: "from worker one", ClientMessageID: "batch-one", Origin: domain.MessageOriginAutomation,
			SenderSessionID: "worker-one", SenderProjectID: "project-one", SenderDisplayName: "Worker One"},
		{Text: "from worker two", ClientMessageID: "batch-two", Origin: domain.MessageOriginAutomation,
			SenderSessionID: "worker-two", SenderProjectID: "project-two", SenderDisplayName: "Worker Two"},
	} {
		if turn, err := h.svc.Send(ctx, testSession, msg); err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("queue %q: turn=%+v err=%v", msg.Text, turn, err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
	)
	batch := ""
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-2" && turn.State == domain.TurnStateCompleted {
				batch = turn.ID
			}
		}
		return batch != ""
	})

	if _, err := h.svc.Rollback(ctx, testSession, batch, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 {
		t.Fatalf("rollback targets = %+v, want one", targets)
	}
	if want := []string{h.conv.sentTexts()[1]}; !reflect.DeepEqual(targets[0].UserMessages, want) {
		t.Fatalf("user messages = %q, want the one prompt the batch was sent as %q", targets[0].UserMessages, want)
	}
}

// A reordered queue reaches the provider in its new order, as one turn: the
// messages waiting together go as one input. Rolling that turn back names the
// one prompt the provider took; a message that rode in it is not a turn of its
// own to roll back.
func TestMessageAnchoredRollbackFollowsAReorderedQueue(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	var queued []string
	for _, text := range []string{"alpha", "beta"} {
		h.advance(time.Second)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, Origin: domain.MessageOriginHuman, ClientMessageID: "client-" + text,
		})
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("queue %q: turn=%+v err=%v", text, turn, err)
		}
		queued = append(queued, turn.ID)
	}
	alpha, beta := queued[0], queued[1]
	if err := h.svc.ReorderQueuedTurns(ctx, testSession, []string{beta, alpha}); err != nil {
		t.Fatalf("ReorderQueuedTurns: %v", err)
	}
	h.advance(time.Second)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 2 })
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-2" {
				return turn.State == domain.TurnStateCompleted
			}
		}
		return false
	})
	sent := h.conv.sentTexts()
	if len(sent) != 2 || sent[0] != "active" {
		t.Fatalf("sent %q, want the reordered messages as one input after active", sent)
	}
	items := parseDeliveredBatch(t, sent[1])
	if len(items) != 2 || items[0].Text != "beta" || items[1].Text != "alpha" {
		t.Fatalf("batch = %+v, want beta then alpha", items)
	}

	if _, err := h.svc.Rollback(ctx, testSession, alpha, ""); err == nil {
		t.Fatal("rolled back a message that rode in another turn")
	}
	if _, err := h.svc.Rollback(ctx, testSession, beta, ""); err != nil {
		t.Fatalf("Rollback of the reordered turn: %v", err)
	}
	targets := recorder.rollbackTargets()
	if len(targets) != 1 || targets[0].ProviderTurnID != "provider-turn-2" ||
		len(targets[0].UserMessages) != 1 || targets[0].UserMessages[0] != sent[1] {
		t.Fatalf("rollback targets = %+v, want provider-turn-2 and the one prompt it took", targets)
	}
}

// A retry while a rollback is unsettled is refused before its attempt is
// recorded, so the failed turn can still be retried once the rollback settles.
func TestRetryWhileARollbackIsUnsettledKeepsTheRetry(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed},
	)
	failed := ""
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-1" && turn.State == domain.TurnStateFailed {
				failed = turn.ID
			}
		}
		return failed != ""
	})

	recorder.block(fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed))
	if _, err := h.svc.RetryTurn(ctx, testSession, failed); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("RetryTurn err = %v, want the unsettled rollback", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if _, found, err := h.st.RetryTurnIDForSource(ctx, conversation.ID, failed); err != nil || found {
		t.Fatalf("refused retry recorded an attempt: found=%v err=%v", found, err)
	}

	recorder.block(nil)
	retried, err := h.svc.RetryTurn(ctx, testSession, failed)
	if err != nil {
		t.Fatalf("RetryTurn once settled: %v", err)
	}
	if retried.ID == failed || retried.State == domain.TurnStateFailed {
		t.Fatalf("retry = %+v, want a new attempt sent", retried)
	}
	if got := h.conv.sentTexts(); len(got) != 2 || got[1] != "first" {
		t.Fatalf("sent %q, want the retried prompt sent", got)
	}
}

// Work queued behind a turn waits while a rollback is unsettled instead of
// being claimed and failed, and goes once the provider can take it.
func TestQueuedWorkWaitsForAnUnsettledRollback(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued", Origin: domain.MessageOriginHuman, ClientMessageID: "client-queued",
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue: turn=%+v err=%v", queued, err)
	}

	recorder.block(fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed))
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-1" {
				return turn.State == domain.TurnStateCompleted
			}
		}
		return false
	})
	if got, err := h.st.TurnByID(ctx, queued.ID); err != nil || got.State != domain.TurnStateQueued {
		t.Fatalf("queued turn = %+v, %v, want it still queued", got, err)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("sent %q while the rollback was unsettled", got)
	}

	// Send now says why instead of leaving the message for a later drain.
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("PromoteQueuedTurn err = %v, want the unsettled rollback", err)
	}

	recorder.block(nil)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "later", Origin: domain.MessageOriginHuman, ClientMessageID: "client-later",
	}); err != nil {
		t.Fatalf("Send once settled: %v", err)
	}
	// The waiting message goes next: alone, or leading the later one when both
	// are waiting by the time the queue drains.
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) >= 2 })
	if next := h.conv.sentTexts()[1]; next != "queued" {
		if items := parseDeliveredBatch(t, next); items[0].Text != "queued" {
			t.Fatalf("sent %+v, want the waiting message first", items)
		}
	}
}

// A client that goes away after the provider discarded the history does not
// leave AO's timeline showing what the agent forgot.
func TestRollbackTheProviderConfirmedIsRecordedAfterTheClientLeaves(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	second := sendWithClientID(t, h, "second", "client-2", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	recorder.applied = cancel
	discarded, err := h.svc.Rollback(ctx, testSession, second, "")
	if err != nil || discarded != 1 {
		t.Fatalf("Rollback = %d, %v, want the confirmed rollback recorded", discarded, err)
	}
	turn, err := h.st.TurnByID(context.Background(), second)
	if err != nil || turn.RolledBackAt == nil {
		t.Fatalf("turn = %+v, %v, want it rolled back", turn, err)
	}
	if got := recorder.recordedTargets(); len(got) != 1 {
		t.Fatalf("provider told of %d recorded rollbacks, want 1", len(got))
	}
}

// A rollback AO recorded while the provider was never told of it, because the
// daemon stopped in between, would block every send: AO tells it again rather
// than asking for the turn, which it no longer shows, to be rolled back again.
func TestSendFinishesARollbackAORecordedButTheProviderWasNotToldOf(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	first := sendWithClientID(t, h, "first", "client-1", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	second := sendWithClientID(t, h, "second", "client-2", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	if _, err := h.svc.Rollback(ctx, testSession, second, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	target := recorder.rollbackTargets()[0]
	unconfirmed := fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed)

	// The record the provider kept, as if it had not been told.
	recorder.block(&ports.ChatRollbackPending{Target: target, Err: unconfirmed})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "third", Origin: domain.MessageOriginHuman, ClientMessageID: "client-3",
	}); err != nil {
		t.Fatalf("Send after a recorded rollback: %v", err)
	}
	if got := recorder.recordedTargets(); len(got) != 2 || !reflect.DeepEqual(got[1], target) {
		t.Fatalf("provider told of %+v, want the recorded rollback again", got)
	}

	// One AO has not recorded keeps blocking.
	recorder.block(&ports.ChatRollbackPending{
		Target: ports.ChatRollbackTarget{ProviderTurnID: "provider-turn-1", ClientMessageID: "client-1", UserMessages: []string{"first"}},
		Err:    unconfirmed,
	})
	_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "fourth", Origin: domain.MessageOriginHuman, ClientMessageID: "client-4",
	})
	var pending *chatsvc.RollbackPendingError
	if !errors.As(err, &pending) || pending.TurnID != first {
		t.Fatalf("Send err = %v, want the unrecorded rollback of %s blocking", err, first)
	}
}

// A steer that falls back to a new send while a rollback is unsettled is
// refused before it claims the queue: the queued messages never reached the
// provider, so they stay queued rather than failing as uncertain.
func TestSteerOrSendLeavesTheQueueWhileARollbackIsUnsettled(t *testing.T) {
	recorder := newMessageRollbackRecorder(rollbackCaps())
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued", Origin: domain.MessageOriginHuman, ClientMessageID: "client-queued",
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue: turn=%+v err=%v", queued, err)
	}
	recorder.block(fmt.Errorf("%w: roll back the same turn again", ports.ErrChatRollbackUnconfirmed))
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ProviderTurnID == "provider-turn-1" {
				return turn.State == domain.TurnStateCompleted
			}
		}
		return false
	})

	_, err = h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
		Text: "steer", Origin: domain.MessageOriginHuman, ClientMessageID: "client-steer",
	}, false)
	if !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("SteerOrSend err = %v, want the unsettled rollback", err)
	}
	if got, err := h.st.TurnByID(ctx, queued.ID); err != nil || got.State != domain.TurnStateQueued {
		t.Fatalf("queued turn = %+v, %v, want it still queued", got, err)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("sent %q while the rollback was unsettled", got)
	}
}
