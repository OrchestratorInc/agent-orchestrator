package chat_test

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func TestProviderSwitchPublishesApproximateBranch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()

	// Give the source a complete durable exchange so the target assertion proves
	// the bootstrap came from AO's canonical rows, not provider scrollback.
	completeTurn(t, h, "keep this context", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)

	// A turn this session had in the Terminal UI lives in the terminal turn
	// table. The note is built from both stores, merged by time.
	earlier := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC) // before the harness clock
	if err := h.st.RecordTerminalTurnRequest(ctx, domain.TerminalTurn{
		SessionID: testSession, Harness: domain.HarnessCodex, UserRequest: "terminal ask", RequestedAt: earlier,
	}); err != nil {
		t.Fatalf("record terminal request: %v", err)
	}
	if err := h.st.RecordTerminalTurnResponse(ctx, testSession, "terminal answer", earlier.Add(time.Minute)); err != nil {
		t.Fatalf("record terminal response: %v", err)
	}

	if source, err := h.st.ConversationForSession(ctx, testSession); err != nil {
		t.Fatalf("read conversation: %v", err)
	} else if err := h.st.RecordUsage(ctx, source.ID, domain.ConversationUsage{ContextUsed: 26956, ContextWindow: 475000}); err != nil {
		t.Fatalf("record source usage: %v", err)
	}
	before, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("read conversation before the switch: %v", err)
	}
	if source, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || source.Harness != domain.HarnessCodex {
		t.Fatalf("source session = %+v found=%v err=%v, want a Codex session", source, found, err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:     domain.HarnessClaudeCode,
		Model:             "claude-target-model",
		IdempotencyKey:    "switch-once",
		AutoCompactWindow: "1m",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}

	targetConfig := lastStart(driver)
	if after, err := h.st.ConversationForSession(ctx, testSession); err != nil || after.Usage != nil && after.Usage.ContextWindow != 0 {
		t.Fatalf("usage after the switch = %+v, %v; want the source's reading cleared", after.Usage, err)
	}
	if got := targetConfig.Env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]; got != "1000000" {
		t.Fatalf("target compaction window = %q, want the switch's 1m", got)
	}
	if !strings.Contains(targetConfig.SystemPrompt, "keep this context") {
		t.Fatalf("target system prompt did not contain AO handoff context: %q", targetConfig.SystemPrompt)
	}
	for _, want := range []string{domain.HandoffNotePrefix, "terminal ask", "terminal answer", "## Latest turn"} {
		if !strings.Contains(targetConfig.SystemPrompt, want) {
			t.Fatalf("target handoff note is missing %q: %q", want, targetConfig.SystemPrompt)
		}
	}
	if strings.Index(targetConfig.SystemPrompt, "terminal ask") > strings.Index(targetConfig.SystemPrompt, "keep this context") {
		t.Fatalf("the older terminal turn must come before the latest chat turn: %q", targetConfig.SystemPrompt)
	}
	history, total, err := h.svc.SessionHistory(ctx, testSession, 0, 10)
	if err != nil || total != 2 || len(history) != 2 ||
		history[0].UserRequest != "keep this context" || history[1].UserRequest != "terminal ask" {
		t.Fatalf("session history = %+v (total %d), %v; want the chat turn then the terminal turn", history, total, err)
	}
	// A page past the end is empty, not nil: the HTTP layer serialises it as [].
	if past, total, err := h.svc.SessionHistory(ctx, testSession, 5, 10); err != nil || total != 2 || past == nil || len(past) != 0 {
		t.Fatalf("history past the end = %#v (total %d), %v; want an empty page", past, total, err)
	}

	project, found, err := h.st.GetProject(ctx, string(testProject))
	if err != nil || !found || project.Config.Orchestrator.Harness != domain.HarnessClaudeCode || project.Config.Orchestrator.AgentConfig.Model != "claude-target-model" {
		t.Fatalf("switched orchestrator defaults = %+v, found=%v, err=%v", project.Config.Orchestrator, found, err)
	}

	// A switch is not replayed: asking again for the provider that now owns
	// the session is refused.
	err = h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessClaudeCode,
		IdempotencyKey: "switch-once",
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalAlreadyActive {
		t.Fatalf("repeated switch error = %v, want an already_active refusal", err)
	}

	record, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("read switched session: found=%v err=%v", found, err)
	}
	if record.Harness != domain.HarnessClaudeCode || record.Mode != domain.SessionModeChat {
		t.Fatalf("durable session owner = %+v, want Claude Chat", record)
	}
	if record.Metadata.ProviderConversationID == "" {
		t.Fatalf("switched session has no target provider conversation: %+v", record.Metadata)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, before.ID)
	if err != nil {
		t.Fatalf("read switched conversation: %v", err)
	}
	if snapshot.ActiveBranch.ID == "" || snapshot.ActiveBranch.ID == before.ActiveBranchID {
		t.Fatalf("active branch = %q, want a new branch after %q", snapshot.ActiveBranch.ID, before.ActiveBranchID)
	}
	if snapshot.ActiveBranch.ProviderConversationID != record.Metadata.ProviderConversationID {
		t.Fatalf("active branch provider conversation = %q, want the session's %q",
			snapshot.ActiveBranch.ProviderConversationID, record.Metadata.ProviderConversationID)
	}
	if !strings.Contains(snapshot.ActiveBranch.HandoffNote, "keep this context") {
		t.Fatalf("the handoff note was not stored with the new branch: %q", snapshot.ActiveBranch.HandoffNote)
	}
	if snapshot.ActiveBranch.Strategy != domain.ConversationBranchStrategyApproximateContext {
		t.Fatalf("branch strategy = %q, want approximate_context", snapshot.ActiveBranch.Strategy)
	}
	foundMarker := false
	for _, activity := range snapshot.Activities {
		if activity.RequestID == "switch-once" && strings.Contains(activity.Summary, "Switched provider") {
			foundMarker = true
			break
		}
	}
	if !foundMarker {
		t.Fatalf("the switch marker was not committed with the branch")
	}
}

// holdQueueBehindUsageLimit leaves the chat idle with a failed usage-limit turn and one
// message queued behind it, the state a limited chat is in.
func holdQueueBehindUsageLimit(t *testing.T, h *harness) {
	t.Helper()
	holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-1", "long task")
}

// holdQueueBehindUsageLimitOn is holdQueueBehindUsageLimit for the controller the
// provider conv backs (a chat that was edited runs on another one), with request as
// the request that hits the limit. It returns that turn's id.
func holdQueueBehindUsageLimitOn(t *testing.T, h *harness, conv *fakeConversation, providerTurn, request string) string {
	t.Helper()
	ctx := context.Background()
	limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: request, Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: providerTurn})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurn,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 1 && states[domain.TurnStateRunning] == 0
	})
	return limited.ID
}

// limitAutomatedTurnWithMessageQueued leaves the chat idle after a usage limit
// failed a turn an automation started (a review nudge, a CI notice), with the
// user's message queued behind it. Model a chat from before waiting user
// messages recorded a hold, so only the failed turn explains the queue (#9794).
func limitAutomatedTurnWithMessageQueued(t *testing.T, h *harness) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "unresolved review comments on your PR", Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatalf("Send automated: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 1 && states[domain.TurnStateRunning] == 0
	})
	// The failed row can land before the controller clears its pending turn; a
	// switch in between would be refused as busy, which is not what these test.
	awaitControllerReady(t, h)
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.ReleaseConversationQueue(ctx, conversation.ID); err != nil {
		t.Fatal(err)
	}
}

// awaitControllerReady waits until the chat's controller has nothing pending.
func awaitControllerReady(t *testing.T, h *harness) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for h.ctrl.State() != ports.ChatControllerReady {
		if time.Now().After(deadline) {
			t.Fatalf("controller state = %v, want ready", h.ctrl.State())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// finishEarlierTurn completes a turn and waits until it is settled, not just answered:
// the next send must find the chat with nothing open.
func finishEarlierTurn(t *testing.T, h *harness, text, providerTurn string) string {
	t.Helper()
	id := completeTurn(t, h, text, providerTurn)
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		for _, turn := range snapshot.Turns {
			if turn.ID == id {
				return turn.State == domain.TurnStateCompleted
			}
		}
		return false
	})
	return id
}

// queuedTurns counts the messages still waiting in the chat's active lineage.
func queuedTurns(t *testing.T, h *harness) int {
	t.Helper()
	conversation, err := h.st.ConversationForSession(context.Background(), testSession)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(context.Background(), conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	queued := 0
	for _, turn := range snapshot.Turns {
		if turn.State == domain.TurnStateQueued {
			queued++
		}
	}
	return queued
}

// A failed turn holds the queue, so the chat is idle with messages still queued.
// The user must be able to move such a chat to another agent without Force, which
// would cancel what is queued; the queued messages go on with the chat.
func TestPlainProviderSwitchMovesAChatWhoseQueueIsHeldByAFailedTurn(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	holdQueueBehindUsageLimit(t, h)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "held-queue",
	}); err != nil {
		t.Fatalf("plain switch with a held queue = %v, want it to go through", err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	queued := 0
	for _, turn := range snapshot.Turns {
		if turn.State == domain.TurnStateQueued {
			queued++
		}
	}
	if queued != 1 {
		for _, turn := range snapshot.Turns {
			t.Logf("turn %s state=%s err=%q", turn.ID, turn.State, turn.ErrorMessage)
		}
		t.Fatalf("queued turns after the switch = %d, want the held message kept", queued)
	}
}

// A chat from an earlier daemon may have no stored hold on an automated turn. The
// failed turn holds the queue just the same: the user's message waits with nothing
// running. The desktop picker offers the switch here, so the daemon must take it
// and keep the queued message, as it does after a limit on the user's own prompt
// (#9794: the switch was refused with "cannot roll back while a turn is running").
func TestPlainProviderSwitchMovesAChatWhoseAutomatedTurnHitAUsageLimit(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	limitAutomatedTurnWithMessageQueued(t, h)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "automated-limit",
	}); err != nil {
		t.Fatalf("plain switch after a limit on an automated turn = %v, want it to go through", err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
	if queued := queuedTurns(t, h); queued != 1 {
		t.Fatalf("queued turns after the switch = %d, want the user's message kept", queued)
	}
}

// startChildThatOutlivesItsParent completes a Codex turn that spawned a background
// child, leaving the child's turn running with nothing pending on the controller.
func startChildThatOutlivesItsParent(t *testing.T, h *harness) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "check the build", Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatalf("Send parent: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1", ProviderConversationID: "thread-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "call-spawn",
			ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted, Summary: "Check the build",
			Detail: []byte(`{"providerToolName":"spawnAgent","background":true}`),
		},
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-child-1", ProviderConversationID: "child-thread-1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", ProviderConversationID: "thread-1", TurnState: domain.TurnStateCompleted},
	)
	// The child's turn exists before the next prompt is sent, and is older than it.
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		for _, turn := range snapshot.Turns {
			if turn.ProviderTurnID == "provider-child-1" && turn.State == domain.TurnStateRunning {
				return true
			}
		}
		return false
	})
	awaitControllerReady(t, h)
}

// A Codex child keeps running after its parent turn completes, with nothing pending
// on the controller. If a newer automated turn then fails while the user's message
// waits, the failed turn alone must not admit the switch: closing the source for it
// would kill the child's work.
func TestProviderSwitchRefusesAFailedAutomatedTurnWhileAChildStillRuns(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	startChildThatOutlivesItsParent(t, h)
	h.advance(time.Minute)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "unresolved review comments on your PR", Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatalf("Send automated: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1",
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 1
	})
	awaitControllerReady(t, h)
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if running, err := h.st.ListVisibleRunningTurnProviderIDs(ctx, conversation.ID); err != nil || len(running) == 0 {
		t.Fatalf("running turns = %v, %v; the scenario needs the child still running", running, err)
	}
	// The failed turn is the latest one that ran, so only the running child can
	// stop the switch here.
	if held, err := h.st.ConversationQueueHeldByFailedTurn(ctx, conversation.ID); err != nil || !held {
		t.Fatalf("failed latest turn = %v, %v; the scenario needs the newer automated failure to be the latest", held, err)
	}

	err = h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "child-running",
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy || !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("switch with a child still running = %v, want a busy refusal", err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it left on Codex", record, found, err)
	}
}

// The stored hold a usage limit on the user's own prompt records does not admit the
// switch while a Codex child still runs either: the switch would keep the queue
// through the handoff and skip the source's cleanup, leaving the child's turn
// running forever.
func TestProviderSwitchRefusesAStoredQueueHoldWhileAChildStillRuns(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	startChildThatOutlivesItsParent(t, h)
	h.advance(time.Minute)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send limited: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1",
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 1
	})
	awaitControllerReady(t, h)
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if running, err := h.st.ListVisibleRunningTurnProviderIDs(ctx, conversation.ID); err != nil || len(running) == 0 {
		t.Fatalf("running turns = %v, %v; the scenario needs the child still running", running, err)
	}
	if held, err := h.st.ConversationQueueHeld(ctx, conversation.ID, h.now()); err != nil || !held {
		t.Fatalf("stored queue hold = %v, %v; the scenario needs the limit on the user's prompt to record it", held, err)
	}

	err = h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "child-running-stored-hold",
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy || !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("switch with a child still running = %v, want a busy refusal", err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it left on Codex", record, found, err)
	}
}

// After the switch, the new agent runs the user's queued message first and the one
// sent with the switch after it, exactly as behind a stored hold.
func TestSwitchAndSendAfterAnAutomatedTurnHitAUsageLimitRunsInOrderOnTheNewAgent(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	limitAutomatedTurnWithMessageQueued(t, h)

	_, switched, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "automated-limit-resume"},
		ports.ChatUserMessage{Text: "Carry on with the request above.", Origin: domain.MessageOriginHuman, ClientMessageID: "automated-resume-1"})
	if err != nil || !switched {
		t.Fatalf("switch and send after a limit on an automated turn = switched %v, err %v", switched, err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	awaitTexts := func(n int) []string {
		var got []string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if got = claude.sentTexts(); len(got) >= n {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		return got
	}
	assertQueuedThenSent(t, awaitTexts(1), "Carry on with the request above.")
}

// The cold switch (the chat's agent exited and cannot start) reads the same rule
// before it starts the target: queued messages behind a failed automated turn go
// on with the chat instead of being settled as work the stopped agent left.
func TestColdSwitchKeepsTheQueueAfterAnAutomatedTurnHitAUsageLimit(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	limitAutomatedTurnWithMessageQueued(t, h)
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if keep, err := h.svc.HeldQueueMayStay(ctx, conversation.ID); err != nil || !keep {
		t.Fatalf("cold switch keeps the queue = %v, %v; want it kept behind the failed turn", keep, err)
	}
	// Behind a turn that completed nothing holds the queue, so it does not stay.
	limited := ""
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range snapshot.Turns {
		if turn.State == domain.TurnStateFailed {
			limited = turn.ID
		}
	}
	if err := h.st.SettleTurnByID(ctx, limited, domain.TurnStateCompleted, "", h.now()); err != nil {
		t.Fatal(err)
	}
	if keep, err := h.svc.HeldQueueMayStay(ctx, conversation.ID); err != nil || keep {
		t.Fatalf("cold switch keeps the queue behind a completed turn = %v, %v; want it not kept", keep, err)
	}
}

// coldSwitchAfterDaemonRestart is the daemon coming back after it died while the
// chat sat behind a usage limit: the stopped controller never cleaned up, so the
// queued message is still queued, and the chat's agent will not start again. It
// returns the restarted service, set up to hand over cold, and the conversation
// the target agent gets.
func coldSwitchAfterDaemonRestart(t *testing.T, h *harness) (*chatsvc.Service, *fakeConversation) {
	t.Helper()
	target := newFakeConversation()
	target.providerConversationID = "thread-target"
	target.turnSeq = 100
	var (
		idMu sync.Mutex
		id   int
	)
	restarted := chatsvc.New(chatsvc.Options{
		Store: h.st, Sessions: h.st,
		Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, conversationID string) (chatsvc.ConversationRows, error) {
			snapshot, err := h.st.LoadConversationSnapshot(ctx, conversationID)
			if err != nil {
				return chatsvc.ConversationRows{}, err
			}
			return chatsvc.ConversationRows{
				Conversation: snapshot.Conversation, ActiveBranch: snapshot.ActiveBranch,
				Turns: snapshot.Turns, Messages: snapshot.Messages, Activities: snapshot.Activities,
			}, nil
		}),
		Drivers: fakeRegistry{driver: fakeDriver{conv: target}}, Log: slog.New(slog.DiscardHandler),
		NewID: func() string {
			idMu.Lock()
			defer idMu.Unlock()
			id++
			return fmt.Sprintf("restarted-%d", id)
		},
		Now: h.now,
	})
	t.Cleanup(func() { _ = restarted.Stop(context.Background(), testSession) })
	restarted.SetResumeAgentCallback(func(context.Context, domain.SessionID) error {
		return errors.New("resume chat: codex will not start")
	})
	restarted.SetColdSwitchLauncher(func(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
		return start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: harness,
			WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
		})
	})
	return restarted, target
}

// awaitSentTexts waits until conv has been sent at least n messages.
func awaitSentTexts(conv *fakeConversation, n int) []string {
	var got []string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got = conv.sentTexts(); len(got) >= n {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	return got
}

// failedTurnID is the id of the chat's one failed turn.
func failedTurnID(t *testing.T, h *harness) string {
	t.Helper()
	snapshot, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range snapshot.Turns {
		if turn.State == domain.TurnStateFailed {
			return turn.ID
		}
	}
	t.Fatal("no failed turn")
	return ""
}

// The cold switch end to end: the daemon died while a usage limit held the queue
// behind an automated turn, and the chat's agent will not start again. Resume on
// another agent runs the user's queued message there first, then the message sent
// with the switch.
func TestColdResumeAfterAnAutomatedTurnHitAUsageLimitRunsTheQueuedMessageFirst(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	limitAutomatedTurnWithMessageQueued(t, h)
	limited := failedTurnID(t, h)
	restarted, target := coldSwitchAfterDaemonRestart(t, h)

	result, err := restarted.SwitchProviderAndSend(ctx, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "cold-resume", ResumeTurnID: limited},
		ports.ChatUserMessage{Text: "Carry on with the request above.", Origin: domain.MessageOriginHuman, ClientMessageID: "cold-resume-1"})
	if err != nil || !result.Switched {
		t.Fatalf("cold resume on another agent = switched %v, err %v", result.Switched, err)
	}
	assertQueuedThenSent(t, awaitSentTexts(target, 1), "Carry on with the request above.")
}

