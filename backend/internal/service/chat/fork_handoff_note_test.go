package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/sessionfork"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// A text-handoff fork's agent gets the copied conversation as standing
// context, and keeps it when its controller restarts later.
func TestForkHandoffNoteStaysWithTheForkAcrossRestarts(t *testing.T) {
	st := openStore(t)
	ctx := context.Background()
	conversation := newFakeConversation()
	var started ports.ChatStartConfig
	var resumed ports.ChatResumeConfig
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st,
		Drivers: fakeRegistry{driver: fakeDriver{conv: conversation, startCfg: &started, resumeCfg: &resumed}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return "fork-handoff" },
	})
	t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })

	workspace := t.TempDir()
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, WorkspacePath: workspace,
		SystemPrompt: "standing rules", ForkHandoffNote: "COPIED-CONVERSATION",
	}); err != nil {
		t.Fatalf("Start fork: %v", err)
	}
	if !strings.Contains(started.SystemPrompt, "standing rules") || !strings.Contains(started.SystemPrompt, "COPIED-CONVERSATION") {
		t.Fatalf("first start system prompt = %q, want the rules and the copied conversation", started.SystemPrompt)
	}

	if err := svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, WorkspacePath: workspace,
		SystemPrompt: "standing rules", ProviderConversationID: conversation.ProviderConversationID(),
	}); err != nil {
		t.Fatalf("restart fork: %v", err)
	}
	if !strings.Contains(resumed.SystemPrompt, "COPIED-CONVERSATION") {
		t.Fatalf("restart system prompt = %q, want the copied conversation kept", resumed.SystemPrompt)
	}
}

// An agent with no native fork is forked with its conversation copied as
// text, from its latest turn only.
func TestAnAgentThatCantForkIsForkedWithItsConversationAsText(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	turn, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "remember the code word heron", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "answer", ProviderEventID: "answer", Text: "Noted: heron."},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "done", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}

	source, err := h.svc.SessionForkSource(ctx, rec, "")
	if err != nil {
		t.Fatal(err)
	}
	if source.Refusal != "" || source.ContextMode != domain.ForkContextTextHandoff || source.LatestTurnID != turn.ID {
		t.Fatalf("source = %+v, want a text handoff from turn %s", source, turn.ID)
	}
	if source.AnyTurn || source.PrepareChat != nil || source.Handoff == nil {
		t.Fatalf("source = %+v, want latest turn only, no native fork, a handoff", source)
	}
	// A turn the original finishes after the fork was planned isn't the fork's.
	h.advance(time.Minute)
	later, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "a later question", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: later.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: later.ProviderTurnID, ProviderItemID: "later", ProviderEventID: "later", Text: "a later answer"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: later.ProviderTurnID, ProviderEventID: "later-done", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted
	})
	note, err := source.Handoff(ctx, ports.ForkTarget{SessionID: "fork-1", WorkspacePath: "/forks/fork-1"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"remember the code word heron", "Noted: heron.", "forked from Orchestrator session " + string(testSession), "/forks/fork-1"} {
		if !strings.Contains(note, want) {
			t.Errorf("note is missing %q:\n%s", want, note)
		}
	}
	if strings.Contains(note, "a later question") {
		t.Errorf("note includes a turn finished after the fork was planned:\n%s", note)
	}

	older, err := h.svc.SessionForkSource(ctx, rec, "some-earlier-turn")
	if err != nil {
		t.Fatal(err)
	}
	if older.Refusal != sessionfork.CodeOlderTurn {
		t.Fatalf("older turn refusal = %q, want %q", older.Refusal, sessionfork.CodeOlderTurn)
	}
}

