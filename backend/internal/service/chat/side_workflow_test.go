package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type sideWorkflow struct {
	*harness
	driver  *connectedSideForkDriver
	changed *changedExcerptStore
}

func newSideWorkflow(t *testing.T, mode string, harnesses ...domain.AgentHarness) *sideWorkflow {
	t.Helper()
	return newSideWorkflowWithMCPServers(t, mode, []ports.ChatMCPServerConfig{{
		Name: "exploration", Type: "stdio", Command: "test-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)},
	}}, harnesses...)
}

func newSideWorkflowWithMCPServers(t *testing.T, mode string, servers []ports.ChatMCPServerConfig, harnesses ...domain.AgentHarness) *sideWorkflow {
	t.Helper()
	ctx := context.Background()
	st := openStore(t)
	main := newFakeConversation()
	driver := &connectedSideForkDriver{}
	driver.start = func(cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
		if cfg.SessionID == testSession {
			driver.mu.Lock()
			driver.mainConfig = cfg
			driver.mu.Unlock()
			return main, nil
		}
		conv := newFakeConversation()
		conv.providerConversationID = "fresh-" + string(cfg.SessionID)
		if driver.configureFork != nil {
			driver.configureFork(conv)
		}
		driver.mu.Lock()
		driver.forks = append(driver.forks, conv)
		driver.configs = append(driver.configs, cfg)
		driver.mu.Unlock()
		return conv, nil
	}
	harnessType := domain.HarnessCodex
	if len(harnesses) > 0 {
		harnessType = harnesses[0]
	}
	record, _, err := st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	record.Harness = harnessType
	if err := st.UpdateSession(ctx, record); err != nil {
		t.Fatal(err)
	}
	if harnessType == domain.HarnessCodex {
		caps := productionCaps()
		caps[ports.ChatCapabilityFork] = true
		main.setCapabilities(caps)
	}
	changed := &changedExcerptStore{Store: st, mode: mode}
	var ids atomic.Int64
	dataDir := t.TempDir()
	svc := chatsvc.New(chatsvc.Options{Store: changed, Reader: fullSnapshotReader(st), Sessions: st, Drivers: fakeRegistry{driver: driver}, AppRunID: "workflow", DataDir: dataDir, SkillSharingEnabled: func(context.Context) bool { return true }, NewID: func() string { return fmt.Sprintf("workflow-%d", ids.Add(1)) }})
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: harnessType, WorkspacePath: t.TempDir(), Model: "initial", Effort: "low", Permissions: "default", SystemPrompt: "Frozen instructions", MCPServers: servers})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.InitializeSideChats(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { svc.StopAll(ctx) })
	return &sideWorkflow{harness: &harness{st: st, svc: svc, ctrl: ctrl, conv: main, rendersDir: dataDir}, driver: driver, changed: changed}
}
func (h *sideWorkflow) source(t *testing.T) ports.ChatExcerptReference {
	t.Helper()
	turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "seed", ClientMessageID: "seed", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "source", Text: "Selected source text."}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	snap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Messages) == 2 && s.Turns[0].State == domain.TurnStateCompleted
	})
	if err := h.svc.DrainQueued(context.Background(), testSession); err != nil {
		t.Fatal(err)
	}
	source := snap.Messages[1]
	return ports.ChatExcerptReference{ConversationID: h.ctrl.ConversationID(), MessageID: source.ID, Revision: source.Revision, Text: "Selected source"}
}
func (h *sideWorkflow) side(t *testing.T, key string, force bool) domain.SideConversation {
	t.Helper()
	side, err := h.svc.CreateIndependentSideChat(context.Background(), testSession, chatsvc.SideCreateRequest{IdempotencyKey: key, ForceNew: force})
	if err != nil {
		t.Fatal(err)
	}
	return side
}
func (h *sideWorkflow) startedSide(t *testing.T, key string) domain.SideConversation {
	t.Helper()
	side := h.side(t, key, true)
	if _, err := h.svc.SendSideQuestion(t.Context(), testSession, side.ID, ports.ChatUserMessage{Text: "first question", ClientMessageID: "first"}); err != nil {
		t.Fatal(err)
	}
	return h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" }).Side
}
func (h *sideWorkflow) awaitSide(t *testing.T, id string, pred func(domain.SideSnapshot) bool) domain.SideSnapshot {
	t.Helper()
	var snap domain.SideSnapshot
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		var err error
		snap, err = h.svc.SideSnapshot(context.Background(), testSession, id, time.Time{}, 100)
		if err != nil {
			t.Fatal(err)
		}
		if pred(snap) {
			return snap
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("side did not settle: %+v", snap)
	return snap
}
func (h *sideWorkflow) provider(index int) *fakeConversation {
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		h.driver.mu.Lock()
		if len(h.driver.forks) > index {
			provider := h.driver.forks[index]
			h.driver.mu.Unlock()
			return provider
		}
		h.driver.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	panic("side provider was not started by a question")
}

func TestSideExplicitNewSharesAnchorAndKeepsMainIndependent(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	one := h.side(t, "one", true)
	two := h.side(t, "two", true)
	if one.ID == two.ID || one.AnchorTurnID != two.AnchorTurnID {
		t.Fatalf("explicit sides: %+v %+v", one, two)
	}
	reused := h.side(t, "reuse", false)
	if reused.ID == one.ID || reused.ID == two.ID {
		t.Fatal("separate creation keys merged unused drafts")
	}
	var anchor string
	for i, side := range []domain.SideConversation{one, two} {
		if _, err := h.svc.SendSideQuestion(context.Background(), testSession, side.ID, ports.ChatUserMessage{Text: "parallel", ClientMessageID: fmt.Sprint(i)}); err != nil {
			t.Fatal(err)
		}
		opened := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(i).sendCallCount() == 1 })
		if i == 0 {
			anchor = opened.Side.AnchorTurnID
		}
		if anchor == "" || opened.Side.AnchorTurnID != anchor {
			t.Fatal("first sends did not share the completed cutoff")
		}
	}
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "main still works", ClientMessageID: "main-active"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := h.svc.Controller(testSession); got != h.ctrl {
		t.Fatal("main ownership replaced")
	}
	if err := h.svc.Stop(context.Background(), testSession); err != nil {
		t.Fatal(err)
	}
	if sides, err := h.svc.ListIndependentSideChats(context.Background(), testSession); err != nil || len(sides) != 0 {
		t.Fatalf("parent stop retained sides: %v %v", sides, err)
	}
}

func TestSideCreationRetryRecoversDraftAfterMainAdvances(t *testing.T) {
	h := newSideWorkflow(t, "")
	ref := h.source(t)
	original := h.side(t, "original", true)
	ctx := t.Context()
	request := chatsvc.SideCreateRequest{IdempotencyKey: "unconfirmed-alias", Reference: &ref}
	accepted, err := h.svc.CreateIndependentSideChat(ctx, testSession, request)
	if err != nil || accepted.ID == original.ID {
		t.Fatalf("independent selection draft: %+v %v", accepted, err)
	}
	// The response is lost to the caller. The main completes another turn before retry.
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "advance", ClientMessageID: "advance"})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "advance", Text: "advanced"}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		for _, value := range snapshot.Turns {
			if value.ID == turn.ID {
				return value.State == domain.TurnStateCompleted
			}
		}
		return false
	})
	recovered, err := h.svc.CreateIndependentSideChat(ctx, testSession, request)
	if err != nil || recovered.ID != accepted.ID {
		t.Fatalf("retry: %+v %v", recovered, err)
	}
	sides, err := h.svc.ListIndependentSideChats(ctx, testSession)
	if err != nil || len(sides) != 2 {
		t.Fatalf("duplicate destinations: %+v %v", sides, err)
	}
	other := h.side(t, "intentional-new", true)
	if other.ID == original.ID {
		t.Fatal("explicit New reused the recovered destination")
	}
}