func TestHeldQueueAfterProviderExit(t *testing.T) {
	queued := []string{"first queued prompt", "second queued prompt"}
	for _, hold := range []struct {
		name   string
		origin domain.MessageOrigin
	}{
		{"human turn", domain.MessageOriginHuman},
		{"automated turn", domain.MessageOriginAutomation},
	} {
		t.Run(hold.name+"/cold restart", func(t *testing.T) {
			h, _, driver := newEditHarness(t, false)
			ctx := t.Context()
			limited := exitProviderWithHeldQueue(t, h, hold.origin, queued)
			if held, err := h.st.ConversationQueueHeld(ctx, h.ctrl.ConversationID(), h.now()); err != nil || !held {
				t.Fatalf("stored hold after exit = %v, %v", held, err)
			}
			branch := loadTestSnapshot(t, h).ActiveBranch.ID
			replacement, err := h.svc.Start(ctx, chatsvc.StartConfig{
				SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: t.TempDir(), ProviderConversationID: h.conv.ProviderConversationID(),
			})
			if err != nil || replacement == h.ctrl {
				t.Fatalf("start replacement: controller %p, err %v", replacement, err)
			}
			resumed := driver.resumed[h.conv.ProviderConversationID()]
			if err := h.svc.DrainQueued(ctx, testSession); err != nil {
				t.Fatalf("drain while held: %v", err)
			}
			if got := resumed.sentTexts(); len(got) != 0 {
				t.Fatalf("restarted provider received held prompts: %q", got)
			}
			after := loadTestSnapshot(t, h)
			if after.ActiveBranch.ID != branch {
				t.Fatalf("restart changed branch from %q to %q", branch, after.ActiveBranch.ID)
			}
			states := turnStateByText(t, after)
			for _, prompt := range queued {
				if states[prompt] != domain.TurnStateQueued {
					t.Fatalf("%q after cold restart and drain = %q, want queued", prompt, states[prompt])
				}
			}
			retry, err := h.svc.RetryTurn(ctx, testSession, limited)
			if err != nil {
				t.Fatalf("retry the limited turn: %v", err)
			}
			if err := h.svc.DrainQueued(ctx, testSession); err != nil {
				t.Fatalf("drain during retry: %v", err)
			}
			if got := resumed.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "long request") {
				t.Fatalf("restarted provider received %q before retry completed, want just the retry", got)
			}
			completeFakeProviderTurn(resumed, retry.ProviderTurnID)
			got := awaitSentTexts(resumed, 2)
			if len(got) != 2 {
				t.Fatalf("restarted provider received %q, want the retry and one queued batch", got)
			}
			items := parseDeliveredBatch(t, got[1])
			if len(items) != len(queued) {
				t.Fatalf("queued batch = %+v, want %q", items, queued)
			}
			for i, prompt := range queued {
				if items[i].Text != prompt {
					t.Fatalf("queued batch item %d = %+v, want %q", i, items[i], prompt)
				}
			}
			completeFakeProviderTurn(resumed, "provider-turn-302")
			h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
				return slices.ContainsFunc(snapshot.Turns, func(turn domain.ConversationTurn) bool {
					return turn.ProviderTurnID == "provider-turn-302" && turn.State == domain.TurnStateCompleted
				})
			})
			if repeated, err := h.svc.RetryTurn(ctx, testSession, limited); err != nil || repeated.ID != retry.ID {
				t.Fatalf("repeat retry = %q, %v, want the original retry %q", repeated.ID, err, retry.ID)
			}
			if err := h.svc.DrainQueued(ctx, testSession); err != nil {
				t.Fatalf("drain after release: %v", err)
			}
			if afterRetry := resumed.sentTexts(); !slices.Equal(afterRetry, got) {
				t.Fatalf("restarted provider received %q after retry and drain, want %q", afterRetry, got)
			}
		})
		t.Run(hold.name+"/switch and resume", func(t *testing.T) {
			h, _, driver := newEditHarness(t, false)
			ctx := t.Context()
			limited := exitProviderWithHeldQueue(t, h, hold.origin, queued)
			cfg := chatsvc.StartConfig{
				SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: t.TempDir(), ProviderConversationID: h.conv.ProviderConversationID(),
			}
			driver.mu.Lock()
			driver.resumeErr = errors.New("codex will not start")
			target := driver.fresh
			driver.mu.Unlock()
			h.svc.SetResumeAgentCallback(func(ctx context.Context, _ domain.SessionID) error {
				_, err := h.svc.Start(ctx, cfg)
				return err
			})
			h.svc.SetColdSwitchLauncher(func(ctx context.Context, _ domain.SessionID, _ domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
				return start(ctx, cfg)
			})

			request := domain.ProviderSwitchRequest{
				TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "resume-after-exit", ResumeTurnID: limited,
			}
			msg := ports.ChatUserMessage{Text: "Carry on with the request above.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume-after-exit"}
			result, err := h.svc.SwitchProviderAndSend(ctx, testSession, request, msg)
			if err != nil || !result.Switched {
				t.Fatalf("cold switch and Resume = switched %v, err %v", result.Switched, err)
			}
			got := awaitSentTexts(target, 1)
			if len(got) != 1 {
				t.Fatalf("target received %q, want one queued batch", got)
			}
			items := parseDeliveredBatch(t, got[0])
			if len(items) != len(queued)+1 {
				t.Fatalf("queued batch = %+v, want the queued prompts and the resume message", items)
			}
			for i, prompt := range queued {
				if items[i].Text != prompt {
					t.Fatalf("queued batch item %d = %+v, want %q", i, items[i], prompt)
				}
			}
			if text := items[len(queued)].Text; !strings.Contains(text, msg.Text) {
				t.Fatalf("last queued batch item = %q, want it to contain %q", text, msg.Text)
			}
			completeFakeProviderTurn(target, "provider-turn-101")
			h.awaitSnapshot(t, func(store.ConversationSnapshot) bool {
				turn, err := h.st.TurnByProviderID(ctx, h.ctrl.ConversationID(), "provider-turn-101")
				return err == nil && turn.State == domain.TurnStateCompleted
			})
			if turn, err := h.st.TurnByID(ctx, result.Turn.ID); err != nil || turn.State != domain.TurnStateCompleted {
				t.Fatalf("resume turn state = %q, err %v, want completed", turn.State, err)
			}
			if _, err := h.svc.SwitchProviderAndSend(ctx, testSession, request, msg); err != nil {
				t.Fatalf("retry switch and Resume: %v", err)
			}
			if err := h.svc.DrainQueued(ctx, testSession); err != nil || target.sendCallCount() != 1 {
				t.Fatalf("target got %q after retry and drain, err %v", target.sentTexts(), err)
			}
		})
	}
}

func TestFreshSessionAfterProviderExitLeavesHeldMessagesBehind(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	exitProviderWithHeldQueue(t, h, domain.MessageOriginHuman, []string{"old task"})
	restarted, target := coldSwitchAfterDaemonRestart(t, h)
	msg := ports.ChatUserMessage{Text: "new task", ClientMessageID: "fresh", Origin: domain.MessageOriginHuman}
	_, err := restarted.SwitchProviderAndSend(t.Context(), testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, ResetContext: true, IdempotencyKey: "fresh",
	}, msg)
	if err != nil {
		t.Fatal(err)
	}
	if got := target.sentTexts(); !slices.Equal(got, []string{msg.Text}) {
		t.Fatalf("fresh session received %q", got)
	}
}

func TestHeldQueueWaitsForResumeIntake(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	limited := exitProviderWithHeldQueue(t, h, domain.MessageOriginAutomation, []string{"queued behind it"})
	restarted, target := coldSwitchAfterDaemonRestart(t, h)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	restarted.SetColdSwitchLauncher(func(launchCtx context.Context, id domain.SessionID, harness domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
		if err := start(launchCtx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject, Harness: harness, WorkspacePath: t.TempDir()}); err != nil {
			return err
		}
		// The target is published, but the Resume message is not recorded yet.
		if _, err := restarted.Send(t.Context(), id, ports.ChatUserMessage{Text: "another window"}); !errors.Is(err, chatsvc.ErrControllerHandoff) {
			t.Fatalf("send during Resume = %v, want handoff refusal", err)
		}
		cancel()
		return nil
	})
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited, IdempotencyKey: "resume"}
	msg := ports.ChatUserMessage{Text: "carry on", Origin: domain.MessageOriginHuman, ClientMessageID: "resume"}
	if result, err := restarted.SwitchProviderAndSend(ctx, testSession, request, msg); !result.Switched || !errors.Is(err, context.Canceled) {
		t.Fatalf("switch before cancellation = %v, %v", result.Switched, err)
	}
	if err := restarted.DrainQueued(t.Context(), testSession); err != nil || target.sendCallCount() != 0 {
		t.Fatalf("drain after cancellation sent %q, err %v", target.sentTexts(), err)
	}
	if _, err := restarted.SwitchProviderAndSend(t.Context(), testSession, request, msg); err != nil {
		t.Fatal(err)
	}
	assertQueuedThenSent(t, target.sentTexts(), msg.Text)
}

func TestResumeKeepsItsDestinationBehindAQueuedSwitch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := t.Context()
	limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "original task", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: limited.ProviderTurnID})
	queued, err := h.svc.SwitchProviderAndSend(ctx, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, QueueWhenBusy: true, IdempotencyKey: "other"},
		ports.ChatUserMessage{Text: "for Claude", ClientMessageID: "other", Origin: domain.MessageOriginHuman})
	if err != nil || queued.Turn.State != domain.TurnStateQueued {
		t.Fatalf("queue the earlier switch: %+v, %v", queued, err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: limited.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	failedTurnSnapshot(t, h, limited.ID)
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessOpenCode, IdempotencyKey: "resume", ResumeTurnID: limited.ID}
	if _, err := h.svc.SwitchProviderAndSend(ctx, testSession, request,
		ports.ChatUserMessage{Text: "continue", ClientMessageID: "resume", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}

	// The earlier pick runs first. Only OpenCode may receive the saved task.
	waitForSend := func(want domain.AgentHarness) *fakeConversation {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			rec, ok, err := h.st.GetSession(ctx, testSession)
			if err != nil || !ok || rec.Harness != want {
				continue
			}
			driver.mu.Lock()
			conv := driver.fresh
			driver.mu.Unlock()
			if conv.sendCallCount() > 0 {
				return conv
			}
		}
		t.Fatalf("no send to %s", want)
		return nil
	}
	claude := waitForSend(domain.HarnessClaudeCode)
	if got := claude.sentTexts(); !slices.Equal(got, []string{"for Claude"}) {
		t.Fatalf("Claude received %q", got)
	}
	completeFakeProviderTurn(claude, "provider-turn-301")
	openCode := waitForSend(request.TargetHarness)
	if got := openCode.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "original task") {
		t.Fatalf("OpenCode received %q", got)
	}
}

func TestSwitchAfterDaemonDetachReleasesTheHeldQueue(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := t.Context()
	queued := []string{"queued prompt"}
	queueBehindFakeUsageLimit(t, h, domain.MessageOriginAutomation, queued)
	h.svc.StopAll(ctx)
	if _, err := h.svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), ProviderConversationID: h.conv.ProviderConversationID(),
	}); err != nil {
		t.Fatalf("restart source provider: %v", err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "switch-recovered-queue",
	}); err != nil {
		t.Fatalf("switch after restart: %v", err)
	}
	if err := h.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatalf("drain on switch target: %v", err)
	}
	if got := driver.fresh.sentTexts(); !slices.Equal(got, queued) {
		t.Fatalf("target received %q, want %q", got, queued)
	}
}

func exitProviderWithHeldQueue(t *testing.T, h *harness, origin domain.MessageOrigin, queued []string) string {
	t.Helper()
	limited := queueBehindFakeUsageLimit(t, h, origin, queued)
	// Close the provider's stream without requesting a controller stop.
	if err := h.conv.Close(); err != nil {
		t.Fatal(err)
	}
	h.ctrl.Wait()
	if got := h.conv.sentTexts(); !slices.Equal(got, []string{"long request"}) {
		t.Fatalf("exited provider received %q", got)
	}
	return limited
}

func queueBehindFakeUsageLimit(t *testing.T, h *harness, origin domain.MessageOrigin, queued []string) string {
	t.Helper()
	ctx := t.Context()
	limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long request", Origin: origin})
	if err != nil {
		t.Fatalf("send limited request: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: limited.ProviderTurnID})
	for _, prompt := range queued {
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: prompt, Origin: domain.MessageOriginHuman})
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("enqueue %q: state %q, err %v", prompt, turn.State, err)
		}
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: limited.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	return limited.ID
}

func TestRepeatedControllerCleanupKeepsTheFailedTurnHold(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := t.Context()
	queueBehindFakeUsageLimit(t, h, domain.MessageOriginAutomation, []string{"pending prompt", "reserved prompt"})
	conversationID := h.ctrl.ConversationID()
	queued, err := h.st.ListQueuedBatch(ctx, conversationID, 0)
	if err != nil || len(queued) != 2 {
		t.Fatalf("queued batch = %+v, err %v", queued, err)
	}
	if _, err := h.st.ReserveQueuedTurnForPromotion(ctx, conversationID, queued[1].TurnID, h.now()); err != nil {
		t.Fatalf("reserve queued delivery: %v", err)
	}
	// Codex emits a stopped event and then closes the stream. Both paths settle
	// work, and a subsequent cold start reconciles the same conversation again.
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventControllerState, ControllerState: ports.ChatControllerStopped, ProviderEventID: "provider-stopped",
	})
	if err := h.conv.Close(); err != nil {
		t.Fatal(err)
	}
	h.ctrl.Wait()
	assertStates := func(step string) {
		t.Helper()
		states := turnStateByText(t, loadTestSnapshot(t, h))
		if states["pending prompt"] != domain.TurnStateQueued || states["reserved prompt"] != domain.TurnStateFailed {
			t.Fatalf("%s: pending = %q, reserved = %q, want queued and failed", step, states["pending prompt"], states["reserved prompt"])
		}
	}
	assertStates("after stop and EOF")
	if _, err := h.svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), ProviderConversationID: h.conv.ProviderConversationID(),
	}); err != nil {
		t.Fatalf("start replacement: %v", err)
	}
	assertStates("after cold restart")
}

func completeFakeProviderTurn(conv *fakeConversation, id string) {
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: id},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: domain.TurnStateCompleted})
}

// A forced cold switch that keeps the queue still closes the approvals and
// questions the dead agent left: nothing can answer them now, and the switch
// reports them as failed. Only the queued message goes on with the chat.
func TestForcedColdSwitchThatKeepsTheQueueClosesPendingRequests(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "unresolved review comments on your PR", Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatalf("Send automated: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventApprovalRequested, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "approval-item", RequestID: "approval-1",
			ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusPending, Summary: "Approve",
		},
		ports.ChatEvent{
			Kind: ports.ChatEventInputRequested, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "input-item", RequestID: "input-1",
			Input: &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: "Which branch?", Schema: map[string]any{"type": "object"}},
		},
	)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 1 && states[domain.TurnStateRunning] == 0
	})
	awaitControllerReady(t, h)
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if pending, err := h.st.HasPendingConversationInteractions(ctx, conversation.ID); err != nil || !pending {
		t.Fatalf("pending requests = %v, %v; the scenario needs the approval and question left open", pending, err)
	}
	restarted, _ := coldSwitchAfterDaemonRestart(t, h)
	if keep, err := restarted.HeldQueueMayStay(ctx, conversation.ID); err != nil || !keep {
		t.Fatalf("cold switch keeps the queue = %v, %v; the scenario needs it kept", keep, err)
	}

	result, err := restarted.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "cold-forced", Force: true,
	})
	if err != nil || !result.FailedApprovals {
		t.Fatalf("forced cold switch = %+v, %v; want it to report the closed requests", result, err)
	}
	if pending, err := h.st.HasPendingConversationInteractions(ctx, conversation.ID); err != nil || pending {
		t.Fatalf("pending requests after the switch = %v, %v; want them closed", pending, err)
	}
	if queued := queuedTurns(t, h); queued != 1 {
		t.Fatalf("queued turns after the switch = %d, want the user's message kept", queued)
	}
}

// A message the held queue kept was recorded before the switch, but it runs on the new
// agent: the turn names the switch row it was released after, so clients place it below
// the "Switched" line instead of where its prompt was sent.
func TestProviderSwitchPlacesTheHeldQueueAfterItsSwitchRow(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	holdQueueBehindUsageLimit(t, h)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "held-queue-order",
	}); err != nil {
		t.Fatalf("plain switch with a held queue = %v", err)
	}
	snapshot := loadTestSnapshot(t, h)
	marker := int64(0)
	for _, activity := range snapshot.Activities {
		if strings.HasSuffix(activity.ID, ":provider-switch") {
			marker = activity.Sequence
		}
	}
	if marker == 0 {
		t.Fatalf("no switch row in %+v", snapshot.Activities)
	}
	for _, turn := range snapshot.Turns {
		if turn.State != domain.TurnStateQueued {
			if turn.ReleasedAfterSequence != 0 {
				t.Fatalf("%s turn %s released after %d, want only the held message placed", turn.State, turn.ID, turn.ReleasedAfterSequence)
			}
			continue
		}
		if turn.ReleasedAfterSequence != marker || turn.ReleasedRank != 1 {
			t.Fatalf("held message released after %d at place %d, want the switch row %d at place 1", turn.ReleasedAfterSequence, turn.ReleasedRank, marker)
		}
		for _, message := range snapshot.Messages {
			if message.TurnID == turn.ID && message.Sequence >= marker {
				t.Fatalf("held prompt at %d, want it recorded before the switch row %d", message.Sequence, marker)
			}
		}
	}
}

// Several held messages each keep their place in the queue, so they sort in the order
// they will run on every page, including one that carries only some of them.
func TestProviderSwitchRanksEachHeldMessageInQueueOrder(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	// Both messages queue while the request runs, then it hits the limit: a message sent
	// once the queue is held would release it instead.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	var second domain.ConversationTurn
	for _, text := range []string{"queued behind it", "and this one too"} {
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, Origin: domain.MessageOriginHuman})
		if err != nil {
			t.Fatalf("Send queued %q: %v", text, err)
		}
		second = turn
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit),
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateFailed] == 1 && states[domain.TurnStateQueued] == 2 && states[domain.TurnStateRunning] == 0
	})

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "held-queue-ranks",
	}); err != nil {
		t.Fatalf("plain switch with two held messages = %v", err)
	}
	var ranks []int64
	var last string
	for _, turn := range loadTestSnapshot(t, h).Turns {
		if turn.State == domain.TurnStateQueued {
			ranks = append(ranks, turn.ReleasedRank)
			last = turn.ID
		}
	}
	if len(ranks) != 2 || ranks[0] != 1 || ranks[1] != 2 || last != second.ID {
		t.Fatalf("held ranks in queue order = %v (last %s), want [1 2] ending with %s", ranks, last, second.ID)
	}
}

// A forced switch cancels its queue first, so nothing goes on to the new agent to place.
func TestForcedProviderSwitchPlacesNoCancelledMessage(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	holdQueueBehindUsageLimit(t, h)

	if _, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "forced-order", Force: true,
	}); err != nil {
		t.Fatalf("forced switch: %v", err)
	}
	for _, turn := range loadTestSnapshot(t, h).Turns {
		if turn.ReleasedAfterSequence != 0 {
			t.Fatalf("%s turn %s released after %d by a forced switch, want none", turn.State, turn.ID, turn.ReleasedAfterSequence)
		}
	}
}