// Forking a fork that was given its conversation as text passes that
// conversation on: it lives in the fork's saved note, not its own turns.
func TestForkOfATextForkKeepsTheEarlierConversation(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.SetConversationBranchHandoffNote(ctx, conversation.ID, conversation.ActiveBranchID, "INHERITED: the code word is heron"); err != nil {
		t.Fatal(err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	note, err := h.svc.ForkHandoffNote(ctx, rec, ports.ForkTarget{SessionID: "fork-2", WorkspacePath: "/forks/fork-2"}, "", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(note, "INHERITED: the code word is heron") {
		t.Fatalf("note lost the inherited conversation:\n%s", note)
	}
}

type failingBranchStore struct {
	*sqlite.Store
	fail *atomic.Bool
}

func (f failingBranchStore) ConversationBranch(ctx context.Context, conversationID, branchID string) (domain.ConversationBranch, error) {
	if f.fail.Load() {
		return domain.ConversationBranch{}, errors.New("database is locked")
	}
	return f.Store.ConversationBranch(ctx, conversationID, branchID)
}

// A fork whose source's earlier conversation can't be read must fail, not
// start without it.
func TestForkNoteFailsWhenTheEarlierConversationCannotBeRead(t *testing.T) {
	var fail atomic.Bool
	h := newHarnessWithConversationAndStore(t, nil, func(st *sqlite.Store) chatsvc.Store { return failingBranchStore{st, &fail} })
	ctx := context.Background()
	fail.Store(true)
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ForkHandoffNote(ctx, rec, ports.ForkTarget{SessionID: "fork-3"}, "", time.Time{}); err == nil {
		t.Fatal("want an error when the source's branch can't be read")
	}
}

// A fork's first start resumes the provider conversation copied for it, into
// a conversation row with no settings yet. It runs with the session's model,
// effort, and approval mode, and saves them, as a new conversation does.
func TestForkFirstStartKeepsTheSessionsSettings(t *testing.T) {
	st := openStore(t)
	ctx := context.Background()
	var started ports.ChatStartConfig
	var resumed ports.ChatResumeConfig
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st,
		Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation(), startCfg: &started, resumeCfg: &resumed}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return "fork-settings" },
	})
	t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
		Model: "gpt-6.1", Effort: "high", Permissions: ports.PermissionMode("auto"), ForkFirstStart: true,
	}); err != nil {
		t.Fatalf("Start fork: %v", err)
	}
	if resumed.Model != "gpt-6.1" || resumed.Effort != "high" || resumed.Permissions != "auto" {
		t.Fatalf("resumed with %q / %q / %q, want the session's gpt-6.1 / high / auto", resumed.Model, resumed.Effort, resumed.Permissions)
	}
	conversation, err := st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if got := conversation.Settings; got.Model != "gpt-6.1" || got.ReasoningEffort != "high" || got.ApprovalMode != "auto" {
		t.Fatalf("conversation settings = %+v, want the session's", got)
	}
}

func TestTextForkIgnoresAResetAfterItsSelectedTurn(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	completeTurn(t, h, "selected value heron", "provider-turn-1")
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Turns) == 1 && snapshot.Turns[0].State == domain.TurnStateCompleted
	})
	record, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	source, err := h.svc.SessionForkSource(ctx, record, "")
	if err != nil || source.Handoff == nil {
		t.Fatalf("select fork: %+v, %v", source, err)
	}
	h.advance(time.Second)
	if err := h.st.UpsertActivity(ctx, h.ctrl.ConversationID(), "", domain.ConversationActivity{ID: "later-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Detail: []byte(`{"event":"context_reset"}`)}, h.now()); err != nil {
		t.Fatal(err)
	}
	completeTurn(t, h, "later value ibis", "provider-turn-2")
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Turns) == 2 && snapshot.Turns[1].State == domain.TurnStateCompleted
	})
	note, err := source.Handoff(ctx, ports.ForkTarget{SessionID: "selected-fork"})
	if err != nil || !strings.Contains(note, "selected value heron") || strings.Contains(note, "later value ibis") {
		t.Fatalf("fork after reset: %q, %v", note, err)
	}
}