func TestBtwRetryAfterLostSendReplyAndClosedPrimary(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	ctx := t.Context()
	// The composer retains this ID for creation and question delivery on Retry.
	const key = "btw-client-message"
	first := h.side(t, key, true)
	message := ports.ChatUserMessage{Text: "Explain this", ClientMessageID: key}
	if _, err := h.svc.SendSideQuestion(ctx, testSession, first.ID, message); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, first.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	// Lose the send reply, close its destination, then retry with the frozen ID.
	if err := h.svc.CloseIndependentSideChat(ctx, testSession, first.ID); err != nil {
		t.Fatal(err)
	}
	retried := h.side(t, key, true)
	if retried.ID == first.ID {
		t.Fatal("retry reused a closed destination")
	}
	if _, err := h.svc.SendSideQuestion(ctx, testSession, retried.ID, message); err != nil {
		t.Fatalf("retry remains stuck: %v", err)
	}
	h.awaitSide(t, retried.ID, func(s domain.SideSnapshot) bool { return h.provider(1).sendCallCount() == 1 })
	if sides, err := h.svc.ListIndependentSideChats(ctx, testSession); err != nil || len(sides) != 1 || sides[0].ID != retried.ID {
		t.Fatalf("retry destinations: %+v %v", sides, err)
	}
}

func TestSideExcerptOnlyFallbackAndFrozenReceipt(t *testing.T) {
	for _, n := range []int{1, 2} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			h := newSideWorkflow(t, "")
			ref := h.source(t)
			side := h.side(t, "side", true)
			refs := []ports.ChatExcerptReference{ref}
			if n == 2 {
				second := ref
				second.Text = "source text"
				refs = append(refs, second)
			}
			msg := ports.ChatUserMessage{ClientMessageID: "excerpt-only", Excerpts: refs}
			turn, err := h.svc.SendSideQuestion(context.Background(), testSession, side.ID, msg)
			if err != nil {
				t.Fatal(err)
			}
			want := fmt.Sprintf("Use the attached %d chat excerpt(s) as context", n)
			if turn.Text != want {
				t.Fatalf("fallback %q", turn.Text)
			}
			if sides, err := h.svc.ListIndependentSideChats(context.Background(), testSession); err != nil || len(sides) != 1 || sides[0].Label != want || sides[0].ManualLabel {
				t.Fatalf("excerpt-only title = %+v, %v", sides, err)
			}
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			delivered := h.provider(0).sentTexts()[0]
			for _, part := range []string{want, "Selected source text.", "seed", "this", "it"} {
				if !strings.Contains(delivered, part) {
					t.Fatalf("missing %q: %s", part, delivered)
				}
			}
			h.changed.mode = "revision"
			h.changed.changed.Store(true)
			duplicate, err := h.svc.SendSideQuestion(context.Background(), testSession, side.ID, msg)
			if err != nil || duplicate.ID != turn.ID || h.provider(0).sendCallCount() != 1 {
				t.Fatalf("frozen retry %+v %v", duplicate, err)
			}
			encoded, _ := json.Marshal(turn)
			if strings.Contains(string(encoded), "Context") || strings.Contains(string(encoded), "user:\\n") {
				t.Fatalf("internal context leaked: %s", encoded)
			}
		})
	}
}

func TestSideCapturedSnapshotsSurviveReadsAndRetry(t *testing.T) {
	h := newSideWorkflow(t, "revision")
	ref := h.source(t)
	ref.ID, ref.Order = "captured", 1
	ref.Snapshot = &domain.ChatExcerptSnapshot{Version: 1, ReferenceFormat: "numbered-v1", RawText: "**Selected source**", CaptureMode: "exact", SourceTurnID: "captured-turn",
		Turn: &domain.ChatExcerptTurnSnapshot{ID: "captured-turn", Messages: []domain.ChatExcerptTurnMessage{
			{Role: "user", Text: "FROZEN_QUESTION"}, {Role: "assistant", Text: "FROZEN_ANSWER"},
		}}}
	side := h.side(t, "captured-side", true)
	h.changed.changed.Store(true)
	ctx := context.Background()
	msg := ports.ChatUserMessage{Text: "Explain", ClientMessageID: "captured-receipt", Excerpts: []ports.ChatExcerptReference{ref}}
	turn, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, msg)
	if err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	delivered := h.provider(0).sentTexts()[0]
	for _, part := range []string{"FROZEN_QUESTION", "FROZEN_ANSWER", "**Selected source**", "Selected source"} {
		if !strings.Contains(delivered, part) {
			t.Fatalf("provider missed %q: %s", part, delivered)
		}
	}
	for range 2 {
		snapshot, err := h.svc.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 1)
		if err != nil || len(snapshot.Turns) != 1 || len(snapshot.Turns[0].References) != 1 {
			t.Fatalf("snapshot: %+v %v", snapshot, err)
		}
		stored, err := json.Marshal(snapshot.Turns[0].References[0].Snapshot)
		if err != nil || !strings.Contains(string(stored), "FROZEN_ANSWER") {
			t.Fatalf("durable snapshot lost context: %s %v", stored, err)
		}
	}
	duplicate, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, msg)
	if err != nil || duplicate.ID != turn.ID || h.provider(0).sendCallCount() != 1 {
		t.Fatalf("same receipt redelivered: %+v %v", duplicate, err)
	}
	changed := ref
	changedSnapshot := *ref.Snapshot
	changedTurn := *ref.Snapshot.Turn
	changedTurn.Messages = []domain.ChatExcerptTurnMessage{{Role: "assistant", Text: "different background"}}
	changedSnapshot.Turn, changed.Snapshot = &changedTurn, &changedSnapshot
	conflict := msg
	conflict.Excerpts = []ports.ChatExcerptReference{changed}
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, conflict); !errors.Is(err, chatsvc.ErrSideIdempotencyConflict) {
		t.Fatalf("changed background accepted under original receipt: %v", err)
	}
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed})
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].State == "failed" })
	if err := h.svc.RetrySideQuestion(ctx, testSession, side.ID, turn.ID); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 2 })
	// The first provider request can include one-time fork setup before the
	// frozen question. Explicit retry must preserve the question and its context.
	wantContext := delivered[strings.Index(delivered, "Referenced annotations."):]
	if retried := h.provider(0).sentTexts()[1]; !strings.HasSuffix(retried, wantContext) {
		t.Fatalf("explicit retry changed frozen context: %s", retried)
	}
}

func TestSideStaleQueuedExcerptsAllowLaterQuestions(t *testing.T) {
	for _, mode := range []string{"revision", "rollback", "missing pair"} {
		t.Run(mode, func(t *testing.T) {
			h := newSideWorkflow(t, mode)
			ref := h.source(t)
			side := h.side(t, "side", true)
			ctx := context.Background()
			active, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "active", ClientMessageID: "active"})
			if err != nil {
				t.Fatal(err)
			}
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			stale, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "stale", ClientMessageID: "stale", Excerpts: []ports.ChatExcerptReference{ref}})
			if err != nil {
				t.Fatal(err)
			}
			valid, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "next", ClientMessageID: "next"})
			if err != nil {
				t.Fatal(err)
			}
			h.changed.changed.Store(true)
			h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
				states := map[string]string{}
				for _, turn := range s.Turns {
					states[turn.ID] = turn.State
				}
				return states[active.ID] == "completed" && states[stale.ID] == "failed" && states[valid.ID] == "running" && h.provider(0).sendCallCount() == 2
			})
			for _, turn := range snap.Turns {
				if turn.ID == stale.ID && turn.ErrorMessage != "chat excerpt is stale" {
					t.Fatalf("stale failure: %q", turn.ErrorMessage)
				}
			}
			if got := h.provider(0).sentTexts(); len(got) != 2 || got[1] != "next" {
				t.Fatalf("dispatches: %v", got)
			}
		})
	}
}