func loadTestSnapshot(t *testing.T, h *harness) store.ConversationSnapshot {
	t.Helper()
	conversation, err := h.st.ConversationForSession(context.Background(), testSession)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(context.Background(), conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// Resume on a picked agent goes out as a message with the switch. It is a plain message,
// not a stopped-task continuation: a usage-limit turn failed rather than stopped, so the
// daemon has no stopped task to continue and refuses the continuation.
func TestSwitchAndSendAMessageBehindAHeldQueueRunsOnTheNewAgent(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	holdQueueBehindUsageLimit(t, h)

	_, switched, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "resume-on-pick"},
		ports.ChatUserMessage{Text: "Carry on with the request above.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume-1"})
	if err != nil || !switched {
		t.Fatalf("switch and send behind a held queue = switched %v, err %v", switched, err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
	// The new agent gets the held message first, then the one sent with the switch once that
	// turn completes: the queue keeps its order.
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	awaitTexts := func(n int) []string {
		var got []string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if got = claude.sentTexts(); len(got) >= n {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		return got
	}
	assertQueuedThenSent(t, awaitTexts(1), "Carry on with the request above.")
}

func TestSwitchAndSendAContinuationRefusesAfterAUsageLimit(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	holdQueueBehindUsageLimit(t, h)

	_, _, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "continue-on-pick"},
		ports.ChatUserMessage{Text: "Continue from where you stopped.", Origin: domain.MessageOriginHuman, Continuation: true, ClientMessageID: "continue-1"})
	if !errors.Is(err, chatsvc.ErrContinuationUnavailable) {
		t.Fatalf("continuation after a usage limit = %v, want ErrContinuationUnavailable", err)
	}
}

// Resume on a picked agent must hand over the request that hit the limit. A failed turn
// is not a finished exchange, so the note's turns leave it out, and the message sent
// with the switch only says "carry on". With an earlier task that did finish and a
// follow-up queued behind the failure, neither can stand in for it: the new agent must
// read the failed request itself, and the follow-up still goes ahead of Resume.
func TestResumeOnAnotherAgentHandsOverTheRequestThatHitTheLimit(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	finishEarlierTurn(t, h, "write the README", "provider-turn-1")
	limited := holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-2", "migrate the billing tables")

	_, switched, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "resume-handoff", ResumeTurnID: limited},
		ports.ChatUserMessage{Text: "Carry on with the unfinished request.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume-handoff-1"})
	if err != nil || !switched {
		t.Fatalf("resume on the picked agent = switched %v, err %v", switched, err)
	}

	note := lastStart(driver).SystemPrompt
	_, unfinished, found := strings.Cut(note, "## Unfinished request")
	if !found || !strings.Contains(unfinished, "migrate the billing tables") {
		t.Fatalf("the target's note does not hand over the request that hit the limit:\n%s", note)
	}
	// The earlier task that did finish stays a handled turn. The failed request is in the
	// note's turns too, since stopped and failed turns are kept, but marked as unfinished,
	// not mistaken for a handled one.
	turns, _, _ := strings.Cut(note, "## Unfinished request")
	if !strings.Contains(turns, "## Previous turns, oldest first\n\nUser:\nwrite the README\nAssistant:") ||
		!strings.Contains(turns, "## Latest turn\nUser:\nmigrate the billing tables\nAssistant (stopped before finishing") {
		t.Fatalf("the note's turns must show the finished task as handled and the failed one as unfinished, got:\n%s", turns)
	}
	if strings.Contains(note, "queued behind it") {
		t.Fatalf("the queued follow-up is delivered as a message, not written into the note:\n%s", note)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID); err != nil ||
		!strings.Contains(snapshot.ActiveBranch.HandoffNote, "migrate the billing tables") {
		t.Fatalf("the stored branch note lost the unfinished request, which a restart would then forget: %q, %v", snapshot.ActiveBranch.HandoffNote, err)
	}

	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	awaitTexts := func(n int) []string {
		var got []string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if got = claude.sentTexts(); len(got) >= n {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		return got
	}
	assertQueuedThenSent(t, awaitTexts(1), "Carry on with the unfinished request.")
}

// The chat's first request is the one that hits the limit, so no turn has finished. Such a
// chat is not an untouched one: the switch is not silent, and the new agent is still handed
// the request it is asked to resume.
func TestResumeOnAnotherAgentHandsOverAFirstRequestThatHitTheLimit(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	limited := holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-1", "migrate the billing tables")

	_, switched, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "resume-first-request", ResumeTurnID: limited},
		ports.ChatUserMessage{Text: "Carry on with the unfinished request.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume-first-1"})
	if err != nil || !switched {
		t.Fatalf("resume of a first request = switched %v, err %v", switched, err)
	}
	note := lastStart(driver).SystemPrompt
	_, unfinished, found := strings.Cut(note, "## Unfinished request")
	if !found || !strings.Contains(unfinished, "migrate the billing tables") ||
		!strings.Contains(note, "## Latest turn\nUser:\nmigrate the billing tables\nAssistant (stopped before finishing") ||
		strings.Contains(note, "## Previous turns") {
		t.Fatalf("the note must carry the first request alone, marked unfinished:\n%s", note)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	marked := false
	for _, activity := range snapshot.Activities {
		marked = marked || activity.RequestID == "resume-first-request" && strings.Contains(activity.Summary, "Switched provider")
	}
	if !marked {
		t.Fatalf("a chat with a failed first request switched silently; activities: %+v", snapshot.Activities)
	}
}

func TestResumeOnAnotherAgentReplaysSavedRequest(t *testing.T) {
	const middle = "unique requirement: keep the billing schema backward compatible"
	image := ports.ChatContent{Type: "image", Data: "aGk=", MIMEType: "image/png"}
	for _, tc := range []struct {
		name    string
		text    string
		content []ports.ChatContent
	}{
		{name: "image only", content: []ports.ChatContent{image}},
		{name: "long text", text: strings.Repeat("a", 3000) + middle + strings.Repeat("b", 3000)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, _, driver := newEditHarness(t, false, ports.ChatCapabilityImages)
			ctx := context.Background()
			limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text: tc.text, Content: tc.content, Origin: domain.MessageOriginHuman,
			})
			if err != nil {
				t.Fatal(err)
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: limited.ProviderTurnID},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: limited.ProviderTurnID,
					TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
			failedTurnSnapshot(t, h, limited.ID)

			request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited.ID, IdempotencyKey: "replay-switch"}
			message := ports.ChatUserMessage{Text: "Carry on with the unfinished request.", Origin: domain.MessageOriginHuman, ClientMessageID: "replay-resume"}
			if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || !switched {
				t.Fatalf("resume = switched %v, %v", switched, err)
			}
			driver.mu.Lock()
			target := driver.fresh
			driver.mu.Unlock()
			sent := target.sentMessages()
			if len(sent) != 1 {
				t.Fatalf("target received %d messages, want one", len(sent))
			}
			if tc.text != "" && !strings.Contains(sent[0].Text, tc.text) {
				t.Fatalf("target did not receive the full request, including its middle requirement: %q", sent[0].Text)
			}
			if len(tc.content) > 0 && !slices.ContainsFunc(sent[0].Content, func(block ports.ChatContent) bool {
				return block.Type == image.Type && block.Data == image.Data && block.MIMEType == image.MIMEType
			}) {
				t.Fatalf("target did not receive the saved image: %+v", sent[0].Content)
			}
			if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || !switched {
				t.Fatalf("duplicate resume = switched %v, %v", switched, err)
			}
			if got := len(target.sentMessages()); got != 1 {
				t.Fatalf("duplicate resume delivered %d messages, want one", got)
			}
		})
	}
}

func TestResumeOnAnotherAgentRefusesUnsupportedImageBeforeSwitch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityImages] = true
	h.conv.setCapabilities(caps)
	limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Origin:  domain.MessageOriginHuman,
		Content: []ports.ChatContent{{Type: "image", Data: "aGk=", MIMEType: "image/png"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: limited.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: limited.ProviderTurnID,
			TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	failedTurnSnapshot(t, h, limited.ID)
	_, switched, err := switchAndSend(ctx, h, testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited.ID},
		ports.ChatUserMessage{Text: "Carry on.", ClientMessageID: "unsupported-image"})
	var refusal *domain.ProviderSwitchError
	if switched || !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnsupported || !strings.Contains(err.Error(), "image attachments are unsupported") {
		t.Fatalf("unsupported image resume = switched %v, %v; want explicit refusal", switched, err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v, found %v, %v; want source unchanged", record, found, err)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	driver.mu.Unlock()
	if starts != 1 {
		t.Fatalf("started %d agents, want only the original source", starts)
	}
}

// A switch that does not resume anything adds no "Unfinished request" section; the failed
// turn is in the note only as an unfinished turn, as upstream keeps stopped turns.
func TestPlainProviderSwitchAddsNoUnfinishedRequestSection(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	finishEarlierTurn(t, h, "write the README", "provider-turn-1")
	holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-2", "migrate the billing tables")

	if err := h.svc.SwitchProvider(context.Background(), testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "plain-after-limit",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	note := lastStart(driver).SystemPrompt
	// The failed turn is kept in the turns, marked unfinished; only a Resume that names it
	// adds the "Unfinished request" section.
	if strings.Contains(note, "Unfinished request") ||
		!strings.Contains(note, "User:\nmigrate the billing tables\nAssistant (stopped before finishing") {
		t.Fatalf("a switch that resumes nothing must keep the failed turn as an unfinished turn and add no section:\n%s", note)
	}
	if !strings.Contains(note, "Requests in it were already handled; do not carry them out again.") {
		t.Fatalf("the note lost its rule that its requests are done:\n%s", note)
	}
}

// limitedChatWithQueue is a chat whose request, stopped at its usage limit, has a
// message from origin queued behind it. With unsent, an earlier resume saved the
// request's retry and could not send it.
func limitedChatWithQueue(t *testing.T, origin domain.MessageOrigin, unsent bool) (*harness, *undispatchedStore, *editDriverState, string) {
	t.Helper()
	var broken *undispatchedStore
	h, _, driver := newEditHarnessWithStore(t, false, func(st *store.Store) chatsvc.Store {
		broken = &undispatchedStore{Store: st}
		return broken
	})
	ctx := t.Context()
	limited, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "stopped request", Origin: domain.MessageOriginAutomation, ClientMessageID: "stopped"})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: limited.ProviderTurnID})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued note", Origin: origin, ClientMessageID: "note"}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: limited.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	failedTurnSnapshot(t, h, limited.ID)
	if unsent {
		broken.fail.Store(true)
		if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); !errors.Is(err, chatsvc.ErrResumeQueued) {
			t.Fatalf("resume that cannot be sent = %v", err)
		}
		broken.fail.Store(false)
	}
	return h, broken, driver, limited.ID
}

func (s *editDriverState) switchTarget() *fakeConversation {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fresh
}

func (s *editDriverState) starts() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.startCalls
}

// shownOrder is the chat's prompts in the order the client draws them.
func shownOrder(t *testing.T, h *harness) []string {
	t.Helper()
	snapshot := loadTestSnapshot(t, h)
	type row struct {
		text string
		at   float64
	}
	var rows []row
	for _, message := range snapshot.Messages {
		at := float64(message.Sequence)
		for _, turn := range snapshot.Turns {
			if turn.ID == message.TurnID && turn.ReleasedRank > 0 {
				at = float64(turn.ReleasedAfterSequence) + float64(turn.ReleasedRank)/float64(turn.ReleasedRank+1)
			}
		}
		rows = append(rows, row{message.Text, at})
	}
	slices.SortStableFunc(rows, func(a, b row) int { return cmp.Compare(a.at, b.at) })
	texts := make([]string, 0, len(rows))
	for _, row := range rows {
		texts = append(texts, row.text)
	}
	return texts
}

func TestResumeOnAnotherAgentSendsTheRequestOnceAndFirst(t *testing.T) {
	for _, origin := range []domain.MessageOrigin{domain.MessageOriginHuman, domain.MessageOriginAutomation} {
		for _, unsent := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s queue, earlier resume unsent %v", origin, unsent), func(t *testing.T) {
				h, _, driver, limited := limitedChatWithQueue(t, origin, unsent)
				ctx := t.Context()
				request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "first", ResumeTurnID: limited}
				result, err := h.svc.ResumeOnAgent(ctx, testSession, request)
				if err != nil || !result.Switched || result.State == nil || result.State.Harness != domain.HarnessClaudeCode {
					t.Fatalf("resume on another agent = %+v, %v", result, err)
				}
				target := driver.switchTarget()
				if got := target.sentTexts(); len(got) != 1 || strings.Count(got[0], "stopped request") != 1 || strings.Contains(got[0], "queued note") {
					t.Fatalf("the new agent received %q, want the stopped request alone, once", got)
				}

				for name, again := range map[string]func() error{
					"on the new agent": func() error {
						_, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{})
						return err
					},
					"on a third agent": func() error {
						request.TargetHarness = domain.HarnessOpenCode
						_, err := h.svc.ResumeOnAgent(ctx, testSession, request)
						return err
					},
				} {
					if err := again(); !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
						t.Fatalf("resume again %s = %v, want it refused", name, err)
					}
				}

				completeFakeProviderTurn(target, result.Turn.ProviderTurnID)
				got := awaitSentTexts(target, 2)
				if len(got) != 2 || !strings.Contains(got[1], "queued note") || strings.Contains(got[1], "stopped request") {
					t.Fatalf("the new agent received %q, want the queued message next, on its own", got)
				}
				shown := shownOrder(t, h)
				if len(shown) != 3 || shown[0] != "stopped request" || shown[2] != "queued note" {
					t.Fatalf("the chat shows %q, want the resumed request before the queued message", shown)
				}
			})
		}
	}
}

func TestResumeOnAnotherAgentThatIsNotDelivered(t *testing.T) {
	restart := func(t *testing.T, h *harness) (*chatsvc.Service, *fakeConversation) {
		if err := h.st.SettleOrphanedTurns(t.Context(), testSession, h.ctrl.ConversationID(), h.now()); err != nil {
			t.Fatal(err)
		}
		conv := newFakeConversation()
		conv.providerConversationID = "thread-fresh"
		conv.turnSeq = 500
		restarted := newRestartedEditService(t, h, fakeDriver{conv: conv}, "undelivered-resume")
		if _, err := restarted.Start(t.Context(), chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
			Harness: domain.HarnessClaudeCode, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-fresh",
		}); err != nil {
			t.Fatal(err)
		}
		return restarted, conv
	}
	for _, tc := range []struct {
		name             string
		unclear, restart bool
	}{
		{"not sent", false, false},
		{"not sent, then a restart", false, true},
		{"unclear", true, false},
		{"unclear, then a restart", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, broken, driver, limited := limitedChatWithQueue(t, domain.MessageOriginHuman, false)
			ctx := t.Context()
			broken.fail.Store(!tc.unclear)
			broken.failBind.Store(tc.unclear)
			result, err := h.svc.ResumeOnAgent(ctx, testSession, domain.ProviderSwitchRequest{
				TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "first", ResumeTurnID: limited,
			})
			if err == nil || !result.Switched || errors.Is(err, chatsvc.ErrResumeQueued) == tc.unclear {
				t.Fatalf("undelivered resume = switched %v, %v", result.Switched, err)
			}
			broken.fail.Store(false)
			broken.failBind.Store(false)

			svc, agent, sent := h.svc, driver.switchTarget(), 0
			if tc.unclear {
				sent = 1
			}
			if got := agent.sentTexts(); len(got) != sent {
				t.Fatalf("the new agent received %q, want %d inputs", got, sent)
			}
			if tc.restart {
				svc, agent = restart(t, h)
				sent = 0
			}
			if err := svc.DrainQueued(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			if got := agent.sentTexts(); !tc.unclear && len(got) != 0 {
				t.Fatalf("the queue ran ahead of the unsent request: %q", got)
			}
			_, err = svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{})
			if tc.unclear {
				if !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) || slices.ContainsFunc(agent.sentTexts()[sent:], func(text string) bool { return strings.Contains(text, "stopped request") }) {
					t.Fatalf("resume after an unclear delivery = %v, agent received %q", err, agent.sentTexts())
				}
				return
			}
			if got := agent.sentTexts(); err != nil || len(got) != 1 || strings.Count(got[0], "stopped request") != 1 || strings.Contains(got[0], "queued note") {
				t.Fatalf("resume of the unsent request = %v, agent received %q", err, got)
			}
		})
	}
}

func TestARefusedResumeOnAnotherAgentKeepsTheRequestHeld(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop func(*testing.T, *harness, *editDriverState)
	}{
		{"an approval waits", func(t *testing.T, h *harness, _ *editDriverState) {
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalRequested, RequestID: "approve-1", Summary: "run the migration"})
			h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
				return slices.ContainsFunc(snapshot.Activities, func(activity domain.ConversationActivity) bool {
					return activity.RequestID == "approve-1" && activity.Status == domain.ActivityStatusPending
				})
			})
		}},
		{"the new agent is signed out", func(_ *testing.T, _ *harness, driver *editDriverState) {
			driver.startErr = ports.ErrChatAuthRequired
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, _, driver, limited := limitedChatWithQueue(t, domain.MessageOriginAutomation, false)
			ctx := t.Context()
			tc.stop(t, h, driver)
			result, err := h.svc.ResumeOnAgent(ctx, testSession, domain.ProviderSwitchRequest{
				TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "refused", ResumeTurnID: limited,
			})
			if err == nil || result.Switched {
				t.Fatalf("resume = switched %v, %v; want it refused", result.Switched, err)
			}
			record, found, err := h.st.GetSession(ctx, testSession)
			if err != nil || !found || record.Harness != domain.HarnessCodex {
				t.Fatalf("session = %s, %v; want it left on Codex", record.Harness, err)
			}
			if turn, err := h.svc.UsageLimitedTurn(ctx, testSession); err != nil || turn.ID != limited {
				t.Fatalf("held request = %q, %v", turn.ID, err)
			}
			if pending, err := h.svc.ResumePending(ctx, testSession, limited); err != nil || !pending || queuedTurns(t, h) != 1 {
				t.Fatalf("pending = %v, %d queued, %v", pending, queuedTurns(t, h), err)
			}
			if tc.name == "an approval waits" {
				if open, err := h.st.HasPendingConversationInteractions(ctx, h.ctrl.ConversationID()); err != nil || !open {
					t.Fatalf("the approval is still open = %v, %v", open, err)
				}
			}
		})
	}
}