func TestHistoricalCodexForkUsesOnlyTheSelectedReply(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	caps := productionCaps()
	caps[ports.ChatCapabilityFork] = true
	driver := &connectedSideForkDriver{}
	var current *fakeConversation
	var ids atomic.Int64
	driver.caps = caps
	driver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) {
		current = newFakeConversation()
		current.providerConversationID = fmt.Sprintf("thread-%d", ids.Add(1))
		current.turnSeq = int(ids.Load()) * 100
		current.setCapabilities(caps)
		return current, nil
	}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), Drivers: fakeRegistry{driver: driver},
		DataDir: t.TempDir(), Log: slog.New(slog.DiscardHandler), Now: func() time.Time { return now },
		NewID: func() string { return fmt.Sprintf("historical-fork-%d", ids.Add(1)) },
	})
	t.Cleanup(func() { svc.StopAll(ctx) })
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{st: st, svc: svc, ctrl: ctrl, conv: current}
	nextNative := func() string {
		current.mu.Lock()
		defer current.mu.Unlock()
		return fmt.Sprintf("provider-turn-%d", current.turnSeq+1)
	}
	selected := completeTurn(t, h, "selected heron .ao/attachments/selected.png", nextNative())
	next := completeTurn(t, h, "later ibis .ao/attachments/later.png", nextNative())
	for i, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex} {
		if err := svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
			TargetHarness: harness, IdempotencyKey: fmt.Sprintf("switch-%d", i),
		}); err != nil {
			t.Fatal(err)
		}
		h.conv = current
		h.ctrl, err = svc.Controller(testSession)
		if err != nil {
			t.Fatal(err)
		}
		completeTurn(t, h, fmt.Sprintf("switched later %d", i), nextNative())
	}
	record, found, err := st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("session found=%v err=%v", found, err)
	}
	source, err := svc.SessionForkSource(ctx, record, selected)
	if err != nil || source.Refusal != "" || source.ContextMode != domain.ForkContextTextHandoff || source.Handoff == nil || source.PrepareChat != nil {
		t.Fatalf("historical source = %+v, %v", source, err)
	}
	if source.LatestTurnID != selected || !source.AnyTurn || !source.LimitAttachments || strings.Join(source.AttachmentNames, ",") != "selected.png" || source.FilesTurnID != next || source.FilesSnapshotRef == "" || source.FilesAsOf.IsZero() {
		t.Fatalf("historical boundaries = %+v", source)
	}
	note, err := source.Handoff(ctx, ports.ForkTarget{SessionID: "historical-fork", WorkspacePath: t.TempDir()})
	if err != nil || !strings.Contains(note, "reply to selected heron") || strings.Contains(note, "later ibis") || strings.Contains(note, "switched later") {
		t.Fatalf("bounded note = %q, %v", note, err)
	}
	activeAnchor := nextNative()
	activeOlder := completeTurn(t, h, "current older", activeAnchor)
	latestAnchor := nextNative()
	completeTurn(t, h, "current latest", latestAnchor)
	for _, turnID := range []string{activeOlder, ""} {
		native, err := svc.SessionForkSource(ctx, record, turnID)
		if err != nil || native.Refusal != "" || native.ContextMode != domain.ForkContextNativeTurn || native.PrepareChat == nil || native.Handoff != nil {
			t.Fatalf("native source = %+v, %v", native, err)
		}
		if _, err := native.PrepareChat(ctx, ports.ForkTarget{SessionID: "native-fork", WorkspacePath: t.TempDir()}); err != nil {
			t.Fatal(err)
		}
	}
	if len(driver.anchors) != 2 || driver.anchors[0] != activeAnchor || driver.anchors[1] != latestAnchor || driver.sources[0] != record.Metadata.ProviderConversationID || driver.sources[1] != record.Metadata.ProviderConversationID {
		t.Fatalf("native anchors=%v sources=%v", driver.anchors, driver.sources)
	}
}