func TestSideFreshAndReconstructedContext(t *testing.T) {
	for _, harnessType := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			for _, completed := range []bool{false, true} {
				t.Run(fmt.Sprint(completed), func(t *testing.T) {
					h := newSideWorkflow(t, "", harnessType)
					if completed {
						h.source(t)
					}
					_, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "running must be excluded", ClientMessageID: "running"})
					if err != nil {
						t.Fatal(err)
					}
					side := h.side(t, "context", true)
					msg := ports.ChatUserMessage{Text: "  Explain it.  ", ClientMessageID: "question", Content: []ports.ChatContent{{Type: "resource_link", URI: "/workspace/note.txt", Name: "note.txt"}}}
					turn, err := h.svc.SendSideQuestion(context.Background(), testSession, side.ID, msg)
					if err != nil {
						t.Fatal(err)
					}
					if turn.Text != msg.Text {
						t.Fatalf("wording changed: %q", turn.Text)
					}
					h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
					side = h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" }).Side
					want := "fresh"
					if completed {
						want = "reconstructed"
					}
					if side.ContextMode != want {
						t.Fatalf("mode=%s want=%s", side.ContextMode, want)
					}
					h.driver.mu.Lock()
					cfg := h.driver.configs[0]
					h.driver.mu.Unlock()
					if cfg.SessionID == testSession || !strings.HasPrefix(cfg.SystemPrompt, "Frozen instructions") || !strings.Contains(cfg.SystemPrompt, "Side conversation boundary.") || cfg.Model != "initial" || cfg.Effort != "low" || cfg.Permissions != "default" {
						t.Fatalf("config not inherited: %+v", cfg)
					}
					delivered := h.provider(0).sentTexts()[0]
					if strings.Contains(delivered, "running must be excluded") {
						t.Fatal("running context leaked")
					}
					if completed && (!strings.Contains(delivered, "Recorded visible main-chat history") || !strings.Contains(delivered, "Selected source text.")) {
						t.Fatalf("reconstructed context missing: %s", delivered)
					}
					if !strings.Contains(delivered, "/workspace/note.txt") {
						t.Fatal("attachment missing from provider context")
					}
				})
			}

		})
	}
}

func TestSideOrchestratorReconstructedContextKeepsNewestHistoryPastLimit(t *testing.T) {
	const omissionNote = "[Earlier main-chat history omitted: it exceeds the side-chat reconstruction limit.]\n"
	for _, harnessType := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			h := newSideWorkflow(t, "", harnessType)
			record, found, err := h.st.GetSession(context.Background(), testSession)
			if err != nil || !found || record.Kind != domain.KindOrchestrator {
				t.Fatalf("expected orchestrator fixture: %+v, found=%v, err=%v", record, found, err)
			}
			for i, reply := range []string{"oldest answer " + strings.Repeat("o", 100*1024), "newest " + strings.Repeat("n", 300*1024)} {
				question := fmt.Sprint("ask ", i)
				if i == 0 {
					question = "oldest question " + strings.Repeat("q", 300*1024)
				}
				turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: question, ClientMessageID: fmt.Sprint("ask-", i), Origin: domain.MessageOriginHuman})
				if err != nil {
					t.Fatal(err)
				}
				h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: fmt.Sprint("reply-", i), Text: reply}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
				h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
					return len(s.Messages) == 2*(i+1) && s.Turns[i].State == domain.TurnStateCompleted
				})
			}
			side := h.side(t, "long", true)
			if _, err := h.svc.SendSideQuestion(context.Background(), testSession, side.ID, ports.ChatUserMessage{Text: "Explain it.", ClientMessageID: "question"}); err != nil {
				t.Fatal(err)
			}
			side = h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" }).Side
			if side.ContextMode != "reconstructed" {
				t.Fatalf("mode=%s", side.ContextMode)
			}
			if got, limit := len(side.SeedHistory), len(omissionNote)+512*1024; got > limit {
				t.Fatalf("seed history is %d bytes, exceeds %d-byte budget including omission note", got, limit)
			}
			h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			delivered := h.provider(0).sentTexts()[0]
			if strings.Contains(delivered, "oldest ") || !strings.Contains(delivered, "newest ") || !strings.Contains(delivered, "ask 1") || !strings.Contains(delivered, "Earlier main-chat history omitted") {
				t.Fatalf("history not trimmed to newest messages (len %d)", len(delivered))
			}
		})
	}
}

func TestSideReconstructedContextOmitsOversizedNewestTurn(t *testing.T) {
	const omissionNote = "[Earlier main-chat history omitted: it exceeds the side-chat reconstruction limit.]\n"
	for _, harnessType := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			h := newSideWorkflow(t, "", harnessType)
			h.source(t)
			turn, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "oversized newest turn", ClientMessageID: "oversized", Origin: domain.MessageOriginHuman})
			if err != nil {
				t.Fatal(err)
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "oversized-reply", Text: strings.Repeat("x", 512*1024+1)}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Messages) == 4 && s.Turns[1].State == domain.TurnStateCompleted
			})
			side := h.startedSide(t, "oversized")
			if side.ContextMode != "reconstructed" {
				t.Fatalf("mode=%s", side.ContextMode)
			}
			if side.SeedHistory != omissionNote {
				t.Fatalf("seed history has %d bytes, want only the omission note", len(side.SeedHistory))
			}
		})
	}
}

func TestSideProviderFailurePausesQueueUntilExplicitRetry(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	side := h.side(t, "side", true)
	ctx := context.Background()
	active, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "active", ClientMessageID: "active"})
	if err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	next, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "next", ClientMessageID: "next"})
	if err != nil {
		t.Fatal(err)
	}
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed})
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ID == active.ID {
				return turn.State == "failed"
			}
		}
		return false
	})
	snap, err := h.svc.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range snap.Turns {
		if turn.ID == next.ID && turn.State != "queued" {
			t.Fatalf("unrelated queued turn became %s", turn.State)
		}
	}
	if h.provider(0).sendCallCount() != 1 {
		t.Fatal("queue drained after provider failure")
	}
	if err := h.svc.RetrySideQuestion(ctx, testSession, side.ID, active.ID); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 2 })
	h.provider(0).mu.Lock()
	sent := append([]ports.ChatUserMessage(nil), h.provider(0).sent...)
	h.provider(0).mu.Unlock()
	if sent[1].ClientMessageID == sent[0].ClientMessageID {
		t.Fatal("explicit retry reused the failed provider request")
	}
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 3 })
}

func TestSideUncertainFirstDeliveryRequiresRecreation(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	side := h.side(t, "uncertain", true)
	h.driver.configureFork = func(provider *fakeConversation) { provider.sendErr = errors.New("acceptance receipt lost") }
	ctx := context.Background()
	turn, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "first request", ClientMessageID: "first"})
	if err != nil {
		t.Fatal(err)
	}
	snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		return s.Side.RecreateRequired && len(s.Turns) == 1 && s.Turns[0].State == "failed"
	})
	if snap.Side.ErrorMessage != chatsvc.ErrSidePolicyRecreate.Error() {
		t.Fatal(snap.Side.ErrorMessage)
	}
	if err := h.svc.RetrySideQuestion(ctx, testSession, side.ID, turn.ID); !errors.Is(err, chatsvc.ErrSidePolicyRecreate) {
		t.Fatalf("unsafe replay allowed: %v", err)
	}
	if h.provider(0).sendCallCount() != 1 {
		t.Fatal("uncertain request dispatched again")
	}
}

func TestSideSnapshotDuringFirstDeliveryDoesNotRequireRecreation(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	side := h.side(t, "pending-live", true)
	entered, release := make(chan struct{}), make(chan struct{})
	h.driver.configureFork = func(provider *fakeConversation) { provider.onSend = func(string) { close(entered); <-release } }
	defer close(release)
	ctx := context.Background()
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "first request", ClientMessageID: "first"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("first delivery did not start")
	}
	snap, err := h.svc.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 0)
	if err != nil || snap.Side.State != "ready" || snap.Side.RecreateRequired {
		t.Fatalf("live pending delivery treated as lost: %+v %v", snap.Side, err)
	}
}