func TestAResumeOnAnotherAgentThatStopsAgainRunsOnceMore(t *testing.T) {
	h, _, driver, limited := limitedChatWithQueue(t, domain.MessageOriginAutomation, false)
	ctx := t.Context()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAcceptEdits}); err != nil {
		t.Fatal(err)
	}
	held := limited
	for i, agent := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessOpenCode} {
		result, err := h.svc.ResumeOnAgent(ctx, testSession, domain.ProviderSwitchRequest{
			TargetHarness: agent, IdempotencyKey: string(agent), ResumeTurnID: held,
		})
		if err != nil {
			t.Fatal(err)
		}
		target := driver.switchTarget()
		if mode := lastStart(driver).Permissions; mode != ports.PermissionModeAcceptEdits {
			t.Fatalf("%s started in %q, want the chat's own approval mode", agent, mode)
		}
		// The old agent's failure is reported again, late.
		if err := h.st.SettleTurn(ctx, h.ctrl.ConversationID(), "provider-turn-1", domain.TurnStateFailed, timedUsageLimit, h.now()); err != nil {
			t.Fatal(err)
		}
		if turn, err := h.st.TurnByID(ctx, result.Turn.ID); err != nil || turn.State != domain.TurnStateRunning || turn.RetryOfTurnID != held {
			t.Fatalf("resumed turn after a late failure = %+v, %v", turn, err)
		}
		if got := target.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "stopped request") || strings.Contains(got[0], "queued note") {
			t.Fatalf("%s received %q", agent, got)
		}
		if i > 0 {
			return
		}
		target.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: result.Turn.ProviderTurnID},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: result.Turn.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
		failedTurnSnapshot(t, h, result.Turn.ID)
		held = result.Turn.ID
	}
}

func TestResumeOnAnotherAgentLeavesASavedRetryAlone(t *testing.T) {
	onCodex := func(t *testing.T, h *harness, driver *editDriverState) {
		t.Helper()
		record, found, err := h.st.GetSession(t.Context(), testSession)
		if err != nil || !found || record.Harness != domain.HarnessCodex || driver.starts() != 1 {
			t.Fatalf("a refused resume moved the chat: %s, %d starts, %v", record.Harness, driver.starts(), err)
		}
	}
	t.Run("a cancelled one refuses the switch", func(t *testing.T) {
		h, broken, driver, limited := limitedChatWithQueue(t, domain.MessageOriginHuman, true)
		retryID, _, err := broken.RetryTurnIDForSource(t.Context(), h.ctrl.ConversationID(), limited)
		if err != nil {
			t.Fatal(err)
		}
		if err := h.svc.CancelQueuedTurn(t.Context(), testSession, retryID); err != nil {
			t.Fatal(err)
		}
		if _, err := h.svc.ResumeOnAgent(t.Context(), testSession, domain.ProviderSwitchRequest{
			TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited,
		}); !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
			t.Fatalf("resume after its retry was cancelled = %v", err)
		}
		onCodex(t, h, driver)
	})
	t.Run("a queued one is not sent beside the app's own message", func(t *testing.T) {
		h, _, driver, limited := limitedChatWithQueue(t, domain.MessageOriginHuman, true)
		request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "app", ResumeTurnID: limited}
		if _, err := h.svc.SwitchProviderAndSend(t.Context(), testSession, request, ports.ChatUserMessage{
			Text: "carry on", Origin: domain.MessageOriginHuman, ClientMessageID: "app",
		}); !errors.Is(err, chatsvc.ErrResumeQueued) {
			t.Fatalf("switch and send beside a queued retry = %v", err)
		}
		onCodex(t, h, driver)
		request.ResumeTurnID = ""
		if err := errors.Join(h.svc.SwitchProvider(t.Context(), testSession, request), h.svc.DrainQueued(t.Context(), testSession)); err != nil {
			t.Fatal(err)
		}
		target := driver.switchTarget()
		awaitSentTexts(target, 1)
		running, err := h.st.ListVisibleRunningTurnProviderIDs(t.Context(), h.ctrl.ConversationID())
		if err != nil || len(running) != 1 {
			t.Fatalf("running turns = %v, %v", running, err)
		}
		completeFakeProviderTurn(target, running[0])
		if got := awaitSentTexts(target, 2); len(got) != 2 || strings.Count(strings.Join(got, "\n"), "stopped request") != 1 {
			t.Fatalf("the new agent received %q, want the stopped request once", got)
		}
	})
}

// Resume names the turn it resumes. When that is no longer the chat's latest, the
// switch refuses before anything stops, as the Resume button is no longer offered.
func TestResumeOnAnotherAgentRefusesATurnThatIsNotTheLimitedOne(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	finished := finishEarlierTurn(t, h, "write the README", "provider-turn-1")
	holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-2", "migrate the billing tables")
	startsBefore := func() int { driver.mu.Lock(); defer driver.mu.Unlock(); return driver.startCalls }
	before := startsBefore()

	for name, turnID := range map[string]string{"an unknown turn": "no-such-turn", "a finished turn": finished} {
		_, _, err := switchAndSend(ctx, h, testSession,
			domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "stale-" + turnID, ResumeTurnID: turnID},
			ports.ChatUserMessage{Text: "Carry on.", Origin: domain.MessageOriginHuman, ClientMessageID: "stale-" + turnID})
		var refusal *domain.ProviderSwitchError
		if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnsupported {
			t.Fatalf("resuming %s = %v, want an unsupported refusal", name, err)
		}
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it left on Codex", record, found, err)
	}
	if after := startsBefore(); after != before {
		t.Fatalf("a refused resume started %d agents", after-before)
	}
	if queued := queuedTurns(t, h); queued != 1 {
		t.Fatalf("queued turns after the refusals = %d, want the held message kept", queued)
	}
}

// An edit moves the chat to a new branch of the same agent. A held message would be left
// off that branch, so an edit stays refused while anything is queued, as before a switch
// could carry a held queue over.
func TestEditRefusesAChatWhoseQueueIsHeldByAFailedTurn(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	first := finishEarlierTurn(t, h, "write the README", "provider-turn-1")
	holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-2", "migrate the billing tables")
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	activeBefore := conversation.ActiveBranchID

	_, err = h.svc.EditMessage(ctx, testSession, first, ports.ChatUserMessage{
		Text: "write the README, shorter", ClientMessageID: "edit-held", Origin: domain.MessageOriginHuman,
	})
	if !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("edit with a held message = %v, want ErrTurnRunning", err)
	}
	after, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if after.ActiveBranchID != activeBefore {
		t.Fatalf("the refused edit switched the active branch from %q to %q", activeBefore, after.ActiveBranchID)
	}
	if queued := queuedTurns(t, h); queued != 1 {
		t.Fatalf("queued turns after the refused edit = %d, want the held message still visible", queued)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	driver.mu.Unlock()
	if starts != 1 {
		t.Fatalf("a refused edit started %d agents, want only the first", starts)
	}
}

// Branch activation leaves the chat's current branch the same way an edit does.
func TestActivateBranchRefusesAChatWhoseQueueIsHeldByAFailedTurn(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	first := finishEarlierTurn(t, h, "write the README", "provider-turn-1")
	edited, err := h.svc.EditMessage(ctx, testSession, first, ports.ChatUserMessage{
		Text: "write the README, shorter", ClientMessageID: "edit-for-branch", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("EditMessage: %v", err)
	}
	driver.mu.Lock()
	edit := driver.fresh
	driver.mu.Unlock()
	edit.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-101"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-101", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		for _, turn := range snapshot.Turns {
			if turn.ID == edited.Turn.ID {
				return turn.State.Terminal()
			}
		}
		return false
	})
	holdQueueBehindUsageLimitOn(t, h, edit, "provider-turn-102", "migrate the billing tables")
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	activeBefore := conversation.ActiveBranchID

	if _, err := h.svc.ActivateBranch(ctx, testSession, edited.SourceBranchID); !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("branch activation with a held message = %v, want ErrTurnRunning", err)
	}
	after, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if after.ActiveBranchID != activeBefore {
		t.Fatalf("the refused activation switched the active branch from %q to %q", activeBefore, after.ActiveBranchID)
	}
	if queued := queuedTurns(t, h); queued != 1 {
		t.Fatalf("queued turns after the refused activation = %d, want the held message still visible", queued)
	}
}

// A switch carries queued messages over only when a queue hold explains them. Messages
// waiting with nothing holding them are work the stopped agent would still do.
// Queued messages behind a turn that completed are work the source agent is about
// to run: nothing holds them, neither the stored usage-limit hold nor a failed
// latest turn. A plain switch must refuse rather than carry them away.
func TestProviderSwitchRefusesQueuedMessagesNoQueueHoldExplains(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	limited := holdQueueBehindUsageLimitOn(t, h, h.conv, "provider-turn-1", "long task")
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.ReleaseConversationQueue(ctx, conversation.ID); err != nil {
		t.Fatalf("release the queue hold: %v", err)
	}
	if err := h.st.SettleTurnByID(ctx, limited, domain.TurnStateCompleted, "", h.now()); err != nil {
		t.Fatalf("settle the latest turn as completed: %v", err)
	}

	err = h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "unheld-queue",
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy || !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("switch with queued messages and no hold = %v, want a busy refusal", err)
	}
	// ErrTurnRunning's own text is about rollbacks; the user asked for a switch.
	if strings.Contains(refusal.Detail, "roll back") {
		t.Fatalf("busy switch refusal reads %q, want it to talk about the switch", refusal.Detail)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it left on Codex", record, found, err)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	driver.mu.Unlock()
	if starts != 1 || queuedTurns(t, h) != 1 {
		t.Fatalf("refused switch left %d agents started and %d queued, want 1 and 1", starts, queuedTurns(t, h))
	}
}

// A message sent to another agent while the current one works queues with its
// switch. The message queued ahead of it still runs on the current agent; the
// chat moves when the message's own turn comes, and it runs on the new agent.
func TestSwitchAndSendWhileTheAgentWorksSwitchesWhenTheMessagesTurnComes(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued for Codex", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "pick-while-working"}
	message := ports.ChatUserMessage{Text: "over to Claude", Origin: domain.MessageOriginHuman, ClientMessageID: "for-claude"}
	var refusal *domain.ProviderSwitchError
	if _, _, err := switchAndSend(ctx, h, testSession, request, message); !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("switch and send while working = %v, want a busy refusal unless the message may queue", err)
	}
	request.QueueWhenBusy = true
	turn, switched, err := switchAndSend(ctx, h, testSession, request, message)
	if err != nil || switched || turn.State != domain.TurnStateQueued {
		t.Fatalf("switch and send while working = turn %+v, switched %v, err %v, want the message queued and no switch yet", turn, switched, err)
	}
	// Its retry, as after a lost answer, finds the switch not made either.
	if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || switched {
		t.Fatalf("retry while queued = switched %v, err %v, want the message still queued and no switch yet", switched, err)
	}
	// A message then sent to the agent still running would follow the queue to
	// Claude, so it queues with the switch back.
	back := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, IdempotencyKey: "back-to-codex", QueueWhenBusy: true}
	backMessage := ports.ChatUserMessage{Text: "back to Codex", Origin: domain.MessageOriginHuman, ClientMessageID: "for-codex"}
	if turn, switched, err := switchAndSend(ctx, h, testSession, back, backMessage); err != nil || switched || turn.State != domain.TurnStateQueued {
		t.Fatalf("send to the running agent behind a queued switch = turn %+v, switched %v, err %v, want it queued with its own switch", turn, switched, err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	awaitTexts := func(conv *fakeConversation, n int) []string {
		var got []string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if got = conv.sentTexts(); len(got) >= n {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		return got
	}

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	if got := awaitTexts(h.conv, 2); len(got) != 2 || !strings.Contains(got[1], "queued for Codex") {
		t.Fatalf("Codex received %q, want the message queued ahead to run on it", got)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it on Codex while the message ahead runs", record, found, err)
	}

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
	if got := awaitTexts(claude, 1); len(got) != 1 || !strings.Contains(got[0], "over to Claude") {
		t.Fatalf("Claude received %q, want the message sent to it", got)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
	if got := h.conv.sentTexts(); len(got) != 2 {
		t.Fatalf("Codex received %q, want nothing after the two messages meant for it", got)
	}
}

func TestInterruptReleasesQueuedAgentSwitch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	running, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["long task"] == domain.TurnStateRunning
	})
	_, err = h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first follow-up", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "pick-claude", QueueWhenBusy: true}
	message := ports.ChatUserMessage{Text: "over to Claude", Origin: domain.MessageOriginHuman, ClientMessageID: "for-claude"}
	turn, switched, err := switchAndSend(ctx, h, testSession, request, message)
	if err != nil || switched || turn.State != domain.TurnStateQueued {
		t.Fatalf("queued switch = %+v, switched %v, err %v", turn, switched, err)
	}
	request.Model = "claude-target-model"
	request.IdempotencyKey = "latest-pick"
	if _, err := h.svc.SwitchProviderReport(ctx, testSession, request); err != nil {
		t.Fatal(err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	err = h.svc.InterruptTurnWithCleanup(ctx, testSession, running.ID, func() error {
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateInterrupted})
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return h.ctrl.QueuedSwitchDeferred() })
		if err := h.ctrl.BeginIdleProviderSwitchHandoff(ctx, ""); !errors.Is(err, chatsvc.ErrTurnRunning) {
			t.Fatalf("direct switch during cleanup = %v, want ErrTurnRunning", err)
		}
		if got := claude.sentTexts(); len(got) != 0 {
			t.Fatalf("Claude received %q during the previous turn's cleanup", got)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(claude.sentTexts()) > 0 })
	active, err := h.svc.Controller(testSession)
	if err != nil || active.Settings().Model != request.Model {
		t.Fatalf("expected queued messages to follow the latest composer model %q, err %v", request.Model, err)
	}
	if got := claude.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "first follow-up") || strings.Index(got[0], "first follow-up") >= strings.Index(got[0], message.Text) {
		t.Fatalf("Claude received %q, want both waiting messages in order", got)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("Codex received %q, want only the original task", got)
	}
}

// Send now on a held message for another agent starts its switch, which runs on its
// own. The message is still queued when the request returns, and that is not a failure.
func TestPromoteQueuedTurnAcceptsAMessageThatWaitsForItsAgentSwitch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["long task"] == domain.TurnStateRunning
	})
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "pick-claude", QueueWhenBusy: true}
	message := ports.ChatUserMessage{Text: "over to Claude", Origin: domain.MessageOriginHuman, ClientMessageID: "for-claude"}
	queued, switched, err := switchAndSend(ctx, h, testSession, request, message)
	if err != nil || switched || queued.State != domain.TurnStateQueued {
		t.Fatalf("queued switch = %+v, switched %v, err %v", queued, switched, err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["long task"] == domain.TurnStateFailed
	})
	assertTurnStaysQueued(t, h, "over to Claude")

	// The switch waits for its lock, so the request always returns before it runs.
	release, err := h.svc.HoldProviderSwitch(testSession)
	if err != nil {
		t.Fatal(err)
	}
	result, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
	if err != nil {
		release()
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if result.SourceTurnID != queued.ID || result.ProviderTurnID != "" {
		t.Errorf("result = %+v, want the message accepted and not yet sent", result)
	}
	if got := claude.sentTexts(); len(got) != 0 {
		t.Errorf("Claude received %q before the switch ran", got)
	}
	release()

	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(claude.sentTexts()) > 0 })
	time.Sleep(100 * time.Millisecond)
	if got := claude.sentTexts(); len(got) != 1 || !strings.Contains(got[0], message.Text) {
		t.Fatalf("Claude received %q, want the message once", got)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("Codex received %q, want only the failed task", got)
	}
}

// A Codex child that outlives its parent holds the switch off, and its completion
// releases nothing: the switch has to be asked for again then, or the message sent
// to the other agent waits for the next message.
func TestQueuedSwitchRunsWhenTheLastChildTurnEnds(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	startChildThatOutlivesItsParent(t, h)
	h.advance(time.Minute)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1"})
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "pick-with-a-child", QueueWhenBusy: true}
	message := ports.ChatUserMessage{Text: "over to Claude", Origin: domain.MessageOriginHuman, ClientMessageID: "for-claude"}
	if turn, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || switched || turn.State != domain.TurnStateQueued {
		t.Fatalf("switch and send while working = turn %+v, switched %v, err %v, want the message queued and no switch yet", turn, switched, err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", ProviderConversationID: "thread-1", TurnState: domain.TurnStateCompleted})
	awaitControllerReady(t, h)
	// Time for the switch to be refused, so the child's end is what moves the chat.
	time.Sleep(200 * time.Millisecond)
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessCodex {
		t.Fatalf("session = %+v found=%v err=%v, want it on Codex while the child still runs", record, found, err)
	}

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-child-1", ProviderConversationID: "child-thread-1", TurnState: domain.TurnStateCompleted})
	var got []string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got = claude.sentTexts(); len(got) > 0 {
			break
		}
	}
	if len(got) != 1 || !strings.Contains(got[0], "over to Claude") {
		t.Fatalf("Claude received %q, want the message sent to it once the child ended", got)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
}

func TestForcedProviderSwitchStopsTheRunningTurnAndQueue(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		states := map[domain.TurnState]int{}
		for _, turn := range snapshot.Turns {
			states[turn.State]++
		}
		return states[domain.TurnStateRunning] == 1 && states[domain.TurnStateQueued] == 1
	})

	var refusal *domain.ProviderSwitchError
	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "plain"})
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("plain switch = %v, want a busy refusal", err)
	}
	result, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "forced", Force: true,
	})
	if err != nil {
		t.Fatalf("forced switch: %v", err)
	}
	if !result.StoppedTurn || result.CancelledQueued != 1 {
		t.Fatalf("result = %+v, want the running turn stopped and one queued message cancelled", result)
	}

	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it on Claude", record, found, err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("read conversation: %v", err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	for _, turn := range snapshot.Turns {
		if turn.State != domain.TurnStateInterrupted {
			t.Fatalf("turn %s is %s after a forced switch, want interrupted", turn.ID, turn.State)
		}
	}
}

func TestProviderSwitchNamesAPendingApprovalOverAWorkingTurn(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "run a command", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventApprovalRequested, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "approval-item", RequestID: "approval-1",
			ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusPending, Summary: "Approve",
		},
	)
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		for _, activity := range snapshot.Activities {
			if activity.RequestID == "approval-1" {
				return true
			}
		}
		return false
	})
	var refusal *domain.ProviderSwitchError
	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "plain"})
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalPendingInteraction {
		t.Fatalf("switch = %v, want a pending-interaction refusal", err)
	}
}

func TestForcedProviderSwitchStopsASendStuckInTheProvider(t *testing.T) {
	t.Run("switch", func(t *testing.T) { checkForcedHandoff(t, domain.HarnessClaudeCode, false) })
	t.Run("reset", func(t *testing.T) { checkForcedHandoff(t, domain.HarnessCodex, true) })
}

func checkForcedHandoff(t *testing.T, target domain.AgentHarness, reset bool) {
	restoreLimit := chatsvc.SetForcedHandoffInterruptLimit(50 * time.Millisecond)
	t.Cleanup(restoreLimit)
	h, _, _ := newEditHarness(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	h.conv.mu.Lock()
	h.conv.closeStarted = make(chan struct{})
	released := h.conv.closeStarted
	h.conv.onSend = func(string) { <-released }
	h.conv.onClose = restoreLimit
	h.conv.mu.Unlock()
	sent := make(chan error, 1)
	go func() {
		_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "never acknowledged", Origin: domain.MessageOriginHuman})
		sent <- err
	}()
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool { return len(snapshot.Turns) == 1 })

	done := make(chan error, 1)
	go func() {
		done <- h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
			TargetHarness: target, IdempotencyKey: "forced", Force: true, ResetContext: reset,
		})
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("forced switch: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("forced switch waited on the stuck send")
	}
	<-sent
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness != target {
		t.Fatalf("session = %+v found=%v err=%v, want %s", record, found, err, target)
	}
}