func TestSideLaterMainExcerptDoesNotMoveFrozenFork(t *testing.T) {
	for _, harnessType := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			h := newSideWorkflow(t, "", harnessType)
			h.source(t)
			side := h.startedSide(t, "frozen")
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return len(s.Turns) == 1 && s.Turns[0].State == "completed" })
			ctx := context.Background()
			completeMain := func(key string) ports.ChatExcerptReference {
				t.Helper()
				turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "question-" + key, ClientMessageID: key})
				if err != nil {
					t.Fatal(err)
				}
				h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: key, Text: "answer-" + key}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
				snap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
					for _, v := range s.Turns {
						if v.ID == turn.ID {
							return v.State == domain.TurnStateCompleted
						}
					}
					return false
				})
				for _, msg := range snap.Messages {
					if msg.TurnID == turn.ID && msg.Role == domain.MessageRoleAssistant {
						return ports.ChatExcerptReference{ConversationID: h.ctrl.ConversationID(), MessageID: msg.ID, Revision: msg.Revision, Text: "answer-" + key}
					}
				}
				t.Fatal("missing source")
				return ports.ChatExcerptReference{}
			}
			ref := completeMain("B")
			completeMain("C")
			_, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "Explain this", ClientMessageID: "with-B", Excerpts: []ports.ChatExcerptReference{ref}})
			if err != nil {
				t.Fatal(err)
			}
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 2 })
			text := h.provider(0).sentTexts()[1]
			if !strings.Contains(h.provider(0).sentTexts()[0], "Selected source text") {
				t.Fatal("opening request lost its frozen history")
			}
			if snap.Side.AnchorTurnID != side.AnchorTurnID || !strings.Contains(text, "answer-B") || strings.Contains(text, "answer-C") || strings.Contains(text, "question-C") {
				t.Fatalf("fork moved or context leaked: anchor=%s text=%s", snap.Side.AnchorTurnID, text)
			}

		})
	}
}

func TestSideSelfExcerptDeliveryAndCrossConversationRejection(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	ctx := context.Background()
	one := h.side(t, "self", true)
	two := h.side(t, "isolated", true)
	turn, err := h.svc.SendSideQuestion(ctx, testSession, one.ID, ports.ChatUserMessage{Text: "Explain side-only topic", ClientMessageID: "self-seed"})
	if err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, one.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "self-source", Text: "Side-only answer."}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	snap := h.awaitSide(t, one.ID, func(s domain.SideSnapshot) bool {
		for _, v := range s.Turns {
			if v.ID == turn.ID {
				return v.State == "completed" && len(s.Messages) == 2
			}
		}
		return false
	})
	var source domain.SideMessage
	for _, msg := range snap.Messages {
		if msg.Role == "assistant" {
			source = msg
		}
	}
	ref := ports.ChatExcerptReference{ConversationID: one.ID, MessageID: source.ID, Revision: source.Revision, Text: "Side-only answer"}
	if _, err = h.svc.SendSideQuestion(ctx, testSession, two.ID, ports.ChatUserMessage{ClientMessageID: "cross", Excerpts: []ports.ChatExcerptReference{ref}}); err == nil {
		t.Fatal("another side accepted source")
	}
	if _, err = h.svc.Send(ctx, testSession, ports.ChatUserMessage{ClientMessageID: "side-to-main", Excerpts: []ports.ChatExcerptReference{ref}}); err == nil {
		t.Fatal("main accepted side source")
	}
	accepted, err := h.svc.SendSideQuestion(ctx, testSession, one.ID, ports.ChatUserMessage{ClientMessageID: "self-ref", Excerpts: []ports.ChatExcerptReference{ref}})
	if err != nil {
		t.Fatal(err)
	}
	if accepted.Text != "Use the attached 1 chat excerpt(s) as context" {
		t.Fatal(accepted.Text)
	}
	h.awaitSide(t, one.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 2 })
	text := h.provider(0).sentTexts()[1]
	if !strings.Contains(text, "Explain side-only topic") || !strings.Contains(text, "Side-only answer.") {
		t.Fatalf("missing self paired turn: %s", text)
	}
	duplicate, err := h.svc.SendSideQuestion(ctx, testSession, one.ID, ports.ChatUserMessage{ClientMessageID: "self-ref", Excerpts: []ports.ChatExcerptReference{ref}})
	if err != nil || duplicate.ID != accepted.ID {
		t.Fatalf("duplicate=%+v err=%v", duplicate, err)
	}
	if sideProviderCount(h) != 1 {
		t.Fatal("other side was dispatched")
	}
}

func TestSideCreationFromOlderExcerptUsesLatestCompletedAnchor(t *testing.T) {
	h := newSideWorkflow(t, "")
	ref := h.source(t)
	ctx := context.Background()
	latest, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "main B", ClientMessageID: "B"})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: latest.ProviderTurnID, ProviderItemID: "B", Text: "main B answer"}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: latest.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ID == latest.ID {
				return turn.State == domain.TurnStateCompleted
			}
		}
		return false
	})
	side, err := h.svc.CreateIndependentSideChat(ctx, testSession, chatsvc.SideCreateRequest{IdempotencyKey: "older-selection", ForceNew: true, Reference: &ref})
	if err != nil {
		t.Fatal(err)
	}
	if sideProviderCount(h) != 0 {
		t.Fatal("creation started a provider")
	}
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "Explain selected text", ClientMessageID: "selected", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
		t.Fatal(err)
	}
	side = h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" }).Side
	if side.AnchorTurnID != latest.ID || side.SourceMessageID != ref.MessageID {
		t.Fatalf("anchor=%s want=%s source=%s", side.AnchorTurnID, latest.ID, side.SourceMessageID)
	}

	h.driver.mu.Lock()
	cfg := h.driver.configs[0]
	h.driver.mu.Unlock()
	if cfg.ReadOnly || cfg.Permissions != "default" || cfg.WorkspacePath == "" || len(cfg.MCPServers) != 1 || cfg.MCPServers[0].Name != "exploration" || cfg.Env["AO_SIDE_CONVERSATION_ID"] != side.ID {
		t.Fatalf("side launch policy: %+v", cfg)
	}
	// The side's tool server acts as the side, never as the main session.
	if env := cfg.MCPServers[0].Env; env["AO_SESSION_ID"] != cfg.Env["AO_SESSION_ID"] || env["AO_SIDE_CONVERSATION_ID"] != side.ID {
		t.Fatalf("side tool server env = %v, side env session = %q", env, cfg.Env["AO_SESSION_ID"])
	}
	// Rewriting the side's copy must not touch the main session's servers.
	h.driver.mu.Lock()
	mainServers := h.driver.mainConfig.MCPServers
	h.driver.mu.Unlock()
	if mainServers[0].Env["AO_SESSION_ID"] != string(testSession) {
		t.Fatalf("main tool server env changed: %v", mainServers[0].Env)
	}
}

func TestSideChatMintsOwnHTTPMCPTokenAndIsolatesRelay(t *testing.T) {
	ctx := context.Background()
	aoRelay := &ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)}}
	connectorRelay := &ports.ChatMCPServerConfig{Name: "linear", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_MCP_RELAY_URL": "http://127.0.0.1:1/mcp/s/s/connectors/linear"}}
	h := newSideWorkflowWithMCPServers(t, "", []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:1/mcp/s/" + string(testSession) + "/ao", Headers: map[string]string{"Authorization": "Bearer hmac-main"}, Relay: aoRelay},
		{Name: "linear", Type: "http", URL: "http://127.0.0.1:1/mcp/s/" + string(testSession) + "/connectors/linear", Headers: map[string]string{"Authorization": "Bearer conn"}, Relay: connectorRelay},
	}, domain.HarnessClaudeCode)
	h.svc.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:1/mcp/side/" + hostID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-" + hostID},
		}, true
	})

	ref := h.source(t)
	side := h.side(t, "http-side", true)
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "Explain", ClientMessageID: "http-q", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" })

	h.driver.mu.Lock()
	cfg := h.driver.configs[0]
	mainServers := h.driver.mainConfig.MCPServers
	h.driver.mu.Unlock()
	if len(cfg.MCPServers) != 2 {
		t.Fatalf("side MCPServers = %+v", cfg.MCPServers)
	}
	sideSessionID := cfg.Env["AO_SESSION_ID"]
	sideAO := cfg.MCPServers[0]
	if sideAO.Type != "http" || sideAO.URL != "http://127.0.0.1:1/mcp/side/"+sideSessionID+"/ao" ||
		sideAO.Headers["Authorization"] != "Bearer hmac-"+sideSessionID {
		t.Fatalf("side ao HTTP server = %+v", sideAO)
	}
	if sideAO.Headers["X-AO-Side-Session"] != "" || sideAO.Headers["X-AO-Side-Conversation"] != "" {
		t.Fatalf("side ao HTTP server must not rely on side headers: %v", sideAO.Headers)
	}
	if sideAO.Relay == nil || sideAO.Relay.Env["AO_SESSION_ID"] != sideSessionID || sideAO.Relay.Env["AO_SIDE_CONVERSATION_ID"] != side.ID {
		t.Fatalf("side ao Relay = %+v", sideAO.Relay)
	}
	if cfg.MCPServers[1].Headers["Authorization"] != "Bearer conn" {
		t.Fatalf("third-party connector changed: %+v", cfg.MCPServers[1])
	}
	if mainServers[0].Headers["Authorization"] != "Bearer hmac-main" || mainServers[0].Relay.Env["AO_SESSION_ID"] != string(testSession) {
		t.Fatalf("main ao HTTP server was mutated: headers=%v relay=%+v", mainServers[0].Headers, mainServers[0].Relay)
	}
	lookedUp, ok := h.svc.SideByHostID(sideSessionID)
	if !ok || lookedUp.ID != side.ID || lookedUp.SessionID != testSession {
		t.Fatalf("SideByHostID(%q) = %+v, %v", sideSessionID, lookedUp, ok)
	}
}

func TestSideChatFallsBackToStdioRelayWhenHTTPMCPUnavailable(t *testing.T) {
	ctx := context.Background()
	aoRelay := &ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)}}
	h := newSideWorkflowWithMCPServers(t, "", []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:1/mcp/s/" + string(testSession) + "/ao", Headers: map[string]string{"Authorization": "Bearer hmac-main"}, Relay: aoRelay},
	}, domain.HarnessClaudeCode)

	ref := h.source(t)
	side := h.side(t, "fallback-side", true)
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "Explain", ClientMessageID: "fallback-q", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Side.State == "ready" })

	h.driver.mu.Lock()
	cfg := h.driver.configs[0]
	h.driver.mu.Unlock()
	if len(cfg.MCPServers) != 1 || cfg.MCPServers[0].Type != "stdio" ||
		cfg.MCPServers[0].Env["AO_SESSION_ID"] != cfg.Env["AO_SESSION_ID"] ||
		cfg.MCPServers[0].Env["AO_SIDE_CONVERSATION_ID"] != side.ID {
		t.Fatalf("side fallback MCPServers = %+v", cfg.MCPServers)
	}
}

func TestSideChatRecoveryRefreshesAOMCPURLOnPortChange(t *testing.T) {
	ctx := context.Background()
	aoRelay := &ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)}}
	h := newSideWorkflowWithMCPServers(t, "", []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:41001/mcp/s/" + string(testSession) + "/ao", Headers: map[string]string{"Authorization": "Bearer hmac-main"}, Relay: aoRelay},
	}, domain.HarnessClaudeCode)
	h.svc.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:41001/mcp/side/" + hostID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-old-" + hostID},
		}, true
	})

	ref := h.source(t)
	side := h.side(t, "port-change-side", true)
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "Explain", ClientMessageID: "port-q", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
		t.Fatal(err)
	}
	snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		return s.Side.State == "ready" && len(s.Turns) == 1 && s.Turns[0].ProviderTurnID != ""
	})
	h.provider(0).emit(
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, ProviderItemID: "side-reply", Text: "Answer"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, TurnState: domain.TurnStateCompleted},
	)
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == "completed"
	})

	records, err := h.svc.ExportSideChatLaunch(ctx, "workflow")
	if err != nil || len(records) != 1 {
		t.Fatalf("ExportSideChatLaunch = %+v, %v", records, err)
	}
	if !strings.Contains(string(records[0].LaunchConfig), "127.0.0.1:41001") {
		t.Fatalf("exported launch config missing old port: %s", records[0].LaunchConfig)
	}

	wire, err := json.Marshal(records)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(wire, &records); err != nil {
		t.Fatal(err)
	}

	var (
		resumedMu  sync.Mutex
		resumedCfg ports.ChatResumeConfig
	)
	resumedConv := newFakeConversation()
	resumedConv.providerConversationID = records[0].ProviderForkID
	replacementMain := newFakeConversation()
	replacementDriver := &connectedSideForkDriver{}
	replacementDriver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) {
		return replacementMain, nil
	}
	replacementDriver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
		if cfg.SessionID == testSession {
			return replacementMain, nil
		}
		resumedMu.Lock()
		resumedCfg = cfg
		resumedMu.Unlock()
		return resumedConv, nil
	}
	var replIDs atomic.Int64
	replacement := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers: fakeRegistry{driver: replacementDriver}, AppRunID: "workflow", DataDir: t.TempDir(),
		NewID: func() string { return fmt.Sprintf("repl-%d", replIDs.Add(1)) },
	})
	t.Cleanup(func() { replacement.StopAll(context.Background()) })
	replacement.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:42002/mcp/side/" + hostID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-new-" + hostID},
		}, true
	})
	if _, err := replacement.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), Model: "initial", Effort: "low", Permissions: "default",
		ProviderConversationID: h.conv.ProviderConversationID(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := replacement.InitializeSideChats(ctx); err != nil {
		t.Fatal(err)
	}
	if err := replacement.RecoverSideChatLaunch(ctx, "workflow", records); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
		if err == nil && snap.Side.State == "ready" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("recovered side did not reach ready: %+v %v", snap, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	resumedMu.Lock()
	gotServers := resumedCfg.MCPServers
	resumedMu.Unlock()
	wantURL := "http://127.0.0.1:42002/mcp/side/" + records[0].ProviderHostID + "/ao"
	if len(gotServers) != 1 || gotServers[0].Type != "http" || gotServers[0].URL != wantURL ||
		gotServers[0].Headers["Authorization"] != "Bearer hmac-new-"+records[0].ProviderHostID {
		t.Fatalf("recovered side MCPServers = %+v, want URL %q", gotServers, wantURL)
	}
	if gotServers[0].Relay == nil || gotServers[0].Relay.Env["AO_SIDE_CONVERSATION_ID"] != side.ID {
		t.Fatalf("recovered side Relay = %+v", gotServers[0].Relay)
	}
}

func TestSideChatDeferredStaleEndpointRefresh(t *testing.T) {
	for _, tc := range []struct {
		name           string
		triggerBySweep bool
	}{
		{name: "next_turn_dispatch", triggerBySweep: false},
		{name: "periodic_sweep", triggerBySweep: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			aoRelay := &ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)}}
			h := newSideWorkflowWithMCPServers(t, "", []ports.ChatMCPServerConfig{
				{Name: "ao", Type: "http", URL: "http://127.0.0.1:41001/mcp/s/" + string(testSession) + "/ao", Headers: map[string]string{"Authorization": "Bearer hmac-main"}, Relay: aoRelay},
			}, domain.HarnessCodex)
			h.svc.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
				return ports.ChatMCPServerConfig{
					Name:    "ao",
					Type:    "http",
					URL:     "http://127.0.0.1:41001/mcp/side/" + hostID + "/ao",
					Headers: map[string]string{"Authorization": "Bearer hmac-old-" + hostID},
				}, true
			})

			ref := h.source(t)
			side := h.side(t, "deferred-refresh-side", true)
			if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "First question", ClientMessageID: "def-q-1", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
				t.Fatal(err)
			}
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
				return s.Side.State == "ready" && len(s.Turns) == 1 && s.Turns[0].ProviderTurnID != ""
			})
			h.provider(0).emit(
				ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, ProviderItemID: "side-reply-1", Text: "Answer 1"},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, TurnState: domain.TurnStateCompleted},
			)
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
				return len(s.Turns) == 1 && s.Turns[0].State == "completed"
			})

			records, err := h.svc.ExportSideChatLaunch(ctx, "workflow")
			if err != nil || len(records) != 1 {
				t.Fatalf("ExportSideChatLaunch = %+v, %v", records, err)
			}
			wire, err := json.Marshal(records)
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(wire, &records); err != nil {
				t.Fatal(err)
			}

			staleConv := &staleEndpointConversation{
				hibernationConversation: &hibernationConversation{fakeConversation: newFakeConversation()},
				reconnected:             true,
			}
			staleConv.providerConversationID = records[0].ProviderForkID
			staleConv.turnSeq = 1
			staleConv.needsRefresh.Store(true)
			staleConv.bgRunning.Store(true)

			freshConv := newFakeConversation()
			freshConv.providerConversationID = records[0].ProviderForkID
			freshConv.turnSeq = 2

			var (
				resumedMu   sync.Mutex
				resumedCfgs []ports.ChatResumeConfig
			)
			replacementMain := newFakeConversation()
			replacementDriver := &connectedSideForkDriver{}
			replacementDriver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) {
				return replacementMain, nil
			}
			replacementDriver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				if cfg.SessionID == testSession {
					return replacementMain, nil
				}
				resumedMu.Lock()
				resumedCfgs = append(resumedCfgs, cfg)
				attempt := len(resumedCfgs)
				resumedMu.Unlock()
				if attempt == 1 {
					return staleConv, nil
				}
				return freshConv, nil
			}
			var replIDs atomic.Int64
			replacement := chatsvc.New(chatsvc.Options{
				Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
				Drivers: fakeRegistry{driver: replacementDriver}, AppRunID: "workflow", DataDir: t.TempDir(),
				NewID: func() string { return fmt.Sprintf("repl-def-%d", replIDs.Add(1)) },
			})
			t.Cleanup(func() { replacement.StopAll(context.Background()) })
			replacement.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
				return ports.ChatMCPServerConfig{
					Name:    "ao",
					Type:    "http",
					URL:     "http://127.0.0.1:42002/mcp/side/" + hostID + "/ao",
					Headers: map[string]string{"Authorization": "Bearer hmac-new-" + hostID},
				}, true
			})
			if _, err := replacement.Start(ctx, chatsvc.StartConfig{
				SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: t.TempDir(), Model: "initial", Effort: "low", Permissions: "default",
				ProviderConversationID: h.conv.ProviderConversationID(),
			}); err != nil {
				t.Fatal(err)
			}
			if err := replacement.InitializeSideChats(ctx); err != nil {
				t.Fatal(err)
			}
			if err := replacement.RecoverSideChatLaunch(ctx, "workflow", records); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(5 * time.Second)
			for {
				snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
				if err == nil && snap.Side.State == "ready" && staleConv.backgroundChecks.Load() >= 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("recovered side did not reach ready with background check: %+v %v (checks=%d)", snap, err, staleConv.backgroundChecks.Load())
				}
				time.Sleep(10 * time.Millisecond)
			}
			if staleConv.calls.Load() != 0 {
				t.Fatalf("stale side hibernated %d times while background terminal remained", staleConv.calls.Load())
			}

			// Sweep while background work runs must recheck CanHibernate and keep the side live.
			checksBefore := staleConv.backgroundChecks.Load()
			replacement.RefreshStaleEndpoints(ctx)
			deadline = time.Now().Add(3 * time.Second)
			for staleConv.backgroundChecks.Load() <= checksBefore && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if staleConv.backgroundChecks.Load() <= checksBefore {
				t.Fatalf("RefreshStaleEndpoints did not check side runtime CanHibernate (checks=%d)", staleConv.backgroundChecks.Load())
			}
			if staleConv.calls.Load() != 0 {
				t.Fatalf("stale side hibernated %d times during sweep while background terminal remained", staleConv.calls.Load())
			}

			// Sending a side turn while background work remains dispatches on the live stale provider.
			if _, err := replacement.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{
				Text: "Question during background work", ClientMessageID: "def-q-2",
			}); err != nil {
				t.Fatalf("SendSideQuestion turn 2: %v", err)
			}
			deadline = time.Now().Add(5 * time.Second)
			for staleConv.sendCallCount() == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if got := staleConv.sentTexts(); len(got) != 1 || got[0] != "Question during background work" {
				t.Fatalf("staleConv sentTexts = %v, want Turn 2 dispatched while background work keeps side live", got)
			}
			if staleConv.calls.Load() != 0 {
				t.Fatalf("stale side hibernated %d times while background terminal remained", staleConv.calls.Load())
			}
			checksBefore = staleConv.backgroundChecks.Load()
			staleConv.emit(
				ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-2", ProviderItemID: "side-reply-2", Text: "Answer 2"},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
			)
			deadline = time.Now().Add(5 * time.Second)
			for {
				snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
				if err == nil && len(snap.Turns) == 2 && snap.Turns[1].State == "completed" && staleConv.backgroundChecks.Load() > checksBefore {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("turn 2 did not settle and recheck CanHibernate: %+v %v (checks=%d)", snap, err, staleConv.backgroundChecks.Load())
				}
				time.Sleep(10 * time.Millisecond)
			}
			if staleConv.calls.Load() != 0 {
				t.Fatalf("stale side hibernated %d times after Turn 2 while background terminal remained", staleConv.calls.Load())
			}

			// Background terminal exits: CanHibernate now returns true.
			staleConv.bgRunning.Store(false)
			if tc.triggerBySweep {
				deadline = time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					replacement.RefreshStaleEndpoints(ctx)
					resumedMu.Lock()
					count := len(resumedCfgs)
					resumedMu.Unlock()
					if staleConv.calls.Load() == 1 && count == 2 {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if staleConv.calls.Load() != 1 {
					t.Fatalf("stale side Hibernate calls after sweep = %d, want 1", staleConv.calls.Load())
				}
				resumedMu.Lock()
				resumedAfterSweep := len(resumedCfgs)
				resumedMu.Unlock()
				if resumedAfterSweep != 2 {
					t.Fatalf("side Resume calls after sweep = %d, want 2", resumedAfterSweep)
				}
			}

			if _, err := replacement.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{
				Text: "Question on fresh daemon port", ClientMessageID: "def-q-3",
			}); err != nil {
				t.Fatalf("SendSideQuestion turn 3: %v", err)
			}
			deadline = time.Now().Add(5 * time.Second)
			for freshConv.sendCallCount() == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "Question on fresh daemon port" {
				t.Fatalf("freshConv sentTexts = %v, want [Question on fresh daemon port] (stale sent=%v, hibernates=%d)",
					got, staleConv.sentTexts(), staleConv.calls.Load())
			}
			if got := staleConv.sendCallCount(); got != 1 {
				t.Fatalf("stale side received %d SendTurn calls, want 1 (only Turn 2)", got)
			}
			if staleConv.calls.Load() != 1 {
				t.Fatalf("stale side Hibernate calls = %d, want 1", staleConv.calls.Load())
			}
			resumedMu.Lock()
			if len(resumedCfgs) != 2 {
				resumedMu.Unlock()
				t.Fatalf("side Resume attempts = %d, want 2", len(resumedCfgs))
			}
			gotServers := resumedCfgs[1].MCPServers
			resumedMu.Unlock()
			wantURL := "http://127.0.0.1:42002/mcp/side/" + records[0].ProviderHostID + "/ao"
			if len(gotServers) != 1 || gotServers[0].Type != "http" || gotServers[0].URL != wantURL ||
				gotServers[0].Headers["Authorization"] != "Bearer hmac-new-"+records[0].ProviderHostID {
				t.Fatalf("refreshed side MCPServers = %+v, want URL %q", gotServers, wantURL)
			}
			freshConv.emit(
				ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-3", ProviderItemID: "side-reply-3", Text: "Answer 3"},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-3", TurnState: domain.TurnStateCompleted},
			)
			deadline = time.Now().Add(5 * time.Second)
			for {
				snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
				if err == nil && snap.Side.State == "ready" && len(snap.Turns) == 3 && snap.Turns[2].State == "completed" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("turn 3 did not complete on refreshed side: %+v %v", snap, err)
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

type ctxResumeSideDriver struct {
	*connectedSideForkDriver
	resumeCtx func(context.Context, ports.ChatResumeConfig) (ports.ChatConversation, error)
}

func (d *ctxResumeSideDriver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	if d.resumeCtx != nil {
		return d.resumeCtx(ctx, cfg)
	}
	return d.connectedSideForkDriver.Resume(ctx, cfg)
}

func TestSideChatDeferredStaleEndpointRefreshTimeoutMarksFailedAndRecoversOnRetry(t *testing.T) {
	restoreTimeout := chatsvc.SetEndpointRefreshTimeout(150 * time.Millisecond)
	t.Cleanup(restoreTimeout)

	ctx := context.Background()
	aoRelay := &ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: "/opt/ao-mcp", Env: map[string]string{"AO_SESSION_ID": string(testSession)}}
	h := newSideWorkflowWithMCPServers(t, "", []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:41001/mcp/s/" + string(testSession) + "/ao", Headers: map[string]string{"Authorization": "Bearer hmac-main"}, Relay: aoRelay},
	}, domain.HarnessCodex)
	h.svc.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:41001/mcp/side/" + hostID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-old-" + hostID},
		}, true
	})

	ref := h.source(t)
	side := h.side(t, "refresh-timeout-side", true)
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "First question", ClientMessageID: "timeout-q-1", Excerpts: []ports.ChatExcerptReference{ref}}); err != nil {
		t.Fatal(err)
	}
	snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		return s.Side.State == "ready" && len(s.Turns) == 1 && s.Turns[0].ProviderTurnID != ""
	})
	h.provider(0).emit(
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, ProviderItemID: "side-reply-1", Text: "Answer 1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: snap.Turns[0].ProviderTurnID, TurnState: domain.TurnStateCompleted},
	)
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == "completed"
	})

	records, err := h.svc.ExportSideChatLaunch(ctx, "workflow")
	if err != nil || len(records) != 1 {
		t.Fatalf("ExportSideChatLaunch = %+v, %v", records, err)
	}
	wire, err := json.Marshal(records)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(wire, &records); err != nil {
		t.Fatal(err)
	}

	staleConv := &staleEndpointConversation{
		hibernationConversation: &hibernationConversation{fakeConversation: newFakeConversation()},
		reconnected:             true,
	}
	staleConv.providerConversationID = records[0].ProviderForkID
	staleConv.turnSeq = 1
	staleConv.needsRefresh.Store(true)
	staleConv.bgRunning.Store(true)

	freshConv := newFakeConversation()
	freshConv.providerConversationID = records[0].ProviderForkID
	freshConv.turnSeq = 1

	resumeStarted := make(chan struct{})
	questionEnqueued := make(chan struct{})
	var resumeAttempts atomic.Int32
	replacementMain := newFakeConversation()
	baseDriver := &connectedSideForkDriver{}
	baseDriver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) {
		return replacementMain, nil
	}
	replacementDriver := &ctxResumeSideDriver{
		connectedSideForkDriver: baseDriver,
		resumeCtx: func(resumeCtx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
			if cfg.SessionID == testSession {
				return replacementMain, nil
			}
			switch resumeAttempts.Add(1) {
			case 1:
				return staleConv, nil
			case 2:
				close(resumeStarted)
				<-resumeCtx.Done()
				<-questionEnqueued
				return nil, resumeCtx.Err()
			default:
				return freshConv, nil
			}
		},
	}

	var replIDs atomic.Int64
	replacement := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers: fakeRegistry{driver: replacementDriver}, AppRunID: "workflow", DataDir: t.TempDir(),
		NewID: func() string { return fmt.Sprintf("repl-to-%d", replIDs.Add(1)) },
	})
	t.Cleanup(func() { replacement.StopAll(context.Background()) })
	replacement.SetAOMCP(func(hostID, _ string) (ports.ChatMCPServerConfig, bool) {
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:42002/mcp/side/" + hostID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-new-" + hostID},
		}, true
	})
	if _, err := replacement.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), Model: "initial", Effort: "low", Permissions: "default",
		ProviderConversationID: h.conv.ProviderConversationID(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := replacement.InitializeSideChats(ctx); err != nil {
		t.Fatal(err)
	}
	if err := replacement.RecoverSideChatLaunch(ctx, "workflow", records); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
		if err == nil && snap.Side.State == "ready" && staleConv.backgroundChecks.Load() >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("recovered side did not reach ready: %+v %v", snap, err)
		}
		time.Sleep(10 * time.Millisecond)
	}

	_, updates, unsubscribe, err := replacement.WatchSideChat(ctx, testSession, side.ID)
	if err != nil {
		t.Fatalf("WatchSideChat: %v", err)
	}
	defer unsubscribe()

	staleConv.bgRunning.Store(false)
	replacement.RefreshStaleEndpoints(ctx)
	select {
	case <-resumeStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("endpoint refresh did not reach driver.Resume")
	}
	if staleConv.calls.Load() != 1 {
		t.Fatalf("stale side Hibernate calls = %d, want 1", staleConv.calls.Load())
	}

	if _, err := replacement.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{
		Text: "Queued while refresh times out", ClientMessageID: "timeout-q-2",
	}); err != nil {
		close(questionEnqueued)
		t.Fatalf("SendSideQuestion during refresh: %v", err)
	}
	close(questionEnqueued)

	// Avoid SideSnapshot here because it triggers ensureRestore on ready sides.
	var failedSide domain.SideConversation
	failDeadline := time.After(5 * time.Second)
	for {
		sides, err := replacement.ListIndependentSideChats(ctx, testSession)
		if err != nil {
			t.Fatalf("ListIndependentSideChats: %v", err)
		}
		if len(sides) == 1 && sides[0].State == "failed" {
			failedSide = sides[0]
			break
		}
		select {
		case <-updates:
		case <-failDeadline:
			t.Fatalf("side did not transition to failed after refresh timeout; got %+v", sides)
		}
	}
	if failedSide.RecreateRequired {
		t.Fatalf("timed-out refresh marked side RecreateRequired: %+v", failedSide)
	}
	if !failedSide.HasWork {
		t.Fatalf("timed-out refresh dropped queued work flag: %+v", failedSide)
	}
	if !strings.Contains(failedSide.ErrorMessage, context.DeadlineExceeded.Error()) {
		t.Fatalf("failedSide.ErrorMessage = %q, want %q", failedSide.ErrorMessage, context.DeadlineExceeded.Error())
	}

	if err := replacement.RetrySideConnection(ctx, testSession, side.ID); err != nil {
		t.Fatalf("RetrySideConnection: %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for freshConv.sendCallCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "Queued while refresh times out" {
		t.Fatalf("freshConv sentTexts = %v, want queued question dispatched after retry", got)
	}
	freshConv.emit(
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-2", ProviderItemID: "side-reply-2", Text: "Recovered answer"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
	)
	deadline = time.Now().Add(5 * time.Second)
	for {
		snap, err := replacement.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 50)
		if err == nil && snap.Side.State == "ready" && len(snap.Turns) == 2 && snap.Turns[1].State == "completed" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("queued turn did not complete after RetrySideConnection: %+v %v", snap, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSideBoundaryDeliveryOrderAndTranscriptWording(t *testing.T) {
	for _, harnessType := range []domain.AgentHarness{domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			h := newSideWorkflow(t, "", harnessType)
			ref := h.source(t)
			side := h.side(t, "boundary", true)
			ctx := context.Background()
			question := "Please explain this; do not edit anything."
			first, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: question, ClientMessageID: "first", Excerpts: []ports.ChatExcerptReference{ref}})
			if err != nil {
				t.Fatal(err)
			}
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			text := h.provider(0).sentTexts()[0]
			boundary := strings.Index(text, "Side conversation boundary.")
			request := strings.Index(text, "Current side-chat request:")
			if boundary < 0 || request < boundary || strings.Index(text, "Reference 1 source turn") < request || !strings.Contains(text, question) {
				t.Fatal(text)
			}
			if harnessType != domain.HarnessCodex && strings.Index(text, "Selected source text.") > boundary {
				t.Fatal("boundary precedes inherited history")
			}
			for _, msg := range snap.Messages {
				if msg.Role == "user" && msg.Text != question {
					t.Fatal("durable user wording changed")
				}
			}
			h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
				for _, turn := range s.Turns {
					if turn.ID == first.ID {
						return turn.State == "completed"
					}
				}
				return false
			})
			if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "next question", ClientMessageID: "next"}); err != nil {
				t.Fatal(err)
			}
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 2 })
			if got := h.provider(0).sentTexts()[1]; got != "next question" {
				t.Fatalf("boundary repeated: %s", got)
			}
		})
	}
}