func TestFailedForcedSwitchBringsTheStoppedSourceBack(t *testing.T) {
	t.Cleanup(chatsvc.SetForcedHandoffInterruptLimit(50 * time.Millisecond))
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	stuck := make(chan struct{})
	t.Cleanup(func() { close(stuck) })
	h.conv.mu.Lock()
	h.conv.onSend = func(string) { <-stuck }
	h.conv.mu.Unlock()
	go func() {
		_, _ = h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "never released", Origin: domain.MessageOriginHuman})
	}()
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool { return len(snapshot.Turns) == 1 })
	startsBefore := len(driver.startConfigs) + len(driver.resumeCalls)

	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "forced", Force: true,
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("forced switch = %v, want a busy refusal", err)
	}
	if record, found, err := h.st.GetSession(ctx, testSession); err != nil || !found || record.Harness == domain.HarnessClaudeCode {
		t.Fatalf("session = %+v found=%v err=%v, want it still on the source", record, found, err)
	}
	if got := len(driver.startConfigs) + len(driver.resumeCalls); got == startsBefore {
		t.Fatal("the stopped source was not brought back")
	}
	if !h.svc.HasLiveChatController(testSession) {
		t.Fatalf("the session has no live controller after the failed forced switch: %v", err)
	}
}

func TestProviderSwitchFailureRestoresSourceController(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	reroute := domain.ConversationModelReroute{FromModel: "gpt-selected", ToModel: "gpt-served", At: time.Now().UTC()}
	if err := h.st.RecordModelReroute(ctx, conversation.ID, reroute); err != nil {
		t.Fatal(err)
	}
	before, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeAcceptEdits, Model: "codex-source-model",
	})
	if err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	projectBefore, _, err := h.st.GetProject(ctx, string(testProject))
	if err != nil {
		t.Fatal(err)
	}
	driver.startErr = errProviderSwitchTarget

	request := domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "claude-foreign-model", Effort: "max", IdempotencyKey: "failed-switch",
	}
	err = h.svc.SwitchProvider(ctx, testSession, request)
	if err == nil || !strings.Contains(err.Error(), "start target provider") {
		t.Fatalf("SwitchProvider error = %v, want target-start failure", err)
	}
	if _, err := h.svc.Controller(testSession); err != nil {
		t.Fatalf("source controller was not restored: %v", err)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	got := snapshot.Conversation.Settings
	if got.Model != before.Model || got.ReasoningEffort != before.ReasoningEffort || got.ApprovalMode != domain.PermissionModeAcceptEdits {
		t.Fatalf("settings after a failed switch = %+v, want the source's %+v", got, before)
	}
	if got := snapshot.Conversation.ModelReroute; got == nil || *got != reroute {
		t.Fatalf("model reroute after a failed switch = %+v, want the source's %+v", got, reroute)
	}
	projectAfter, _, err := h.st.GetProject(ctx, string(testProject))
	if err != nil || !reflect.DeepEqual(projectAfter.Config.Orchestrator, projectBefore.Config.Orchestrator) {
		t.Fatalf("failed switch changed orchestrator defaults: before=%+v after=%+v err=%v", projectBefore.Config.Orchestrator, projectAfter.Config.Orchestrator, err)
	}
	// The restored source runs with the mode it had, not the one it was launched with.
	driver.mu.Lock()
	resumed := driver.resumeCalls[len(driver.resumeCalls)-1]
	driver.mu.Unlock()
	if resumed.Permissions != domain.PermissionModeAcceptEdits {
		t.Fatalf("restored source permissions = %q, want accept-edits", resumed.Permissions)
	}
	if controller, err := h.svc.Controller(testSession); err != nil || controller.Settings().ApprovalMode != domain.PermissionModeAcceptEdits {
		t.Fatalf("restored controller settings = %+v, %v; want accept-edits", controller.Settings(), err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, request); err == nil || !strings.Contains(err.Error(), "start target provider") {
		t.Fatalf("replayed failed switch = %v, want target-start failure", err)
	}
	conversation, err = h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	switchActivities := func() []domain.ConversationActivity {
		t.Helper()
		snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
		if err != nil {
			t.Fatal(err)
		}
		var activities []domain.ConversationActivity
		for _, activity := range snapshot.Activities {
			if activity.RequestID == request.IdempotencyKey {
				activities = append(activities, activity)
			}
		}
		return activities
	}
	if activities := switchActivities(); len(activities) != 0 {
		t.Fatalf("failed switch replay recorded activities = %+v, want none", activities)
	}
}

func TestProviderSwitchFromClaudeToCodexClearsPreviousModelReroute(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "opus",
	}); err != nil {
		t.Fatal(err)
	}
	driver.fresh.emit(ports.ChatEvent{
		Kind: ports.ChatEventModelRerouted,
		Reroute: &ports.ChatModelReroute{
			FromModel: "opus", ToModel: "claude-opus-5-5", Reason: "resolved model alias",
		},
	})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return snapshot.Conversation.ModelReroute != nil && countActivities(snapshot, domain.ActivityKindSystem) == 2
	})
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessCodex,
	}); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Harness != domain.HarnessCodex || snapshot.Conversation.Settings.Model != "" {
		t.Fatalf("switched harness = %q, settings = %+v; want Codex on its default model", snapshot.Harness, snapshot.Conversation.Settings)
	}
	if got := snapshot.Conversation.ModelReroute; got != nil {
		t.Fatalf("model reroute after switching to Codex = %+v; want no Claude model override", got)
	}
	foundHistory := false
	for _, activity := range snapshot.Activities {
		if activity.Summary == "Provider answered with claude-opus-5-5 instead of opus" {
			foundHistory = true
		}
	}
	if !foundHistory {
		t.Fatal("switching providers removed the historical model reroute activity")
	}
}

// Codex marks its thread system_error on a failure such as a usage limit. That is
// a fact about the Codex thread, so switching to claude-code must clear it rather
// than leave "the agent's thread hit an internal error" over a working chat, and
// the new agent's controller must not inherit any of it.
func TestProviderSwitchFromCodexToClaudeClearsThreadState(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	archived := true
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventThreadState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusSystemError}},
		ports.ChatEvent{Kind: ports.ChatEventThreadState, ThreadState: &ports.ChatThreadState{Archived: &archived}},
	)
	before := h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		state := snapshot.Conversation.ThreadState
		return state != nil && state.ArchivedAt != nil
	})
	if state := before.Conversation.ThreadState; state.Status != domain.ThreadStatusSystemError ||
		state.Harness != domain.HarnessCodex || state.ProviderConversationID != "thread-1" {
		t.Fatalf("Codex thread state = %+v; want system_error stamped with its harness and thread", state)
	}

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode,
	}); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Harness != domain.HarnessClaudeCode {
		t.Fatalf("switched harness = %q", snapshot.Harness)
	}
	if got := snapshot.Conversation.ThreadState; got != nil {
		t.Fatalf("thread state after switching to claude-code = %+v; want the Codex thread's state cleared", got)
	}

	// The new controller starts from nothing: a report about its own thread does
	// not carry the old thread's archive mark along.
	driver.fresh.emit(ports.ChatEvent{Kind: ports.ChatEventThreadState,
		ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}})
	after := h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return snapshot.Conversation.ThreadState != nil
	})
	if state := after.Conversation.ThreadState; state.Status != domain.ThreadStatusIdle || state.ArchivedAt != nil ||
		state.Harness != domain.HarnessClaudeCode || state.ProviderConversationID != "thread-fresh" {
		t.Fatalf("claude-code thread state = %+v; want only its own idle report", state)
	}
}

func TestProviderSwitchCommitsTheTargetsSettingsAndKeepsItsLaunchWrites(t *testing.T) {
	ctx := context.Background()
	var h *harness
	var driver *editDriverState
	h, _, driver = newEditHarnessWithControllerEnv(t, false, ownerCheckedLaunch(&h))
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAcceptEdits}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	var whileStarting domain.ConversationSettings
	driver.beforeStart = func(ports.ChatStartConfig) {
		conversation, _ := h.st.ConversationForSession(ctx, testSession)
		whileStarting = conversation.Settings
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "claude-target-model",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	// A daemon that dies while the target starts resumes the source with these.
	if whileStarting.Model != "" || whileStarting.ApprovalMode != domain.PermissionModeAcceptEdits {
		t.Fatalf("settings while the target starts = %+v, want the source's", whileStarting)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil || conversation.Settings.Model != "claude-target-model" {
		t.Fatalf("settings after the switch = %+v, %v; want the target's model", conversation.Settings, err)
	}
	record, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || record.Metadata.BrowserCapabilityVerifier != launchVerifier(2) {
		t.Fatalf("browser verifier after the switch = %q, %v; want the target launch's", record.Metadata.BrowserCapabilityVerifier, err)
	}
}

func TestProviderSwitchQueuedBehindAnotherStartsFromItsResult(t *testing.T) {
	ctx := context.Background()
	var h *harness
	var driver *editDriverState
	h, _, driver = newEditHarnessWithControllerEnv(t, false, ownerCheckedLaunch(&h))
	second := make(chan error, 1)
	driver.beforeStart = func(ports.ChatStartConfig) {
		driver.mu.Lock()
		driver.beforeStart = nil
		driver.mu.Unlock()
		go func() {
			second <- h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessOpenCode})
		}()
		time.Sleep(50 * time.Millisecond) // the second switch reaches the lock
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("first SwitchProvider: %v", err)
	}
	if err := <-second; err != nil {
		t.Fatalf("second SwitchProvider: %v", err)
	}
	record, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || record.Harness != domain.HarnessOpenCode {
		t.Fatalf("session after both switches = %q, %v; want opencode", record.Harness, err)
	}
	if _, err := h.svc.Controller(testSession); err != nil {
		t.Fatalf("no controller after both switches: %v", err)
	}
}

func TestProviderSwitchRestoredTargetKeepsItsHandoffNote(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	completeTurn(t, h, "prior context", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	driver.mu.Lock()
	driver.startErr = errProviderSwitchTarget
	driver.resumed[driver.fresh.providerConversationID] = driver.fresh
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessOpenCode}); err == nil {
		t.Fatal("second SwitchProvider succeeded, want the target to fail")
	}
	driver.mu.Lock()
	resumed := driver.resumeCalls[len(driver.resumeCalls)-1]
	driver.mu.Unlock()
	if !strings.Contains(resumed.SystemPrompt, domain.HandoffNotePrefix) {
		t.Fatalf("restored Claude Code system prompt has no handoff note: %q", resumed.SystemPrompt)
	}
}

// ownerCheckedLaunch stands in for the session manager: each launch writes its
// own browser verifier, and only while the session still has the owner the
// launch expects.
func ownerCheckedLaunch(h **harness) func(context.Context, domain.SessionControllerOwner) (map[string]string, error) {
	launches := 0
	return func(ctx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
		launches++
		if *h == nil {
			return map[string]string{}, nil
		}
		applied, err := (*h).st.UpdateBrowserCapabilityVerifier(ctx, testSession, expected, launchVerifier(launches))
		if err != nil {
			return nil, err
		}
		if !applied {
			return nil, errors.New("session controller ownership changed")
		}
		return map[string]string{}, nil
	}
}

func launchVerifier(launch int) string { return fmt.Sprintf("verifier-%d", launch) }

func TestProviderSwitchPublicationFailureRestoresSourceController(t *testing.T) {
	h, _, _ := newEditHarnessWithStore(t, false, func(st *store.Store) chatsvc.Store {
		return failingProviderSwitchStore{Store: st, err: errors.New("commit unavailable")}
	})

	err := h.svc.SwitchProvider(context.Background(), testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode,
	})
	if err == nil || !strings.Contains(err.Error(), "start target provider") {
		t.Fatalf("SwitchProvider error = %v, want publication failure", err)
	}
	if _, err := h.svc.Controller(testSession); err != nil {
		t.Fatalf("source controller was not restored after publication failure: %v", err)
	}
}

type failingProviderSwitchStore struct {
	*store.Store
	err error
}

func (s failingProviderSwitchStore) CommitProviderSwitch(context.Context, domain.SessionRecord, domain.ConversationBranch, string, domain.ConversationSettings, domain.ConversationActivity, domain.ProviderSwitchRequest) error {
	return s.err
}

var errProviderSwitchTarget = ports.ErrChatDriverUnavailable

// lastStart is the newest provider start the driver saw.
func lastStart(driver *editDriverState) ports.ChatStartConfig {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return driver.startConfigs[len(driver.startConfigs)-1]
}

func TestProviderSwitchBackToClaudeOnAutoClearsTheSavedCompactionWindow(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	for _, req := range []domain.ProviderSwitchRequest{
		{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "to-claude", AutoCompactWindow: "1m"},
		{TargetHarness: domain.HarnessOpenCode, IdempotencyKey: "to-opencode"},
		{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "back-on-auto"},
	} {
		if err := h.svc.SwitchProvider(ctx, testSession, req); err != nil {
			t.Fatalf("switch to %s: %v", req.TargetHarness, err)
		}
	}
	if got, ok := lastStart(driver).Env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]; ok {
		t.Fatalf("compaction window after switching back on Auto = %q, want it unset", got)
	}
	if conversation, err := h.st.ConversationForSession(ctx, testSession); err != nil || conversation.Settings.AutoCompactWindow != "" {
		t.Fatalf("saved window = %q, %v; want Auto", conversation.Settings.AutoCompactWindow, err)
	}
}

func TestProviderSwitchToOpenCodeWithAutoCompactOffTurnsItsCompactionOff(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessOpenCodeV2, IdempotencyKey: "to-opencode-off", AutoCompactWindow: domain.AutoCompactOff,
	}); err != nil {
		t.Fatalf("switch to OpenCode: %v", err)
	}
	var config struct {
		Compaction struct {
			Auto *bool `json:"auto"`
		} `json:"compaction"`
	}
	if err := json.Unmarshal([]byte(lastStart(driver).Env["OPENCODE_CONFIG_CONTENT"]), &config); err != nil {
		t.Fatalf("OpenCode config: %v", err)
	}
	if config.Compaction.Auto == nil || *config.Compaction.Auto {
		t.Fatalf("OpenCode compaction.auto = %v, want false", config.Compaction.Auto)
	}
	if conversation, err := h.st.ConversationForSession(ctx, testSession); err != nil || conversation.Settings.AutoCompactWindow != domain.AutoCompactOff {
		t.Fatalf("saved auto-compact = %q, %v; want off", conversation.Settings.AutoCompactWindow, err)
	}
}

func TestProviderSwitchBackToOpenCodeOnAutoTurnsItsCompactionBackOn(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	for _, req := range []domain.ProviderSwitchRequest{
		{TargetHarness: domain.HarnessOpenCodeV2, IdempotencyKey: "to-opencode-off", AutoCompactWindow: domain.AutoCompactOff},
		{TargetHarness: domain.HarnessCodex, IdempotencyKey: "to-codex"},
		{TargetHarness: domain.HarnessOpenCodeV2, IdempotencyKey: "back-on-auto"},
	} {
		if err := h.svc.SwitchProvider(ctx, testSession, req); err != nil {
			t.Fatalf("switch to %s: %v", req.TargetHarness, err)
		}
	}
	if got := lastStart(driver).Env["OPENCODE_CONFIG_CONTENT"]; strings.Contains(got, "compaction") {
		t.Fatalf("OpenCode config after switching back on Auto = %s, want no compaction setting", got)
	}
}

func TestProviderSwitchTargetPermissionMode(t *testing.T) {
	for _, tt := range []struct {
		name    string
		target  domain.AgentHarness
		refused ports.PermissionMode // a mode the target will not run in, like Kimi
		picked  domain.PermissionMode
		want    ports.PermissionMode
	}{
		{"under the chat's mode", domain.HarnessClaudeCode, "", "", ports.PermissionModeBypassPermissions},
		{"default when it refuses the chat's", domain.HarnessKimi, ports.PermissionModeBypassPermissions, "", ports.PermissionModeDefault},
		{"stale auto pick", domain.HarnessKimi, ports.PermissionModeAuto, domain.PermissionModeAuto, ports.PermissionModeDefault},
		{"the mode picked for it", domain.HarnessClaudeCode, "", domain.PermissionModeAcceptEdits, ports.PermissionModeAcceptEdits},
	} {
		t.Run(tt.name, func(t *testing.T) {
			h, _, driver := newEditHarness(t, false)
			ctx := context.Background()
			if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
				ApprovalMode: domain.PermissionModeBypassPermissions,
			}); err != nil {
				t.Fatalf("SetTurnSettings: %v", err)
			}
			driver.mu.Lock()
			driver.refusedMode = tt.refused
			driver.mu.Unlock()
			if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
				TargetHarness: tt.target, PermissionMode: tt.picked,
			}); err != nil {
				t.Fatalf("SwitchProvider: %v", err)
			}
			if got := lastStart(driver).Permissions; got != tt.want {
				t.Fatalf("target permissions = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestProviderSwitchStartsATargetThatRunsOnlyBypassedWithPermissionsBypassed(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	completeTurn(t, h, "prior turn", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeDefault,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	// Like Pi, the target cannot ask before acting.
	driver.mu.Lock()
	driver.onlyMode = ports.PermissionModeBypassPermissions
	driver.mu.Unlock()
	modes, err := h.svc.PermissionModes(ctx, domain.HarnessPi)
	if err != nil || len(modes) != 1 || modes[0] != ports.PermissionModeBypassPermissions {
		t.Fatalf("PermissionModes = %v, %v; want only bypass-permissions", modes, err)
	}

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessPi}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeBypassPermissions {
		t.Fatalf("target permissions = %q, want the only mode the agent runs in", got)
	}

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessPi, ResetContext: true, IdempotencyKey: "fresh:policy"}); err != nil {
		t.Fatalf("reset: %v", err)
	}

	// Leaving it goes back to the chat's own mode, not the one Pi needed.
	driver.mu.Lock()
	driver.onlyMode = ""
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("switch back: %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeDefault {
		t.Fatalf("permissions after leaving Pi = %q, want the chat's default", got)
	}
}

func TestResumeStartsAnUnansweredSwitchBranchFresh(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	completeTurn(t, h, "prior turn", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	// The target never had a turn, so its provider never saved the conversation.
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	record, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("GetSession: found=%v err=%v", found, err)
	}
	var resumed ports.ChatResumeConfig
	driver := fakeDriver{conv: newFakeConversation()}
	driver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
		resumed = cfg
		if !cfg.FreshIfMissing {
			return nil, errors.New("provider conversation not found")
		}
		conv := newFakeConversation()
		conv.providerConversationID = "thread-started-fresh"
		return conv, nil
	}
	restarted := newRestartedEditService(t, h, driver, "unanswered-branch-restart")
	if _, err := restarted.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessClaudeCode, WorkspacePath: t.TempDir(),
		ProviderConversationID: record.Metadata.ProviderConversationID,
	}); err != nil {
		t.Fatalf("Start after an unanswered switch: %v", err)
	}
	// The switch marker gives the conversation a sequence, but the target's
	// standing context has not been delivered yet.
	if resumed.HasPriorTurns {
		t.Fatal("resume of an unanswered switch target says it has prior turns, so its preamble is dropped")
	}
	if !resumed.FreshIfMissing || !strings.Contains(resumed.SystemPrompt, domain.HandoffNotePrefix) {
		t.Fatalf("resume = fresh %v, handoff in prompt %v; want a fresh start carrying the handoff",
			resumed.FreshIfMissing, strings.Contains(resumed.SystemPrompt, domain.HandoffNotePrefix))
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("ConversationForSession: %v", err)
	}
	branch, err := h.st.ConversationBranch(ctx, conversation.ID, conversation.ActiveBranchID)
	if err != nil || branch.ProviderConversationID != "thread-started-fresh" {
		t.Fatalf("active branch provider = %q, %v; want it moved to the fresh conversation", branch.ProviderConversationID, err)
	}
}