func TestSideProvidersInheritMCPAndPermissionsOnFirstSend(t *testing.T) {
	for _, harnessType := range []domain.AgentHarness{domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		t.Run(string(harnessType), func(t *testing.T) {
			h := newSideWorkflow(t, "", harnessType)
			side := h.startedSide(t, "tools")
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
			h.driver.mu.Lock()
			cfg := h.driver.configs[0]
			h.driver.mu.Unlock()
			if cfg.ReadOnly || cfg.Permissions != "default" || len(cfg.MCPServers) != 1 || cfg.MCPServers[0].Command != "test-mcp" {
				t.Fatalf("permissions or MCP configuration changed: %+v", cfg)
			}
			if cfg.ProviderScopeID != side.ID || !cfg.ProviderIDsScoped || cfg.Env["AO_SIDE_CONVERSATION_ID"] != side.ID || cfg.Env["AO_SESSION_ID"] == string(testSession) {
				t.Fatalf("provider ownership not isolated: %+v", cfg)
			}
			if side.ContextMode != "fresh" || h.provider(0).sendCallCount() != 1 {
				t.Fatal("side dispatched more than its opening question")
			}
		})
	}
}

// Stopping a side answer must not freeze the side's queue. A provider failure
// still holds it until retry, matching the main chat.
func TestSideStopReleasesQueueButFailureHoldsIt(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	side := h.side(t, "stop", true)
	ctx := context.Background()
	send := func(text string) {
		t.Helper()
		if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: text, ClientMessageID: text}); err != nil {
			t.Fatal(err)
		}
	}
	turnState := func(s domain.SideSnapshot, text string) (string, string) {
		for _, turn := range s.Turns {
			if turn.ClientMessageID == text {
				return turn.State, turn.ErrorMessage
			}
		}
		return "", ""
	}
	send("first")
	provider := h.provider(0)
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return provider.sendCallCount() == 1 })
	send("second")
	if err := h.svc.InterruptSideQuestion(ctx, testSession, side.ID); err != nil {
		t.Fatal(err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateInterrupted})
	snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		state, _ := turnState(s, "second")
		return state == "running" && provider.sendCallCount() == 2
	})
	if state, message := turnState(snap, "first"); state != "failed" || message != "Stopped." {
		t.Fatalf("stopped turn = %q %q", state, message)
	}

	// The second turn fails on the provider side without a Stop.
	send("third")
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateFailed})
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
		state, _ := turnState(s, "second")
		return state == "failed"
	})
	time.Sleep(100 * time.Millisecond)
	snap = h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return true })
	if state, _ := turnState(snap, "third"); state != "queued" || provider.sendCallCount() != 2 {
		t.Fatalf("provider failure released the queue: third=%q sends=%d", state, provider.sendCallCount())
	}
}

func TestSideArtifactsStayOffTheMainTurn(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	dir := artifactDirFor(t, h.harness)
	start := time.Now().Add(-time.Hour)
	writeTurnArtifact(t, dir, "shared.md", "one\n", start)
	mainTurn, err := h.svc.Send(t.Context(), testSession, ports.ChatUserMessage{Text: "main work", ClientMessageID: "main-work"})
	if err != nil {
		t.Fatal(err)
	}
	side := h.side(t, "side", true)
	if _, err := h.svc.SendSideQuestion(t.Context(), testSession, side.ID, ports.ChatUserMessage{Text: "make a page", ClientMessageID: "page"}); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	host := domain.SessionID("btw-workflow-" + side.ID)
	if parent, ok := h.svc.SideArtifactSession(host); !ok || parent != testSession {
		t.Fatalf("side artifacts belong to %q (%v), want the parent session", parent, ok)
	}

	later := start.Add(time.Minute)
	writeTurnArtifact(t, dir, "main.html", "main", later)
	writeTurnArtifact(t, dir, "early.html", "side", later)
	writeTurnArtifact(t, dir, "late.html", "side", later)
	writeTurnArtifact(t, dir, "shared.md", "two\n", later)
	detail, err := json.Marshal(map[string]any{"files": []map[string]string{{"path": filepath.Join(dir, "shared.md")}}})
	if err != nil {
		t.Fatal(err)
	}
	h.svc.ClaimSideArtifacts(t.Context(), host, []string{"early.html"})
	const sideTurnID = "provider-turn-1"
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: sideTurnID, ProviderItemID: "edit", ActivityKind: domain.ActivityKindFileChange, Detail: detail})
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return len(s.Activities) == 1 })

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: mainTurn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	mainFiles := func(want ...string) func(store.ConversationSnapshot) bool {
		return func(s store.ConversationSnapshot) bool {
			artifacts := s.Turns[len(s.Turns)-1].Artifacts
			if artifacts == nil {
				return false
			}
			got := []string{}
			for _, file := range artifacts.Files {
				got = append(got, file.Path)
			}
			return slices.Equal(got, want)
		}
	}
	h.awaitSnapshot(t, mainFiles("late.html", "main.html"))
	h.svc.ClaimSideArtifacts(t.Context(), host, []string{"late.html"})
	h.awaitSnapshot(t, mainFiles("main.html"))

	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: sideTurnID, TurnState: domain.TurnStateCompleted})
	settled := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].State == "completed" })
	want := []domain.ConversationTurnArtifact{
		{Path: "early.html", Status: domain.TurnArtifactAdded},
		{Path: "late.html", Status: domain.TurnArtifactAdded},
		{Path: "shared.md", Status: domain.TurnArtifactModified},
	}
	if got := settled.Turns[0].Artifacts; !slices.Equal(got, want) {
		t.Fatalf("side turn artifacts = %+v, want %+v", got, want)
	}
}