// liveModelConversation runs its own model, as Claude Code's chat does when it
// does not offer the one picked for it.
type liveModelConversation struct {
	*fakeConversation
}

func (c liveModelConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	return []ports.ChatConfigOption{{
		ID: "model", Category: "model", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "opus"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "opus", Name: "Opus 5.5"}, {Value: "sonnet", Name: "Sonnet 5.5"}},
	}}, nil
}

func (c liveModelConversation) SetConfigOption(context.Context, string, ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return c.ListConfigOptions(context.Background())
}

func TestProviderSwitchSavesTheModelATargetRunsWhenThePickDidNotTake(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	driver.target = func(conv *fakeConversation) ports.ChatConversation { return liveModelConversation{conv} }
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "claude-haiku-5-5",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil || conversation.Settings.Model != "opus" {
		t.Fatalf("saved model = %q, %v; want the opus the target runs", conversation.Settings.Model, err)
	}
}

// variantModelConversation lists base models with the reasoning level in a
// separate option, as Antigravity's chat does, and runs a level-suffixed id as
// its base model at that level.
type variantModelConversation struct {
	*fakeConversation
}

func (c variantModelConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	return []ports.ChatConfigOption{{
		ID: "model", Category: "model", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "gemini-3.8-flash"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "gemini-3.8-flash"}, {Value: "gemini-3.8-pro"}},
	}, {
		ID: "thought_level", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "low"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "high"}},
	}}, nil
}

func (c variantModelConversation) SetConfigOption(context.Context, string, ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return c.ListConfigOptions(context.Background())
}

func (c variantModelConversation) ModelVariantBase(model string) (string, bool) {
	base, found := strings.CutSuffix(model, "-low")
	return base, found && (base == "gemini-3.8-flash" || base == "gemini-3.8-pro")
}

func TestProviderSwitchKeepsAPickThatRunsAsABaseModelAndLevel(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	driver.target = func(conv *fakeConversation) ports.ChatConversation { return variantModelConversation{conv} }
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessAgy, Model: "gemini-3.8-flash-low",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil || conversation.Settings.Model != "gemini-3.8-flash-low" {
		t.Fatalf("saved model = %q, %v; want the picked gemini-3.8-flash-low, so a restart keeps its level", conversation.Settings.Model, err)
	}
}

func TestProviderSwitchSavesTheLiveModelWhenAVariantPickDidNotTake(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	driver.target = func(conv *fakeConversation) ports.ChatConversation { return variantModelConversation{conv} }
	// The pick resolves to the offered pro base, but the chat kept running
	// flash, so the base differs from the live model.
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessAgy, Model: "gemini-3.8-pro-low",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil || conversation.Settings.Model != "gemini-3.8-flash" {
		t.Fatalf("saved model = %q, %v; want the gemini-3.8-flash the target runs", conversation.Settings.Model, err)
	}
}

func TestFailedSwitchRestoresAnUnansweredTargetThatStartsFresh(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	// A -> B, and B never answers, so its provider never saved the conversation.
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("SwitchProvider to B: %v", err)
	}
	record, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("GetSession: found=%v err=%v", found, err)
	}
	// B -> C fails to start, so B comes back: fresh, with an id of its own.
	restored := newFakeConversation()
	restored.providerConversationID = "thread-b-fresh"
	driver.mu.Lock()
	driver.startErr = errors.New("target failed to start")
	driver.resumed[record.Metadata.ProviderConversationID] = restored
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex}); err == nil {
		t.Fatal("SwitchProvider to C succeeded, want its start failure")
	}
	if _, err := h.svc.Controller(testSession); err != nil {
		t.Fatalf("no agent after the failed switch: %v", err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("ConversationForSession: %v", err)
	}
	branch, err := h.st.ConversationBranch(ctx, conversation.ID, conversation.ActiveBranchID)
	if err != nil || branch.ProviderConversationID != "thread-b-fresh" {
		t.Fatalf("active branch provider = %q, %v; want B's fresh conversation", branch.ProviderConversationID, err)
	}
}

func TestSwitchWithAMessageKeepsOtherSwitchesOutUntilItIsSent(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	release := make(chan struct{})
	targetStarting := make(chan struct{})
	var once sync.Once
	driver.mu.Lock()
	claude := driver.fresh
	driver.beforeStart = func(ports.ChatStartConfig) {
		once.Do(func() {
			close(targetStarting)
			<-release
		})
	}
	driver.mu.Unlock()

	first := make(chan error, 1)
	go func() {
		_, err := h.svc.SwitchProviderAndSend(ctx, testSession,
			domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "first"},
			ports.ChatUserMessage{Text: "Only Claude should receive this", ClientMessageID: "first-message"})
		first <- err
	}()
	<-targetStarting
	second := make(chan error, 1)
	go func() {
		second <- h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessOpenCode, IdempotencyKey: "second"})
	}()
	select {
	case err := <-second:
		t.Fatalf("a second switch ran while the first was under way: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	// It runs after the message reached Claude, which is now working on it.
	var refusal *domain.ProviderSwitchError
	if err := <-second; !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("second switch = %v, want it refused while Claude works on the message", err)
	}
	if got := claude.sentTexts(); len(got) != 1 {
		t.Fatalf("Claude received %q, want the message sent with its switch", got)
	}
}

func TestNewMessageToAnAlreadyActiveTargetRunsWithItsPicks(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	// Another window already brought Claude in, bypassed and on the older model.
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "other-window",
		Model: "model-old", PermissionMode: domain.PermissionModeBypassPermissions,
	}); err != nil {
		t.Fatal(err)
	}
	// This window still shows the source; it picks Claude with Accept edits and sends a new message.
	if result, err := h.svc.SwitchProviderAndSend(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "new-pick",
		Model: "model-picked", PermissionMode: domain.PermissionModeAcceptEdits,
	}, ports.ChatUserMessage{Text: "Use the selected permissions", ClientMessageID: "new-message"}); err != nil || !result.Switched {
		t.Fatalf("switch and send: switched %v, %v", result.Switched, err)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	sent := claude.sentMessages()
	if len(sent) != 1 || sent[0].Settings.Approval != ports.PermissionModeAcceptEdits || sent[0].Settings.Model != "model-picked" {
		t.Fatalf("delivered %+v; want the picked accept-edits and model-picked", sent)
	}
}

func TestRetryOfADeliveredMessageDoesNotSwitchBack(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	message := ports.ChatUserMessage{Text: "First message already delivered", ClientMessageID: "replayed-message"}
	first, err := h.svc.SwitchProviderAndSend(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "first"}, message)
	if err != nil {
		t.Fatal(err)
	}
	if first.State == nil || first.State.Harness != domain.HarnessClaudeCode || first.State.ActiveBranchID == "" || first.State.LatestSequence <= 0 {
		t.Fatalf("first send state = %+v, want Claude and its committed transcript position", first.State)
	}
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	claude.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-101"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-101", TurnState: domain.TurnStateCompleted})
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if snapshot, err := h.svc.Snapshot(ctx, testSession); err == nil && len(snapshot.Turns) == 1 && snapshot.Turns[0].State == domain.TurnStateCompleted {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the first turn did not finish")
		}
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessOpenCode, IdempotencyKey: "second"}); err != nil {
		t.Fatal(err)
	}
	// The renderer sends a fresh switch key with each attempt, and the same delivery id.
	retry, err := h.svc.SwitchProviderAndSend(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "retry"}, message)
	if err != nil || !retry.Switched || retry.Turn.ID != "" {
		t.Fatalf("retry = %+v, %v; want a duplicate", retry, err)
	}
	if retry.State == nil || retry.State.Harness != domain.HarnessOpenCode || retry.State.ConversationID != first.State.ConversationID ||
		retry.State.ActiveBranchID == first.State.ActiveBranchID || retry.State.LatestSequence <= first.State.LatestSequence {
		t.Fatalf("retry state = %+v, want the later OpenCode state after %+v", retry.State, first.State)
	}
	if rec, _, _ := h.st.GetSession(ctx, testSession); rec.Harness != domain.HarnessOpenCode {
		t.Fatalf("harness after the retry = %q, want the later switch's opencode", rec.Harness)
	}
}

func TestProviderSwitchRefusesAnUnknownAgentOrSessionAndTheRemovedSandbox(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	var refusal *domain.ProviderSwitchError
	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: "codx", IdempotencyKey: "typo"})
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnsupported || !strings.Contains(err.Error(), `unknown agent "codx"`) {
		t.Fatalf("unknown agent = %v", err)
	}
	err = h.svc.SwitchProvider(ctx, "no-such-session", domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, IdempotencyKey: "missing"})
	if !errors.Is(err, ports.ErrSessionNotFound) {
		t.Fatalf("unknown session = %v, want ErrSessionNotFound", err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rec.Metadata.WorkspacePath = "/m/.orchestrator-sandbox/p/p-1"
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	err = h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, IdempotencyKey: "sandbox"})
	if !errors.As(err, &refusal) || !strings.Contains(err.Error(), ports.ErrCloudSandboxRemoved.Error()) {
		t.Fatalf("session from the removed Cloud sandbox = %v, want it refused", err)
	}
}

func TestModelSwitchAfterUsageLimitLetsAnAgentSendAgain(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "carry on"); err != nil {
		t.Fatal(err)
	}
	sent := h.conv.sentMessages()
	if len(sent) != 2 || sent[1].Text != "carry on" || sent[1].Settings.Model != "another-model" {
		t.Fatalf("provider received %+v, want the follow-up on the new model", sent)
	}
}

func TestModelSwitchPreservesScheduledRetryAfterUsageLimit(t *testing.T) {
	for _, order := range []string{"schedule first", "switch first"} {
		t.Run(order, func(t *testing.T) {
			h := newHarness(t)
			ctx := t.Context()
			limited := failUsageLimitedTurn(t, h, timedUsageLimit)
			schedule := func() {
				if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, true); err != nil {
					t.Fatal(err)
				}
			}
			if order == "schedule first" {
				schedule()
			}
			if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
				TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
			}); err != nil {
				t.Fatal(err)
			}
			if order == "switch first" {
				schedule()
			}
			if _, err := h.svc.RelayChatTurn(ctx, testSession, "follow-up"); err != nil {
				t.Fatal(err)
			}
			h.advance(time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			if got := h.conv.sentTexts(); !slices.Equal(got, []string{"finish this task", "finish this task"}) {
				t.Fatalf("provider received %q, want the scheduled retry before the follow-up", got)
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
			if got := awaitSentTexts(h.conv, 3); !slices.Equal(got, []string{"finish this task", "finish this task", "follow-up"}) {
				t.Fatalf("provider received %q, want the follow-up once the retry finishes", got)
			}
		})
	}
}

type retryBeforeClaimStore struct {
	*store.Store
	beforeClaim func()
}

func (s *retryBeforeClaimStore) ClaimQueuedBatch(ctx context.Context, id string, dispatch bool, limit int, now time.Time) ([]domain.QueuedTurn, error) {
	s.beforeClaim()
	return s.Store.ClaimQueuedBatch(ctx, id, dispatch, limit, now)
}

func TestModelSwitchCannotPromiseARetryAfterDrainPassedTheHold(t *testing.T) {
	wrapped := &retryBeforeClaimStore{}
	h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
		wrapped.Store = st
		return wrapped
	})
	ctx := t.Context()
	source := failUsageLimitedTurnBehindQueue(t, h, "waiting")
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	// The queue was open at the last check, but the newer turn hasn't started yet.
	var scheduleErr error
	wrapped.beforeClaim = func() {
		scheduleErr = h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true)
		// Changing back to the original selection cannot redirect this send.
		if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: source.Model}); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(scheduleErr, chatsvc.ErrTurnRunning) || len(h.conv.sentTexts()) != 2 {
		t.Fatalf("scheduling returned %v during delivery of %q", scheduleErr, h.conv.sentTexts())
	}
	if got := h.conv.sentMessages()[1].Settings.Model; got != "another-model" {
		t.Fatalf("drain sent to %q after checking another-model", got)
	}
}

func TestCancellingRetryAfterModelSwitchLetsAnAgentSendAgain(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	limited := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{true, false} {
		if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, enabled); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "carry on"); err != nil {
		t.Fatal(err)
	}
	if got := h.conv.sentTexts(); !slices.Equal(got, []string{"finish this task", "carry on"}) {
		t.Fatalf("provider received %q, want the follow-up on the new model", got)
	}
}

func TestCancellingRetryAfterModelSwitchDeliversTheWaitingMessage(t *testing.T) {
	t.Run("idle", func(t *testing.T) { checkCancelledRetryDelivery(t, false) })
	t.Run("handoff aborted", func(t *testing.T) { checkCancelledRetryDelivery(t, true) })
}

func checkCancelledRetryDelivery(t *testing.T, abort bool) {
	t.Helper()
	h := newHarness(t)
	ctx := t.Context()
	limited := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "carry on"); err != nil {
		t.Fatal(err)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("message bypassed the scheduled retry: %q", got)
	}
	if abort {
		if err := h.ctrl.BeginIdleProviderSwitchHandoff(ctx, ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, false); err != nil {
		t.Fatal(err)
	}
	if abort {
		// Force the drain to encounter the handoff before the source reopens.
		if err := h.svc.DrainQueued(ctx, testSession); err != nil {
			t.Fatal(err)
		}
		if len(h.conv.sentTexts()) != 1 {
			t.Fatal("sent a message during the handoff")
		}
		h.ctrl.AbortHandoff()
	}
	if got := awaitSentTexts(h.conv, 2); !slices.Equal(got, []string{"finish this task", "carry on"}) {
		t.Fatalf("provider received %q, want the waiting message without another send", got)
	}
}

func TestCancelledRetryDrainsOnTheRestoredControllerAfterSwitchFailure(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := t.Context()
	limited := failUsageLimitedTurnBehindQueue(t, h, "waiting")
	if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessCodex, Model: "next-model",
	}); err != nil {
		t.Fatal(err)
	}
	original := h.ctrl.ProviderConversationID()
	driver.startErr = errProviderSwitchTarget
	driver.beforeStart = func(ports.ChatStartConfig) {
		// The source is already closed, but the replacement is not installed yet.
		if err := h.svc.SetTurnAutoResume(ctx, testSession, limited.ID, false); err != nil {
			t.Errorf("cancel retry: %v", err)
		}
	}
	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "fail-switch",
	})
	if !errors.Is(err, errProviderSwitchTarget) {
		t.Fatalf("switch = %v, want target startup failure", err)
	}
	driver.mu.Lock()
	resumed := driver.resumed[original]
	driver.mu.Unlock()
	if resumed == nil {
		t.Fatal("source controller was not restored")
	}
	if got := awaitSentTexts(resumed, 1); !slices.Equal(got, []string{"waiting"}) {
		t.Fatalf("restored provider received %q, want just the waiting message", got)
	}
}

type aliasModelConversation struct{ *fakeConversation }

func (c aliasModelConversation) EffectiveModelID(model string) string {
	if model == "claude-opus-5-5" {
		return "opus"
	}
	return model
}

func TestModelSwitchKeepsTheHoldForAnotherNameOfTheSameModel(t *testing.T) {
	provider := newFakeConversation()
	h := newHarnessWithConversation(t, aliasModelConversation{provider})
	h.conv = provider
	ctx := t.Context()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "opus"}); err != nil {
		t.Fatal(err)
	}
	failUsageLimitedTurn(t, h, timedUsageLimit)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "claude-opus-5-5"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "same model"); err != nil {
		t.Fatal(err)
	}
	assertTurnStaysQueued(t, h, "same model")
}

func TestModelSwitchBackStillWaitsForTheOriginalLimit(t *testing.T) {
	t.Run("replacement completes", func(t *testing.T) { checkSwitchBackAfterSuccess(t, false) })
	t.Run("replacement retry completes", func(t *testing.T) { checkSwitchBackAfterSuccess(t, true) })
}

func checkSwitchBackAfterSuccess(t *testing.T, retryEvent bool) {
	t.Helper()
	h := newHarness(t)
	ctx := t.Context()
	pick := func(model string) {
		t.Helper()
		if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
			TargetHarness: domain.HarnessClaudeCode, Model: model,
		}); err != nil {
			t.Fatal(err)
		}
	}
	pick("original")
	failUsageLimitedTurn(t, h, timedUsageLimit)
	pick("replacement")
	var turnID, providerID string
	if retryEvent {
		event := failUsageLimitedEvent(t, h, "check CI", timedUsageLimit)
		retry, err := h.svc.RetryTurn(ctx, testSession, event.ID)
		if err != nil {
			t.Fatal(err)
		}
		turnID, providerID = retry.ID, retry.ProviderTurnID
	} else {
		var err error
		turnID, err = h.svc.RelayChatTurn(ctx, testSession, "carry on")
		if err != nil {
			t.Fatal(err)
		}
		providerID = "provider-turn-2"
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		turn, ok := turnByID(s, turnID)
		return ok && turn.State == domain.TurnStateCompleted
	})
	pick("original")
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "before reset"); err != nil {
		t.Fatal(err)
	}
	assertTurnStaysQueued(t, h, "before reset")
}

func TestModelSwitchPreservesRetryOfReplacementEvent(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	failUsageLimitedTurn(t, h, timedUsageLimit)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "replacement"}); err != nil {
		t.Fatal(err)
	}
	event := failUsageLimitedEvent(t, h, "check CI", timedUsageLimit)
	if err := h.svc.SetTurnAutoResume(ctx, testSession, event.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "waiting"); err != nil {
		t.Fatal(err)
	}
	assertTurnStaysQueued(t, h, "waiting")
	if err := h.svc.SetTurnAutoResume(ctx, testSession, event.ID, false); err != nil {
		t.Fatal(err)
	}
	if sent := awaitSentTexts(h.conv, 3); !slices.Equal(sent, []string{"finish this task", "check CI", "waiting"}) {
		t.Fatalf("after cancelling the retry, got %q", sent)
	}
}

func TestModelSwitchKeepsUndeliveredMessagesThroughControllerRecovery(t *testing.T) {
	for _, scenario := range []string{"waiting before switch", "while running", "while running then stalled"} {
		t.Run(scenario, func(t *testing.T) {
			checkModelSwitchRecovery(t, scenario)
		})
	}
}

func checkModelSwitchRecovery(t *testing.T, scenario string) {
	t.Helper()
	h := newHarness(t)
	ctx := t.Context()
	source := failUsageLimitedTurnBehindQueue(t, h, "waiting")
	if scenario == "waiting before switch" {
		if _, err := h.svc.RelayChatTurn(ctx, testSession, "second"); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	// A same-branch restart settles abandoned turns before the next drain.
	if err := h.st.SettleOrphanedTurns(ctx, testSession, source.ConversationID, h.now()); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if got := h.conv.sentTexts(); !slices.Equal(got, []string{"finish this task", "waiting"}) {
		t.Fatalf("after recovery the provider received %q, want the waiting message once", got)
	}

	state := domain.TurnStateCompleted
	if scenario != "waiting before switch" {
		h.advance(time.Second)
		if _, err := h.svc.RelayChatTurn(ctx, testSession, "second"); err != nil {
			t.Fatal(err)
		}
		if scenario == "while running then stalled" {
			state = domain.TurnStateFailed
		}
	}

	// Simulate provider loss between settlement of the first message and
	// the next drain, without letting the live event loop claim the second.
	first, err := h.st.TurnByProviderID(ctx, source.ConversationID, "provider-turn-2")
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.SettleTurnByID(ctx, first.ID, state, "", h.now()); err != nil {
		t.Fatal(err)
	}
	if err := h.st.ReleaseConversationQueueAfterTurn(ctx, source.ConversationID, first.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	if err := h.st.SettleOrphanedTurns(ctx, testSession, source.ConversationID, h.now()); err != nil {
		t.Fatal(err)
	}
	if next, err := h.st.NextQueuedTurn(ctx, source.ConversationID); err != nil || next.Text != "second" {
		t.Fatalf("after the second restart, queued %q, %v", next.Text, err)
	}
}

func TestStopCanStillCancelMessagesWaitingAfterAModelSwitch(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	limited := failUsageLimitedTurnBehindQueue(t, h, "waiting")
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, Model: "another-model",
	}); err != nil {
		t.Fatal(err)
	}
	next, err := h.st.NextQueuedTurn(ctx, limited.ConversationID)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.InterruptTurn(ctx, testSession, next.TurnID); err != nil {
		t.Fatal(err)
	}
	if turn, err := h.st.TurnByID(ctx, next.TurnID); err != nil || turn.State != domain.TurnStateCancelled {
		t.Fatalf("queued turn after Stop = %s, %v", turn.State, err)
	}
}

func TestSwitchToTheRunningAgentAppliesNewSettingsInPlace(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	source, err := h.svc.Controller(testSession)
	if err != nil {
		t.Fatal(err)
	}
	record, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	current := record.Harness
	result, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: current, Model: "picked-model"})
	if err != nil || !result.SettingsUpdated {
		t.Fatalf("result = %+v err = %v, want the settings applied", result, err)
	}
	if got := source.Settings().Model; got != "picked-model" {
		t.Fatalf("model = %q, want picked-model", got)
	}
	if _, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: current, Model: "picked-model"}); !errors.Is(err, domain.ErrProviderAlreadyActive) {
		t.Fatalf("unchanged picks = %v, want already active", err)
	}
}

func TestSwitchFromAnExitedAgentStartsItToHandOver(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if h.svc.HasLiveChatController(testSession) {
		t.Fatal("controller still live after stop")
	}
	resumeErr := errors.New("claude binary missing")
	var resumed []domain.SessionID
	h.svc.SetResumeAgentCallback(func(_ context.Context, id domain.SessionID) error {
		resumed = append(resumed, id)
		return resumeErr
	})
	_, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Force: true})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalRecoveryRequired || !errors.Is(err, resumeErr) ||
		!strings.Contains(refusal.Detail, "has exited") {
		t.Fatalf("err = %v, want a recovery refusal naming the exited agent", err)
	}
	if !slices.Equal(resumed, []domain.SessionID{testSession}) {
		t.Fatalf("resumed = %v, want the exited session resumed once", resumed)
	}
}

// An exited agent that cannot start (agent-orchestrator-222: its native history
// failed to import on every resume) must not trap the chat on that agent. The
// switch hands over from the stored transcript instead.
func TestSwitchFromAnAgentThatCannotStartHandsOverFromTheStoredTranscript(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	completeTurn(t, h, "prior turn", "provider-turn-1")
	before, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	resumeErr := errors.New("resume chat: import native history event message.user.completed")
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error { return resumeErr })
	var launched []domain.AgentHarness
	h.svc.SetColdSwitchLauncher(func(ctx context.Context, id domain.SessionID, target domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
		launched = append(launched, target)
		return start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: target,
			WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
		})
	})

	if _, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("switch from an agent that cannot start: %v", err)
	}
	if !slices.Equal(launched, []domain.AgentHarness{domain.HarnessClaudeCode}) {
		t.Fatalf("cold launches = %v, want one for the target", launched)
	}
	after, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if after.Harness != domain.HarnessClaudeCode || after.Harness == before.Harness {
		t.Fatalf("harness = %s (was %s), want the target", after.Harness, before.Harness)
	}
	if !h.svc.HasLiveChatController(testSession) {
		t.Fatal("no controller after the switch")
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeAuto {
		t.Fatalf("target started fresh with permissions %q, want the chat's auto", got)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(rows.Activities, func(activity domain.ConversationActivity) bool {
		return strings.HasSuffix(activity.ID, ":provider-switch") &&
			strings.Contains(activity.Summary, "to "+string(domain.HarnessClaudeCode))
	}) {
		t.Fatal("no provider switch marker recorded")
	}
}

// A resume can return without error after recovering only the session's status,
// starting no agent. The switch must still hand over rather than refuse as if a
// source controller were ready.
func TestSwitchAfterAResumeThatStartsNoAgentHandsOverFromTheStoredTranscript(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error { return nil })
	launches := 0
	h.svc.SetColdSwitchLauncher(func(ctx context.Context, id domain.SessionID, target domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
		launches++
		return start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: target,
			WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
		})
	})

	if _, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("switch after a resume that started no agent: %v", err)
	}
	if launches != 1 {
		t.Fatalf("cold launches = %d, want 1", launches)
	}
	if !h.svc.HasLiveChatController(testSession) {
		t.Fatal("no controller after the switch")
	}
}

// A wake can fail before the resume clears the sleep marker. The target of a
// cold switch must not start behind it, or the next send would wake a chat that
// already has a live agent.
func TestColdSwitchClearsAStaleHibernationMarker(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	asleep := time.Now()
	if ok, err := h.st.SetSessionHibernated(ctx, testSession, rec.Revision, &asleep); err != nil || !ok {
		t.Fatalf("mark hibernated: applied=%v err=%v", ok, err)
	}
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error {
		return errors.New("resume agent: hibernation store unavailable")
	})
	h.svc.SetColdSwitchLauncher(func(ctx context.Context, id domain.SessionID, target domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
		return start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: target,
			WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
		})
	})

	if _, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("cold switch of a chat still marked hibernated: %v", err)
	}
	after, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if after.HibernatedAt != nil {
		t.Fatalf("hibernation marker %v survived the switch to a live agent", after.HibernatedAt)
	}
	if !h.svc.HasLiveChatController(testSession) {
		t.Fatal("no controller after the switch")
	}
}

// The cold launcher holds the session's agent operation; a resume or another
// switch already holding it surfaces as a typed busy refusal, not a dead end.
func TestColdSwitchRefusalFromTheLauncherIsReported(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error { return errors.New("agent will not start") })
	h.svc.SetColdSwitchLauncher(func(context.Context, domain.SessionID, domain.AgentHarness, func(context.Context, chatsvc.StartConfig) error) error {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "another session operation is in progress"}
	})
	_, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("err = %v, want the launcher's busy refusal", err)
	}
	if h.svc.HasLiveChatController(testSession) {
		t.Fatal("a refused cold switch started a controller")
	}
}

func TestSwitchToTheRunningAgentRefusesAModelItsChatDoesNotOffer(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	driver.target = func(conv *fakeConversation) ports.ChatConversation { return liveModelConversation{conv} }
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	var refusal *domain.ProviderSwitchError
	_, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, Model: "claude-haiku-5-5"})
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnsupported || !strings.Contains(err.Error(), "opus, sonnet") {
		t.Fatalf("unoffered model = %v, want a refusal listing the chat's models", err)
	}
	result, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, Model: "SONNET"})
	if err != nil || !result.SettingsUpdated {
		t.Fatalf("offered model = %+v, %v; want it applied", result, err)
	}
	controller, err := h.svc.Controller(testSession)
	if err != nil || controller.Settings().Model != "sonnet" {
		t.Fatalf("model = %q, %v; want the chat's own value", controller.Settings().Model, err)
	}
}

func TestForcedSettingsChangeOnTheRunningAgentStopsItsTurn(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Turns) == 1 && snapshot.Turns[0].State == domain.TurnStateRunning
	})
	record, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	result, err := h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: record.Harness, Model: "first"})
	if err != nil || !result.SettingsUpdated || result.StoppedTurn || len(result.Warnings) != 1 || !strings.Contains(result.Warnings[0], "--force") {
		t.Fatalf("result = %+v err = %v, want the settings applied with the turn left running and a --force hint", result, err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "queued behind it", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	result, err = h.svc.SwitchProviderReport(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: record.Harness, Model: "first", Force: true})
	if err != nil || !result.SettingsUpdated || !result.StoppedTurn || result.CancelledQueued != 1 {
		t.Fatalf("forced result = %+v err = %v, want the settings applied and the turn stopped", result, err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateInterrupted})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Turns) == 2 && snapshot.Turns[0].State.Terminal() && snapshot.Turns[1].State.Terminal()
	})
}

type recordedAgentChoices struct {
	mu  sync.Mutex
	ids []domain.SessionID
}

func (r *recordedAgentChoices) RecordAgentChoice(_ context.Context, id domain.SessionID) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ids = append(r.ids, id)
	return nil
}

func (r *recordedAgentChoices) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.ids)
}

// A switch to another agent records the choice, so the board never reads it as
// the project's agent setting drifting. A failed switch, or a pick of the agent
// already running, chose nothing new.
func TestProviderSwitchRecordsTheAgentChoiceOnlyWhenTheAgentChanged(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	choices := &recordedAgentChoices{}
	h.svc.SetAgentChoiceRecorder(choices)

	driver.startErr = errProviderSwitchTarget
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "fails"}); err == nil {
		t.Fatal("switch with a failing target = nil, want an error")
	}
	if got := choices.count(); got != 0 {
		t.Fatalf("recorded %d choices after a failed switch, want 0", got)
	}

	driver.startErr = nil
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "works"}); err != nil {
		t.Fatal(err)
	}
	if got := choices.count(); got != 1 || choices.ids[0] != testSession {
		t.Fatalf("recorded choices = %v, want one for %s", choices.ids, testSession)
	}

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "same"}); !errors.Is(err, domain.ErrProviderAlreadyActive) {
		t.Fatalf("switch to the running agent = %v, want already active", err)
	}
	if got := choices.count(); got != 1 {
		t.Fatalf("recorded %d choices after picking the running agent, want 1", got)
	}
}

// A one-click Continue that hit the limit says only "continue"; the task it was
// continuing is quoted in its internal context block, and that is the request to hand over.
func TestResumeHandsOverTheTaskAContinuePromptQuotes(t *testing.T) {
	quoted := `[{"type":"image","data":"aGk=","mimeType":"image/png"},` +
		`{"type":"text","internal":true,"text":"Continue the interrupted task.\n\nInterrupted task context (JSON):\n{\"originalRequest\":\" migrate the billing tables \",\"partialResponseTail\":\"half done\"}"}]`
	if got := chatsvc.ContinuedRequest(quoted); got != "migrate the billing tables" {
		t.Fatalf("task quoted by the continue prompt = %q", got)
	}
	for _, none := range []string{"", "not json", `[{"type":"text","text":"Interrupted task context (JSON):\n{\"originalRequest\":\"user-typed, not internal\"}"}]`,
		`[{"type":"text","internal":true,"text":"Interrupted task context (JSON):\nnot json"}]`} {
		if got := chatsvc.ContinuedRequest(none); got != "" {
			t.Errorf("ContinuedRequest(%q) = %q, want none", none, got)
		}
	}
	if !chatsvc.HasAttachments(quoted) {
		t.Error("an image the user attached was not counted")
	}
	for _, none := range []string{"", "not json", `[{"type":"text","text":"typed"}]`, `[{"type":"text","internal":true,"text":"ctx"},{"type":"resource","internal":true}]`} {
		if chatsvc.HasAttachments(none) {
			t.Errorf("HasAttachments(%q) = true, want only what the user attached to count", none)
		}
	}
}

func TestProviderSwitchBeforeFirstMessageIsSilent(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessClaudeCode,
		Model:          "claude-target-model",
		Effort:         "high",
		IdempotencyKey: "silent-initial-switch",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	if prompt := lastStart(driver).SystemPrompt; strings.Contains(prompt, domain.HandoffNotePrefix) {
		t.Fatalf("initial switch injected a handoff note into an untouched chat: %q", prompt)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("ConversationForSession: %v", err)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	if snapshot.ActiveBranch.HandoffNote != "" {
		t.Fatalf("active branch handoff note = %q, want empty", snapshot.ActiveBranch.HandoffNote)
	}
	var initialDetail struct {
		Event  string `json:"event"`
		Silent bool   `json:"silent"`
	}
	foundInitial := false
	for _, activity := range snapshot.Activities {
		if activity.RequestID == "silent-initial-switch" && json.Unmarshal(activity.Detail, &initialDetail) == nil && initialDetail.Event == "provider_switch" {
			foundInitial = true
			break
		}
	}
	if !foundInitial || !initialDetail.Silent {
		t.Fatalf("untouched chat switch marker = found:%v detail:%+v; want silent=true", foundInitial, initialDetail)
	}
	project, found, err := h.st.GetProject(ctx, string(testProject))
	if err != nil || !found || project.Config.Orchestrator.Harness != domain.HarnessClaudeCode || project.Config.Orchestrator.AgentConfig.Model != "claude-target-model" {
		t.Fatalf("switched orchestrator defaults = %+v, found=%v, err=%v", project.Config.Orchestrator, found, err)
	}

	// Once a turn has happened on the chosen agent, a later switch records both
	// the handoff note and the provider_switch marker.
	driver.mu.Lock()
	claude := driver.fresh
	driver.mu.Unlock()
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "hello", ClientMessageID: "msg-1"})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	claude.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "reply-1", Text: "hi there"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted},
	)
	awaitIdleWithMessages(t, h, 2)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessOpenCode,
		IdempotencyKey: "second-switch-after-turn",
	}); err != nil {
		t.Fatalf("second SwitchProvider: %v", err)
	}
	if prompt := lastStart(driver).SystemPrompt; !strings.Contains(prompt, domain.HandoffNotePrefix) || !strings.Contains(prompt, "hello") {
		t.Fatalf("switch after a turn missed handoff note: %q", prompt)
	}
	after, err := h.st.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot after second switch: %v", err)
	}
	foundVisible := false
	for _, activity := range after.Activities {
		if activity.RequestID == "second-switch-after-turn" && strings.HasSuffix(activity.ID, ":provider-switch") {
			var detail struct {
				Silent bool `json:"silent"`
			}
			if err := json.Unmarshal(activity.Detail, &detail); err != nil {
				t.Fatalf("unmarshal second switch marker: %v", err)
			}
			if detail.Silent {
				t.Fatalf("switch after a turn recorded silent=true: %+v", activity)
			}
			foundVisible = true
			break
		}
	}
	if !foundVisible {
		t.Fatalf("switch after a turn did not record a visible provider_switch marker: %+v", after.Activities)
	}
}

func TestSwitchProviderAndSendBeforeFirstMessageHasNoSwitchMarker(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()

	result, err := h.svc.SwitchProviderAndSend(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessClaudeCode,
		IdempotencyKey: "initial-send-switch",
	}, ports.ChatUserMessage{Text: "hello", ClientMessageID: "first-msg"})
	if err != nil || !result.Switched {
		t.Fatalf("SwitchProviderAndSend: switched=%v err=%v", result.Switched, err)
	}
	if prompt := lastStart(driver).SystemPrompt; strings.Contains(prompt, domain.HandoffNotePrefix) {
		t.Fatalf("initial SwitchProviderAndSend injected a handoff note: %q", prompt)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if snapshot.Harness != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, want claude-code", snapshot.Harness)
	}
	for _, activity := range snapshot.Activities {
		if strings.HasSuffix(activity.ID, ":provider-switch") {
			var detail struct {
				Silent bool `json:"silent"`
			}
			if err := json.Unmarshal(activity.Detail, &detail); err != nil || !detail.Silent {
				t.Fatalf("untouched SwitchProviderAndSend recorded a non-silent provider_switch activity: %+v", activity)
			}
		}
	}
	driver.mu.Lock()
	sent := driver.fresh.sentMessages()
	driver.mu.Unlock()
	if len(sent) != 1 || sent[0].Text != "hello" {
		t.Fatalf("sent messages = %+v, want [hello]", sent)
	}
}

func TestSilentInitialSwitchToPiRestoresAutoPermissionsWhenLeavingPi(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	driver.mu.Lock()
	driver.onlyMode = ports.PermissionModeBypassPermissions
	driver.mu.Unlock()

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessPi,
		IdempotencyKey: "silent-to-pi",
	}); err != nil {
		t.Fatalf("SwitchProvider to Pi: %v", err)
	}
	if prompt := lastStart(driver).SystemPrompt; strings.Contains(prompt, domain.HandoffNotePrefix) {
		t.Fatalf("silent switch to Pi injected a handoff note: %q", prompt)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeBypassPermissions {
		t.Fatalf("Pi permissions = %q, want bypass-permissions", got)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var silentDetail struct {
		Event              string               `json:"event"`
		Silent             bool                 `json:"silent"`
		PermissionMode     ports.PermissionMode `json:"permissionMode"`
		ChatPermissionMode ports.PermissionMode `json:"chatPermissionMode"`
	}
	foundSilent := false
	for _, activity := range snapshot.Activities {
		if json.Unmarshal(activity.Detail, &silentDetail) == nil && silentDetail.Event == "provider_switch" {
			foundSilent = true
			break
		}
	}
	if !foundSilent || !silentDetail.Silent || silentDetail.ChatPermissionMode != ports.PermissionModeAuto {
		t.Fatalf("silent permission marker = found:%v detail:%+v; want silent=true chatPermissionMode=auto", foundSilent, silentDetail)
	}

	// Leaving Pi must restore the chat's original auto permission mode.
	driver.mu.Lock()
	driver.onlyMode = ""
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness:  domain.HarnessClaudeCode,
		IdempotencyKey: "leave-pi",
	}); err != nil {
		t.Fatalf("SwitchProvider from Pi to Claude Code: %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeAuto {
		t.Fatalf("permissions after leaving Pi = %q, want auto", got)
	}
}