func TestSideArtifactClaimWhileMainTurnEndsDoesNotDeadlock(t *testing.T) {
	h := newSideWorkflow(t, "")
	var firstID, secondID string
	claiming, claimed := make(chan struct{}), make(chan struct{})
	var host domain.SessionID
	var ready atomic.Bool
	h.changed.onSetArtifacts = func(id string) {
		if ready.Load() && id == firstID {
			close(claiming)
		}
	}
	h.changed.onSettleTurn = func(id string) {
		if !ready.Load() || id != secondID {
			return
		}
		go func() {
			h.svc.ClaimSideArtifacts(context.Background(), host, []string{"side.html"})
			close(claimed)
		}()
		select {
		case <-claiming:
		case <-time.After(5 * time.Second):
			t.Error("the side claim never reached the first main turn")
		}
	}
	h.source(t)
	dir := artifactDirFor(t, h.harness)
	send := func(id string) string {
		turn, err := h.svc.Send(t.Context(), testSession, ports.ChatUserMessage{Text: id, ClientMessageID: id})
		if err != nil {
			t.Fatal(err)
		}
		return turn.ProviderTurnID
	}
	end := func(id string) {
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: domain.TurnStateCompleted})
	}
	awaitFiles := func(want map[string]string) {
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			got := map[string]string{}
			for _, turn := range s.Turns {
				if turn.Artifacts == nil {
					continue
				}
				for _, file := range turn.Artifacts.Files {
					got[turn.ProviderTurnID] += file.Path + " "
				}
			}
			return maps.Equal(got, want)
		})
	}

	firstID = send("first")
	side := h.side(t, "side", true)
	host = domain.SessionID("btw-workflow-" + side.ID)
	if _, err := h.svc.SendSideQuestion(t.Context(), testSession, side.ID, ports.ChatUserMessage{Text: "make a page", ClientMessageID: "page"}); err != nil {
		t.Fatal(err)
	}
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return h.provider(0).sendCallCount() == 1 })
	writeTurnArtifact(t, dir, "first.html", "main", time.Now())
	writeTurnArtifact(t, dir, "side.html", "side", time.Now())
	end(firstID)
	awaitFiles(map[string]string{firstID: "first.html side.html "})
	if err := h.svc.DrainQueued(t.Context(), testSession); err != nil {
		t.Fatal(err)
	}

	secondID = send("second")
	writeTurnArtifact(t, dir, "second.html", "main", time.Now())
	ready.Store(true)
	end(secondID)
	select {
	case <-claimed:
	case <-time.After(5 * time.Second):
		t.Fatal("a side claim and a main turn ending are waiting on each other")
	}
	awaitFiles(map[string]string{firstID: "first.html ", secondID: "second.html "})
}