func TestSilentSwitchChainDoesNotRestoreStaleBypassPermissionMode(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}

	// 1. Untouched chat in bypass switches to Kimi, which refuses bypass and starts in default.
	driver.mu.Lock()
	driver.refusedMode = ports.PermissionModeBypassPermissions
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessKimi, IdempotencyKey: "chain-1",
	}); err != nil {
		t.Fatalf("step 1 (to kimi): %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeDefault {
		t.Fatalf("step 1 permissions = %q, want default", got)
	}

	// 2. Switch Kimi -> OpenCode (accepts bypass, so bypass is restored).
	driver.mu.Lock()
	driver.refusedMode = ""
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessOpenCode, IdempotencyKey: "chain-2",
	}); err != nil {
		t.Fatalf("step 2 (to opencode): %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeBypassPermissions {
		t.Fatalf("step 2 permissions = %q, want bypass-permissions", got)
	}

	// 3. User explicitly picks default and switches OpenCode -> Kimi.
	driver.mu.Lock()
	driver.refusedMode = ports.PermissionModeBypassPermissions
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessKimi, PermissionMode: domain.PermissionModeDefault, IdempotencyKey: "chain-3",
	}); err != nil {
		t.Fatalf("step 3 (to kimi default): %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeDefault {
		t.Fatalf("step 3 permissions = %q, want default", got)
	}

	// 4. Switch Kimi -> Claude Code: must stay in the user's chosen default, not restore stale bypass from step 1.
	driver.mu.Lock()
	driver.refusedMode = ""
	driver.mu.Unlock()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "chain-4",
	}); err != nil {
		t.Fatalf("step 4 (to claude): %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeDefault {
		t.Fatalf("step 4 permissions = %q, want default (must not restore stale bypass)", got)
	}
}

func awaitIdleWithMessages(t *testing.T, h *harness, wantMessages int) {
	t.Helper()
	ctx := context.Background()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if snapshot, err := h.svc.Snapshot(ctx, testSession); err == nil &&
			len(snapshot.Messages) >= wantMessages &&
			snapshot.Controller == ports.ChatControllerReady {
			return
		}
		if time.Now().After(deadline) {
			snapshot, _ := h.svc.Snapshot(ctx, testSession)
			t.Fatalf("chat never settled idle with %d messages; last had %d messages, controller=%s",
				wantMessages, len(snapshot.Messages), snapshot.Controller)
		}
	}
}

// switchAndSend reads SwitchProviderAndSend's result as the turn, whether the
// chat switched, and the error.
func switchAndSend(ctx context.Context, h *harness, id domain.SessionID, request domain.ProviderSwitchRequest, msg ports.ChatUserMessage) (domain.ConversationTurn, bool, error) {
	result, err := h.svc.SwitchProviderAndSend(ctx, id, request, msg)
	return result.Turn, result.Switched, err
}

type recordedTelemetry struct {
	mu       sync.Mutex
	limited  []chatsvc.UsageLimitedFact
	resolved []chatsvc.UsageLimitResolvedFact
	switches []chatsvc.AgentSwitchFact
}

func (r *recordedTelemetry) UsageLimited(_ domain.SessionID, fact chatsvc.UsageLimitedFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.limited = append(r.limited, fact)
}

func (r *recordedTelemetry) UsageLimitResolved(_ domain.SessionID, fact chatsvc.UsageLimitResolvedFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.resolved = append(r.resolved, fact)
}

func (r *recordedTelemetry) AgentSwitched(_ domain.SessionID, fact chatsvc.AgentSwitchFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.switches = append(r.switches, fact)
}

func TestUsageLimitAndTheSwitchItLeadsToAreReported(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	recorded := &recordedTelemetry{}
	h.svc.SetTelemetryObserver(recorded)
	limitAutomatedTurnWithMessageQueued(t, h)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "limit-telemetry",
	}); err != nil {
		t.Fatalf("switch after a limit = %v", err)
	}

	recorded.mu.Lock()
	defer recorded.mu.Unlock()
	if len(recorded.limited) != 1 {
		t.Fatalf("usage limits reported = %+v, want one", recorded.limited)
	}
	limit := recorded.limited[0]
	if limit.Harness != domain.HarnessCodex || limit.PromptOrigin != domain.MessageOriginAutomation || limit.ResetsAt == nil {
		t.Fatalf("usage limit = %+v, want Codex refusing an automated prompt with a known reset", limit)
	}
	if len(recorded.switches) != 2 || recorded.switches[0].Step != chatsvc.AgentSwitchStarted || recorded.switches[1].Step != chatsvc.AgentSwitchSucceeded {
		t.Fatalf("switch steps = %+v, want started then succeeded", recorded.switches)
	}
	done := recorded.switches[1]
	if done.From != domain.HarnessCodex || done.To != domain.HarnessClaudeCode || !done.UsageLimit || done.InitiatedBy != "user" {
		t.Fatalf("switch = %+v, want a user's Codex to Claude switch after a limit", done)
	}
	if len(recorded.resolved) != 1 || recorded.resolved[0].Resolution != chatsvc.LimitResolvedSwitchedAgent ||
		recorded.resolved[0].TargetHarness != domain.HarnessClaudeCode || recorded.resolved[0].LimitedAt.IsZero() {
		t.Fatalf("resolutions = %+v, want one switch to Claude", recorded.resolved)
	}
}

type recordingTargetEnv struct {
	harnesses []domain.AgentHarness
}

func (r *recordingTargetEnv) PrepareChatEnvForHarness(_ context.Context, _ domain.SessionID, harness domain.AgentHarness, _ domain.SessionControllerOwner) (map[string]string, error) {
	r.harnesses = append(r.harnesses, harness)
	return map[string]string{"TARGET_RUNTIME_ENV": string(harness)}, nil
}

// A switch's target is launched with the env its own agent's policy builds, not
// the source agent's, or an agent signed in through AO (Claude Code's saved
// setup token) reads as signed out and the switch fails as CHAT_DRIVER_UNAVAILABLE.
func TestProviderSwitchLaunchesTheTargetWithItsOwnEnv(t *testing.T) {
	h, _, driver := newEditHarnessWithControllerEnv(t, false,
		func(context.Context, domain.SessionControllerOwner) (map[string]string, error) {
			return map[string]string{"SOURCE_POLICY_ENV": "codex"}, nil
		})
	h.svc.SetTargetEnvPreparer(&recordingTargetEnv{})

	if err := h.svc.SwitchProvider(context.Background(), testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "switch-env",
	}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	env := lastStart(driver).Env
	if env["TARGET_RUNTIME_ENV"] != string(domain.HarnessClaudeCode) || env["SOURCE_POLICY_ENV"] != "" {
		t.Fatalf("target env = %v, want the target's own env and none of the source's", env)
	}
}

// assertQueuedThenSent checks the new agent got the message queued before the
// switch and the one sent with the switch in a single input, in that order:
// typed messages waiting together go as one turn.
func assertQueuedThenSent(t *testing.T, got []string, sent string) {
	t.Helper()
	if len(got) != 1 {
		t.Fatalf("the new agent received %d inputs %q, want one carrying both messages", len(got), got)
	}
	queued, follow := strings.Index(got[0], "queued behind it"), strings.Index(got[0], sent)
	if queued < 0 || follow < 0 || queued > follow {
		t.Fatalf("the new agent received %q, want the queued message and then %q", got[0], sent)
	}
}

func TestFreshSessionPreservesHistoryAndSettingsWithoutReplayingClearedContext(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	completeTurn(t, h, "old secret 764831", "provider-turn-1")
	before := h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Messages) == 2 && snapshot.Turns[0].State == domain.TurnStateCompleted && snapshot.Turns[0].CompletedAt != nil
	})
	controller, err := h.svc.Controller(testSession)
	if err != nil {
		t.Fatal(err)
	}
	settings := controller.Settings()
	settings.Model = "selected-model"
	settings.ReasoningEffort = "high"
	settings.ApprovalMode = domain.PermissionModeDefault
	settings.PlanMode = true
	if err := controller.SetSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, ResetContext: true, FastMode: true, IdempotencyKey: "fresh:first"}
	message := ports.ChatUserMessage{Text: "new context 193528", ClientMessageID: "first", Origin: domain.MessageOriginHuman}
	result, err := h.svc.SwitchProviderAndSend(ctx, testSession, request, message)
	if err != nil || !result.Switched {
		t.Fatalf("reset: %+v, %v", result, err)
	}
	target := driver.fresh
	if got := awaitSentTexts(target, 1); len(got) != 1 || got[0] != message.Text {
		t.Fatalf("fresh message: %v", got)
	}
	if messages := target.sentMessages(); len(messages) != 1 || !messages[0].Settings.Plan || !messages[0].Settings.Fast {
		t.Fatalf("turn settings changed: %+v", messages)
	}
	cfg := lastStart(driver)
	if strings.Contains(cfg.SystemPrompt, "old secret") || strings.Contains(cfg.SystemPrompt, domain.HandoffNotePrefix) {
		t.Fatalf("reset replayed context: %q", cfg.SystemPrompt)
	}
	if cfg.Model != settings.Model || cfg.Effort != settings.ReasoningEffort || cfg.Permissions != ports.PermissionModeDefault {
		t.Fatalf("settings changed: %+v", cfg)
	}
	target.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-101"}, ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-101", ProviderItemID: "new-response", Text: "new answer"}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-101", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return len(snapshot.Messages) == 4 && snapshot.Turns[len(snapshot.Turns)-1].State == domain.TurnStateCompleted
	})
	after, err := h.svc.Snapshot(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if after.ActiveBranch.ID == before.Conversation.ActiveBranchID || after.ActiveBranch.ProviderConversationID == before.ActiveBranch.ProviderConversationID || after.ActiveBranch.Strategy != domain.ConversationBranchStrategyContextReset || after.ActiveBranch.ReplayTruncated {
		t.Fatalf("reset branch: %+v", after.ActiveBranch)
	}
	h.svc.SetPromptSuggestionRunner(func(_ context.Context, _ domain.SessionID, _, _, prompt string) (string, error) {
		if strings.Contains(prompt, "old secret") || !strings.Contains(prompt, message.Text) {
			t.Fatalf("suggestion restored cleared context: %q", prompt)
		}
		return `{"prompt":"Continue with the new context"}`, nil
	})
	if _, err := h.svc.PromptSuggestion(ctx, testSession, result.Turn.ID); err != nil {
		t.Fatal(err)
	}
	markers := 0
	for _, activity := range after.Activities {
		var detail map[string]any
		_ = json.Unmarshal(activity.Detail, &detail)
		if detail["event"] == "context_reset" {
			markers++
		}
	}
	if markers != 1 {
		t.Fatalf("reset markers: %d", markers)
	}
	if _, err := h.svc.SwitchProviderAndSend(ctx, testSession, request, message); err != nil {
		t.Fatal(err)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	driver.mu.Unlock()
	if starts != 2 {
		t.Fatalf("duplicate reset started %d providers", starts)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "later-handoff"}); err != nil {
		t.Fatal(err)
	}
	prompt := lastStart(driver).SystemPrompt
	if strings.Contains(prompt, "old secret") || !strings.Contains(prompt, message.Text) {
		t.Fatalf("later handoff restored cleared context: %q", prompt)
	}
	history, _, err := h.svc.SessionHistory(ctx, testSession, 0, 10)
	if err != nil || len(history) != 2 {
		t.Fatalf("visible history: %+v, %v", history, err)
	}
}

func TestFreshSessionWaitsForTheActiveTurn(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "working"}); err != nil {
		t.Fatal(err)
	}
	if got := awaitSentTexts(h.conv, 1); len(got) != 1 {
		t.Fatalf("source messages: %v", got)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	result, err := h.svc.SwitchProviderAndSend(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, ResetContext: true, QueueWhenBusy: true, IdempotencyKey: "fresh:queued"}, ports.ChatUserMessage{Text: "fresh queued message", ClientMessageID: "queued", Origin: domain.MessageOriginHuman})
	if err != nil || result.Switched {
		t.Fatalf("queue reset: %+v, %v", result, err)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	driver.mu.Unlock()
	if starts != 1 {
		t.Fatalf("reset interrupted the active turn: starts=%d", starts)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	if got := awaitSentTexts(driver.fresh, 1); len(got) != 1 || got[0] != "fresh queued message" {
		t.Fatalf("fresh messages: %v", got)
	}
	if strings.Contains(lastStart(driver).SystemPrompt, domain.HandoffNotePrefix) {
		t.Fatal("queued reset replayed old context")
	}
	driver.fresh.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-101"}, ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-101", ProviderItemID: "queued-answer", Text: "fresh queued answer"}, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-101", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(snapshot store.ConversationSnapshot) bool {
		return snapshot.Turns[len(snapshot.Turns)-1].State == domain.TurnStateCompleted
	})
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode}); err != nil {
		t.Fatal(err)
	}
	prompt := lastStart(driver).SystemPrompt
	if !strings.Contains(prompt, "fresh queued message") || !strings.Contains(prompt, "fresh queued answer") || strings.Contains(prompt, "working") {
		t.Fatalf("handoff after queued reset: %q", prompt)
	}
}

func TestFreshSessionRetryAfterMessagePersistenceFailsDoesNotResetAgain(t *testing.T) {
	var wrapped *enospcOnceStore
	h, _, driver := newEditHarnessWithStore(t, false, func(st *store.Store) chatsvc.Store {
		wrapped = &enospcOnceStore{Store: st, failed: true}
		return wrapped
	})
	completeTurn(t, h, "old context", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)
	wrapped.failed = false
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, ResetContext: true, IdempotencyKey: "fresh:failed"}
	message := ports.ChatUserMessage{Text: "fresh after failure", ClientMessageID: "failed", Origin: domain.MessageOriginHuman}
	if result, err := h.svc.SwitchProviderAndSend(context.Background(), testSession, request, message); err == nil || !result.Switched {
		t.Fatalf("first reset: %+v, %v", result, err)
	}
	if _, err := h.svc.SwitchProviderAndSend(context.Background(), testSession, request, message); err != nil {
		t.Fatal(err)
	}
	driver.mu.Lock()
	starts := driver.startCalls
	fresh := driver.fresh
	driver.mu.Unlock()
	if starts != 2 {
		t.Fatalf("retry reset again: starts=%d", starts)
	}
	if got := awaitSentTexts(fresh, 1); len(got) != 1 || got[0] != message.Text {
		t.Fatalf("retry delivery: %v", got)
	}
}

type resetSettingsStore struct {
	*store.Store
	block   atomic.Bool
	entered chan struct{}
	release chan struct{}
}

func (s *resetSettingsStore) SetConversationSettings(ctx context.Context, id string, settings domain.ConversationSettings, now time.Time) error {
	if s.block.CompareAndSwap(true, false) {
		close(s.entered)
		select {
		case <-s.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return s.Store.SetConversationSettings(ctx, id, settings, now)
}

func TestFreshSessionWaitsForAnAdmittedSettingsSave(t *testing.T) {
	var wrapped *resetSettingsStore
	h, _, driver := newEditHarnessWithStore(t, false, func(st *store.Store) chatsvc.Store {
		wrapped = &resetSettingsStore{Store: st, entered: make(chan struct{}), release: make(chan struct{})}
		return wrapped
	})
	ctx := context.Background()
	wrapped.block.Store(true)
	saved := make(chan error, 1)
	go func() {
		_, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "saved-model", ApprovalMode: domain.PermissionModeDefault})
		saved <- err
	}()
	<-wrapped.entered
	reset := make(chan error, 1)
	go func() {
		reset <- h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, ResetContext: true})
	}()
	select {
	case err := <-reset:
		close(wrapped.release)
		t.Fatalf("reset passed an unfinished settings save: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(wrapped.release)
	if err := <-saved; err != nil {
		t.Fatal(err)
	}
	if err := <-reset; err != nil {
		t.Fatal(err)
	}
	if cfg := lastStart(driver); cfg.Model != "saved-model" || cfg.Permissions != ports.PermissionModeDefault {
		t.Fatalf("reset lost the saved settings: %+v", cfg)
	}
}

// Back in V1, an orchestrator still running from V2 holds V2's bypass. A switch
// before it restarts takes the user's mode to the new agent.
func TestSwitchProviderTakesTheModeV2Replaced(t *testing.T) {
	ctx := context.Background()
	h, _, driver := newEditHarness(t, false)
	completeTurn(t, h, "keep this context", "provider-turn-1")
	awaitIdleWithMessages(t, h, 2)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ApprovalMode: domain.PermissionModeBypassPermissions}); err != nil {
		t.Fatal(err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAcceptEdits}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := h.st.FixConversationApprovalMode(ctx, conversation.ID, domain.PermissionModeBypassPermissions, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "after-v2"}); err != nil {
		t.Fatalf("SwitchProvider: %v", err)
	}
	if got := lastStart(driver).Permissions; got != ports.PermissionModeAcceptEdits {
		t.Fatalf("target permissions = %q, want the user's accept-edits", got)
	}
}

type switchReadinessSpy struct {
	mu    sync.Mutex
	calls []string
}

func (s *switchReadinessSpy) record(call string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, call)
}

func (s *switchReadinessSpy) EnsureAgentReadiness(context.Context, string, domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error) {
	return domain.AgentReadinessSnapshot{}, nil
}
func (s *switchReadinessSpy) InvalidateAgentInstallation(id string) { s.record("installation " + id) }
func (s *switchReadinessSpy) InvalidateAgentAuthentication(id string) {
	s.record("authentication " + id)
}
func (s *switchReadinessSpy) RecheckAgent(id string) { s.record("recheck " + id) }

type switchFailureSpy struct {
	mu    sync.Mutex
	codes []string
}

func (s *switchFailureSpy) UsageLimited(domain.SessionID, chatsvc.UsageLimitedFact)             {}
func (s *switchFailureSpy) UsageLimitResolved(domain.SessionID, chatsvc.UsageLimitResolvedFact) {}
func (s *switchFailureSpy) AgentSwitched(_ domain.SessionID, fact chatsvc.AgentSwitchFact) {
	if fact.Step != chatsvc.AgentSwitchFailed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.codes = append(s.codes, fact.ErrorCode)
}

func TestProviderSwitchTargetThatCannotStartIsRecheckedAndNamed(t *testing.T) {
	for _, tc := range []struct {
		name  string
		cause error
		code  string
		calls []string
	}{
		{"signed out", ports.ErrChatAuthRequired, "auth_required", []string{"authentication claude-code", "recheck claude-code"}},
		{"not installed", ports.ErrAgentBinaryNotFound, "not_installed", []string{"installation claude-code", "recheck claude-code"}},
		{"driver missing", ports.ErrChatDriverUnavailable, "driver_unavailable", []string{"recheck claude-code"}},
		{"other failure", errors.New("target crashed"), "error", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, _, driver := newEditHarness(t, false)
			readiness, failures := &switchReadinessSpy{}, &switchFailureSpy{}
			h.svc.SetAgentReadiness(readiness)
			h.svc.SetTelemetryObserver(failures)
			driver.startErr = fmt.Errorf("start: %w", tc.cause)
			err := h.svc.SwitchProvider(context.Background(), testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "cannot-start"})
			if err == nil {
				t.Fatal("SwitchProvider succeeded, want target-start failure")
			}
			if !slices.Equal(readiness.calls, tc.calls) {
				t.Fatalf("readiness calls = %v, want %v", readiness.calls, tc.calls)
			}
			if !slices.Equal(failures.codes, []string{tc.code}) {
				t.Fatalf("failure codes = %v, want [%s]", failures.codes, tc.code)
			}
		})
	}
}
