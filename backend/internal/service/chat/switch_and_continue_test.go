package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type switchContinueFakeConversation struct {
	*fakeConversation

	cfgMu             sync.Mutex
	options           []ports.ChatConfigOption
	validateSwitchErr error
	fixedApproval     domain.PermissionMode // the only mode the running provider takes, when set
	modeErr           error                 // returned once by a mode change; a deadline means it was applied
	setOptionErr      map[string]error
	onSetOption       func(id string)
	interruptCalls    int
	interruptMode     string // "interrupt" | "already_completed" | "no_active_turn"
	onInterruptHook   func(turnID string)
}

func newSwitchContinueFakeConversation() *switchContinueFakeConversation {
	return &switchContinueFakeConversation{
		fakeConversation: newFakeConversation(),
		interruptMode:    "interrupt",
		options: []ports.ChatConfigOption{{
			ID:       "model",
			Category: "model",
			Name:     "Model",
			Type:     ports.ChatConfigOptionSelect,
			Current:  ports.ChatConfigOptionValue{Select: "sonnet"},
			Choices: []ports.ChatConfigOptionChoice{
				{Value: "sonnet", Name: "Sonnet"},
				{Value: "opus", Name: "Opus"},
			},
		}},
	}
}

func (c *switchContinueFakeConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	c.cfgMu.Lock()
	defer c.cfgMu.Unlock()
	out := make([]ports.ChatConfigOption, len(c.options))
	for i, opt := range c.options {
		opt.Choices = slices.Clone(opt.Choices)
		out[i] = opt
	}
	return out, nil
}

func (c *switchContinueFakeConversation) SetConfigOption(_ context.Context, id string, value ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	if c.onSetOption != nil {
		c.onSetOption(id)
	}
	c.cfgMu.Lock()
	defer c.cfgMu.Unlock()
	var modeErr error
	if id == "mode" {
		modeErr, c.modeErr = c.modeErr, nil
		if modeErr != nil && !errors.Is(modeErr, context.DeadlineExceeded) {
			return nil, modeErr
		}
	}
	if err := c.setOptionErr[id]; err != nil {
		return nil, err
	}
	for i := range c.options {
		if c.options[i].ID == id {
			c.options[i].Current = value
		}
	}
	out := make([]ports.ChatConfigOption, len(c.options))
	for i, opt := range c.options {
		opt.Choices = slices.Clone(opt.Choices)
		out[i] = opt
	}
	return out, modeErr
}

func (c *switchContinueFakeConversation) ValidateModelSwitch(_ context.Context, model string) error {
	c.cfgMu.Lock()
	err := c.validateSwitchErr
	c.cfgMu.Unlock()
	if err != nil {
		return err
	}
	return nil
}

func (c *switchContinueFakeConversation) ValidateTurnSettings(settings ports.ChatTurnSettings) error {
	if c.fixedApproval != "" && settings.Approval != "" && settings.Approval != c.fixedApproval {
		return ports.ErrChatPermissionModeUnsupported
	}
	return nil
}

func (c *switchContinueFakeConversation) Interrupt(_ context.Context, providerTurnID string) error {
	c.cfgMu.Lock()
	c.interruptCalls++
	mode := c.interruptMode
	hook := c.onInterruptHook
	c.cfgMu.Unlock()
	if hook != nil {
		hook(providerTurnID)
	}
	switch mode {
	case "already_completed":
		c.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: providerTurnID,
			TurnState:      domain.TurnStateCompleted,
		})
		return nil
	case "no_active_turn":
		return ports.ErrChatNoActiveTurn
	default:
		c.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: providerTurnID,
			TurnState:      domain.TurnStateInterrupted,
		})
		return nil
	}
}

func (c *switchContinueFakeConversation) WaitTurnIdle(context.Context) error { return nil }

func TestSwitchAndContinueSameAgentPreservesQueueApprovalsAndRecordsModels(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		Model:        "sonnet",
		ApprovalMode: domain.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}

	firstTurn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "implement switch ui", ClientMessageID: "req-1", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send running: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: firstTurn.ProviderTurnID})

	// Queue a follow-up message while turn #1 is running.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "follow up after switch", ClientMessageID: "req-queued", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[0].State == domain.TurnStateRunning && s.Turns[1].State == domain.TurnStateQueued
	})

	result, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: firstTurn.ID,
		IdempotencyKey: "switch-same-1",
		Model:          "opus",
		ConfigOptions: map[string]ports.ChatConfigOptionValue{
			"model": {Select: "opus"},
		},
	})
	if err != nil {
		t.Fatalf("SwitchAndContinue: %v", err)
	}
	if !result.Continued || result.Outcome != "switched_and_continued" || result.PreservedQueuedCount != 1 || result.AlreadyApplied {
		t.Fatalf("result = %+v, want switched_and_continued with 1 preserved queued turn", result)
	}
	if result.Settings.Model != "opus" || result.Settings.ApprovalMode != domain.PermissionModeAuto {
		t.Fatalf("settings = %+v, want Model=opus and preserved ApprovalMode=auto", result.Settings)
	}
	if result.Turn == nil || result.Turn.Model != "opus" {
		t.Fatalf("continuation turn = %+v, want Model=opus", result.Turn)
	}

	// Only the continuation turn should have been dispatched ahead of the queued message.
	sent := conv.sentTexts()
	if len(sent) != 2 {
		t.Fatalf("sent = %v, want initial turn + continuation turn before queued message", sent)
	}
	if !strings.Contains(sent[1], "implement switch ui") {
		t.Fatalf("continuation prompt = %q, want context from stopped turn", sent[1])
	}

	// Verify turns record exact active/dispatched models and queued turn stays queued until continuation finishes.
	midSnap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 3 && s.Turns[2].State == domain.TurnStateRunning
	})
	if midSnap.Turns[0].Model != "sonnet" || midSnap.Turns[0].State != domain.TurnStateInterrupted {
		t.Fatalf("first turn = %+v, want interrupted on sonnet", midSnap.Turns[0])
	}
	if midSnap.Turns[1].State != domain.TurnStateQueued {
		t.Fatalf("queued turn = %+v, want still queued behind continuation", midSnap.Turns[1])
	}
	if midSnap.Turns[2].Model != "opus" {
		t.Fatalf("continuation turn = %+v, want Model=opus", midSnap.Turns[2])
	}

	// Duplicate retry with the same idempotencyKey must not re-interrupt or duplicate work.
	retryRes, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: firstTurn.ID,
		IdempotencyKey: "switch-same-1",
		Model:          "opus",
	})
	if err != nil {
		t.Fatalf("retry SwitchAndContinue: %v", err)
	}
	if !retryRes.AlreadyApplied {
		t.Fatalf("retry result = %+v, want AlreadyApplied=true", retryRes)
	}
	conv.cfgMu.Lock()
	interrupts := conv.interruptCalls
	conv.cfgMu.Unlock()
	if interrupts != 1 || len(conv.sentTexts()) != 2 {
		t.Fatalf("retry caused extra work: interrupts=%d sent=%v", interrupts, conv.sentTexts())
	}

	// Completing the continuation turn drains the preserved queued message on the new model.
	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: result.Turn.ProviderTurnID,
		TurnState:      domain.TurnStateCompleted,
	})
	doneSnap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Turns[1].State == domain.TurnStateRunning && len(conv.sentTexts()) >= 3 && s.Turns[1].Model != ""
	})
	if doneSnap.Turns[1].Model != "opus" {
		t.Fatalf("drained queued turn model = %q, want opus", doneSnap.Turns[1].Model)
	}
	if got := conv.sentTexts(); len(got) != 3 || !strings.Contains(got[2], "follow up after switch") {
		t.Fatalf("sent after drain = %v, want queued turn drained third", got)
	}
}

func TestSwitchAndContinueRefusesPendingApprovalPreservingState(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "sonnet"}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "run tool", ClientMessageID: "req-approval", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventApprovalRequested,
		ProviderTurnID: turn.ProviderTurnID,
		ProviderItemID: "approval-1",
		RequestID:      "approval-1",
		ActivityKind:   domain.ActivityKindCommand,
		ActivityStatus: domain.ActivityStatusPending,
		Summary:        "rm -rf build",
		Decisions: []ports.ChatDecisionOption{
			{ID: "accept", Label: "Approve", Kind: ports.ChatDecisionAllowOnce},
		},
	})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued behind approval", ClientMessageID: "req-queued", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}

	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatalf("ConversationForSession: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		pending, _ := h.st.HasPendingConversationInteractions(ctx, conversation.ID)
		return pending && len(s.Turns) == 2
	})

	_, err = h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "blocked-by-approval",
		Model:          "opus",
	})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalPendingInteraction {
		t.Fatalf("err = %v, want ProviderSwitchRefusalPendingInteraction", err)
	}
	if pending, err := h.st.HasPendingConversationInteractions(ctx, conversation.ID); err != nil || !pending {
		t.Fatalf("pending interaction = %v, %v; want approval untouched", pending, err)
	}
	conv.cfgMu.Lock()
	interrupts := conv.interruptCalls
	conv.cfgMu.Unlock()
	if interrupts != 0 || len(conv.sentTexts()) != 1 {
		t.Fatalf("approval refusal mutated execution: interrupts=%d sent=%v", interrupts, conv.sentTexts())
	}
}

func TestSwitchAndContinueAvoidsDuplicateWhenTurnCompletesDuringSwitchRace(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	conv.interruptMode = "no_active_turn"
	conv.onInterruptHook = func(id string) {
		time.AfterFunc(200*time.Millisecond, func() {
			conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: domain.TurnStateCompleted})
		})
	}
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "almost done", ClientMessageID: "req-race", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued next", ClientMessageID: "req-next", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[0].State == domain.TurnStateRunning
	})

	result, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "race-key",
		Model:          "opus",
		ConfigOptions: map[string]ports.ChatConfigOptionValue{
			"model": {Select: "opus"},
		},
	})
	if err != nil {
		t.Fatalf("SwitchAndContinue: %v", err)
	}
	if result.Continued || result.Outcome != "already_completed" {
		t.Fatalf("result = %+v, want already_completed without duplicate continuation", result)
	}

	// Queued turn should drain on the new model without any duplicate continuation turn.
	doneSnap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateRunning
	})
	if doneSnap.Turns[1].Model != "opus" {
		t.Fatalf("drained queued turn model = %q, want opus", doneSnap.Turns[1].Model)
	}
	if got := conv.sentTexts(); len(got) != 2 || got[1] != "queued next" {
		t.Fatalf("sent = %v, want only original + queued turn (no duplicate continuation)", got)
	}

	_, err = h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{ExpectedTurnID: turn.ID, IdempotencyKey: "late", Model: "sonnet"})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("stale switch: %v", err)
	}
	conv.cfgMu.Lock()
	calls := conv.interruptCalls
	conv.cfgMu.Unlock()
	if calls != 1 {
		t.Fatalf("stale request interrupted queued turn: %d calls", calls)
	}

	restarted := chatsvc.New(chatsvc.Options{Store: h.st, Sessions: h.st})
	retry, err := restarted.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "race-key",
		Model:          "opus",
	})
	if err != nil || !retry.AlreadyApplied || retry.Continued || retry.Outcome != "already_completed" {
		t.Fatalf("retry = %+v, %v; want AlreadyApplied=true Continued=false", retry, err)
	}
}

func TestSwitchAndContinueCrossAgentRejectsStaleTurn(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	h.conv.onInterrupt = func(id string) { t.Errorf("interrupted %s", id) }
	ctx := context.Background()
	a, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first", ClientMessageID: "a", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: a.ProviderTurnID})
	if _, err = h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "second", ClientMessageID: "b", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: a.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	snap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateRunning
	})
	_, err = h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{ExpectedTurnID: a.ID, IdempotencyKey: "late-cross", TargetHarness: domain.HarnessClaudeCode, Model: "claude-opus"})
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalBusy {
		t.Fatalf("stale switch: %v", err)
	}
	second, err := h.st.TurnByID(ctx, snap.Turns[1].ID)
	if err != nil || second.State != domain.TurnStateRunning {
		t.Fatalf("second turn = %+v, err=%v", second, err)
	}
}

func TestSwitchAndContinueCrossAgentPreservesQueueAndContinues(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	h.conv.onInterrupt = func(id string) {
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: domain.TurnStateInterrupted})
	}
	ctx := context.Background()

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "partial work on codex", ClientMessageID: "cross-1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send running: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "run after continuation", ClientMessageID: "cross-queued", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send queued: %v", err)
	}
	running := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[0].State == domain.TurnStateRunning && s.Turns[1].State == domain.TurnStateQueued
	})

	driver.mu.Lock()
	targetConv := driver.fresh
	driver.mu.Unlock()

	result, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: running.Turns[0].ID,
		IdempotencyKey: "cross-agent-1",
		TargetHarness:  domain.HarnessClaudeCode,
		Model:          "claude-opus",
	})
	if err != nil {
		t.Fatalf("SwitchAndContinue cross-agent: %v", err)
	}
	if !result.Continued || result.Harness != domain.HarnessClaudeCode || result.PreservedQueuedCount != 1 {
		t.Fatalf("result = %+v, want continued on claude-code with 1 preserved queued turn", result)
	}
	if result.Turn == nil || result.Turn.Model != "claude-opus" {
		t.Fatalf("continuation turn = %+v, want Model=claude-opus", result.Turn)
	}

	targetSent := targetConv.sentTexts()
	if len(targetSent) != 1 || !strings.Contains(targetSent[0], "partial work on codex") {
		t.Fatalf("target received %v, want continuation turn first", targetSent)
	}

	// Queued message remains queued until the continuation turn finishes.
	midSnap := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 3 && s.Turns[2].State == domain.TurnStateRunning
	})
	if midSnap.Turns[1].State != domain.TurnStateQueued {
		t.Fatalf("queued turn = %+v, want still queued", midSnap.Turns[1])
	}

	targetConv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: result.Turn.ProviderTurnID,
		TurnState:      domain.TurnStateCompleted,
	})
	var after []string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if after = targetConv.sentTexts(); len(after) >= 2 {
			break
		}
	}
	if len(after) != 2 || !strings.Contains(after[1], "run after continuation") {
		t.Fatalf("target sent after completion = %v, want preserved queued prompt second", after)
	}
}

func TestSwitchAndContinueValidationAndMixedSettings(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	conv.cfgMu.Lock()
	conv.options = append(conv.options, ports.ChatConfigOption{
		ID:       "thought_level",
		Category: "thought_level",
		Name:     "Effort",
		Type:     ports.ChatConfigOptionSelect,
		Current:  ports.ChatConfigOptionValue{Select: "low"},
		Choices: []ports.ChatConfigOptionChoice{
			{Value: "low", Name: "Low"},
			{Value: "high", Name: "High"},
		},
	})
	conv.cfgMu.Unlock()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()

	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		Model:        "sonnet",
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "mixed switch", ClientMessageID: "mixed-1", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
	})

	enabled := true
	_, err = h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "bad-type",
		ConfigOptions:  map[string]ports.ChatConfigOptionValue{"model": {Boolean: &enabled}},
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("type mismatch err = %v, want ErrChatConfigOptionInvalid", err)
	}
	conv.cfgMu.Lock()
	interrupts := conv.interruptCalls
	conv.cfgMu.Unlock()
	if interrupts != 0 {
		t.Fatalf("invalid config option interrupted running turn: interrupts=%d", interrupts)
	}

	// Native model + configOption effort + stricter permission mode must all apply together.
	res, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "mixed-ok",
		Model:          "opus",
		PermissionMode: domain.PermissionModeAuto,
		ConfigOptions:  map[string]ports.ChatConfigOptionValue{"thought_level": {Select: "high"}},
	})
	if err != nil {
		t.Fatalf("mixed SwitchAndContinue: %v", err)
	}
	if res.Settings.Model != "opus" || res.Settings.ReasoningEffort != "high" || res.Settings.ApprovalMode != domain.PermissionModeAuto {
		t.Fatalf("settings = %+v, want Model=opus Effort=high ApprovalMode=auto", res.Settings)
	}
	if res.Turn == nil || res.Turn.Model != "opus" || res.Turn.ReasoningEffort != "high" {
		t.Fatalf("turn = %+v, want Model=opus ReasoningEffort=high", res.Turn)
	}

	// Complete the continuation turn, then verify a subsequent switch-and-continue
	// does NOT resurrect the older interrupted turn behind the completed turn.
	conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: res.Turn.ProviderTurnID,
		TurnState:      domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted
	})
	afterCompleted, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: res.Turn.ID,
		IdempotencyKey: "after-completed",
		Model:          "sonnet",
	})
	if err != nil {
		t.Fatalf("afterCompleted SwitchAndContinue: %v", err)
	}
	if afterCompleted.Continued || afterCompleted.Outcome != "already_completed" {
		t.Fatalf("afterCompleted = %+v, want already_completed with Continued=false", afterCompleted)
	}
}

func TestSwitchAndContinuePreservesExplicitPermissionOverStaleModeCatalog(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	conv.cfgMu.Lock()
	conv.options = append(conv.options, ports.ChatConfigOption{
		ID:       "mode",
		Category: "mode",
		Name:     "Mode",
		Type:     ports.ChatConfigOptionSelect,
		Current:  ports.ChatConfigOptionValue{Select: "bypassPermissions"},
		Choices: []ports.ChatConfigOptionChoice{
			{Value: "default", Name: "Default"},
			{Value: "auto", Name: "Auto"},
			{Value: "bypassPermissions", Name: "Bypass"},
		},
	})
	conv.cfgMu.Unlock()
	h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessClaudeCode)
	ctx := context.Background()

	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		Model:        "sonnet",
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "permission test", ClientMessageID: "perm-1", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
	})

	res, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID,
		IdempotencyKey: "perm-auto",
		Model:          "opus",
		PermissionMode: domain.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("SwitchAndContinue: %v", err)
	}
	if res.Settings.Model != "opus" || res.Settings.ApprovalMode != domain.PermissionModeAuto {
		t.Fatalf("settings = %+v, want Model=opus ApprovalMode=auto", res.Settings)
	}
	opts, err := conv.ListConfigOptions(ctx)
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	for _, opt := range opts {
		if opt.ID == "mode" && opt.Current.Select != "auto" {
			t.Fatalf("mode config option = %q, want auto", opt.Current.Select)
		}
	}
}

func TestSwitchAndContinueKeepsAPermissionPickedWithANativeMode(t *testing.T) {
	for _, tc := range []struct {
		native string
		want   domain.PermissionMode
	}{
		{"build", domain.PermissionModeDefault},
		{"ao-accept-edits", domain.PermissionModeAcceptEdits},
	} {
		t.Run(tc.native, func(t *testing.T) {
			ctx := context.Background()
			conv := newSwitchContinueFakeConversation()
			conv.options = append(conv.options, ports.ChatConfigOption{
				ID: "mode", Category: "mode", Name: "Mode", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "ao-auto"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "build"}, {Value: "ao-default"}, {Value: "ao-accept-edits"}, {Value: "ao-auto"}},
			})
			h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessOpenCode)
			if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAuto}); err != nil {
				t.Fatal(err)
			}
			turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "go", ClientMessageID: "go", Origin: domain.MessageOriginHuman})
			if err != nil {
				t.Fatal(err)
			}
			conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
			})
			res, err := h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
				ExpectedTurnID: turn.ID, IdempotencyKey: tc.native, PermissionMode: domain.PermissionModeDefault,
				ConfigOptions: map[string]ports.ChatConfigOptionValue{"mode": {Select: tc.native}},
			})
			if err != nil {
				t.Fatal(err)
			}
			if res.Settings.ApprovalMode != tc.want || res.Settings.OpenCodeMode != tc.native {
				t.Fatalf("settings = %+v, want %s in %s", res.Settings, tc.want, tc.native)
			}
		})
	}
}

func TestSetModel(t *testing.T) {
	refused := errors.New("refused")
	previous := domain.ConversationSettings{Model: "sonnet", ReasoningEffort: "high", ApprovalMode: domain.PermissionModeAuto}
	for _, tc := range []struct {
		name          string
		model, effort string
		setup         func(*switchContinueFakeConversation)
		wantErr       bool
		wantModel     string
		wantEffort    string
	}{
		{name: "no effort takes the default", model: "opus", wantModel: "opus"},
		{name: "cleared effort on the same model takes the default", model: "sonnet", wantModel: "sonnet"},
		{name: "saved effort", model: "opus", effort: "low", wantModel: "opus", wantEffort: "low"},
		{name: "unoffered effort keeps the provider's", model: "sonnet", effort: "ultra", wantModel: "sonnet", wantEffort: "high",
			setup: func(c *switchContinueFakeConversation) { c.options[2].Current.Select = "auto" }},
		{name: "refused switch", model: "opus", wantErr: true, wantModel: "sonnet", wantEffort: "high",
			setup: func(c *switchContinueFakeConversation) { c.validateSwitchErr = refused }},
		{name: "failed provider model write", model: "opus", wantErr: true, wantModel: "sonnet", wantEffort: "high",
			setup: func(c *switchContinueFakeConversation) { c.setOptionErr = map[string]error{"model": refused} }},
		{name: "failed provider effort write", model: "opus", effort: "low", wantErr: true, wantModel: "sonnet", wantEffort: "high",
			setup: func(c *switchContinueFakeConversation) { c.setOptionErr = map[string]error{"effort": refused} }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := newSwitchContinueFakeConversation()
			conv.options = append(conv.options, ports.ChatConfigOption{
				ID: "effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "high"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "default"}, {Value: "low"}, {Value: "high"}},
			}, ports.ChatConfigOption{
				ID: "mode", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "default"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "default"}, {Value: "auto"}},
			})
			if tc.setup != nil {
				tc.setup(conv)
			}
			h := newHarnessWithConversation(t, conv)
			ctx := context.Background()
			if _, err := h.svc.SetTurnSettings(ctx, testSession, previous); err != nil {
				t.Fatal(err)
			}

			if err := h.svc.SetModel(ctx, testSession, tc.model, tc.effort, "run-1"); (err != nil) != tc.wantErr {
				t.Fatalf("SetModel err = %v, want error %v", err, tc.wantErr)
			}
			controller, err := h.svc.Controller(testSession)
			if err != nil {
				t.Fatal(err)
			}
			got := controller.Settings()
			if got.Model != tc.wantModel || got.ReasoningEffort != tc.wantEffort || got.ApprovalMode != previous.ApprovalMode {
				t.Fatalf("settings = %+v, want %s/%s with approvals kept", got, tc.wantModel, tc.wantEffort)
			}
			options, err := conv.ListConfigOptions(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if options[0].Current.Select != tc.wantModel || strings.TrimPrefix(options[1].Current.Select, "default") != tc.wantEffort {
				t.Fatalf("provider = %s/%s, want %s/%s", options[0].Current.Select, options[1].Current.Select, tc.wantModel, tc.wantEffort)
			}
		})
	}
}

func TestSwitchAndContinueSavesNothingWhenThePermissionNeedsARestart(t *testing.T) {
	ctx := context.Background()
	conv := newSwitchContinueFakeConversation()
	conv.fixedApproval = domain.PermissionModeDefault
	h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessGrok)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "sonnet", ApprovalMode: domain.PermissionModeDefault}); err != nil {
		t.Fatal(err)
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "go", ClientMessageID: "go", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
	})
	_, err = h.svc.SwitchAndContinue(ctx, testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID, IdempotencyKey: "restart", Model: "opus", PermissionMode: domain.PermissionModeAuto,
	})
	if !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("switch: %v, want the permission refused", err)
	}
	options, _ := conv.ListConfigOptions(ctx)
	settings := h.ctrl.Settings()
	if settings.Model != "sonnet" || settings.ApprovalMode != domain.PermissionModeDefault || options[0].Current.Select != "sonnet" || conv.interruptCalls != 0 {
		t.Fatalf("settings = %+v, provider model = %q, interrupts = %d; want nothing changed", settings, options[0].Current.Select, conv.interruptCalls)
	}
}

func TestFailedSwitchAndContinueRestoresTheProviderMode(t *testing.T) {
	ctx := context.Background()
	sessions := openStore(t)
	rec, err := sessions.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Metadata:  domain.SessionMetadata{Permissions: domain.PermissionModeAsk},
		CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	conv := newSwitchContinueFakeConversation()
	conv.options = append(conv.options, ports.ChatConfigOption{
		ID: "mode", Category: "mode", Name: "Mode", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "default"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "default", Name: "Default"}, {Value: "acceptEdits", Name: "Accept edits"}},
	})
	svc := chatsvc.New(chatsvc.Options{
		Store: sessions, Sessions: sessions, Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
		Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString,
	})
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: rec.ID, ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), Permissions: domain.PermissionModeDefault,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Stop(context.Background(), rec.ID) })
	providerMode := func() string {
		options, _ := conv.ListConfigOptions(ctx)
		return options[len(options)-1].Current.Select
	}
	if err := ctrl.SetSettings(ctx, domain.ConversationSettings{ApprovalMode: domain.PermissionModeDefault}); err != nil {
		t.Fatal(err)
	}
	before := ctrl.Settings()

	turn, err := svc.Send(ctx, rec.ID, ports.ChatUserMessage{Text: "go", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	conv.cfgMu.Lock()
	conv.modeErr = errors.New("mode refused")
	conv.cfgMu.Unlock()
	if _, err := svc.SwitchAndContinue(ctx, rec.ID, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID, IdempotencyKey: "refused", Model: "opus", PermissionMode: domain.PermissionModeAcceptEdits,
	}); err == nil || !strings.Contains(err.Error(), "mode refused") {
		t.Fatalf("switch the provider refused: %v", err)
	}
	assertRestored := func(step string) {
		t.Helper()
		if got := ctrl.Settings().ApprovalMode; got != before.ApprovalMode || providerMode() != "default" {
			t.Fatalf("%s: mode = %q, provider mode = %q; want both as before", step, got, providerMode())
		}
	}
	assertRestored("after a refused switch")

	if turn, err = svc.Send(ctx, rec.ID, ports.ChatUserMessage{Text: "again", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SwitchAndContinue(ctx, rec.ID, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID, IdempotencyKey: "unsent", PermissionMode: domain.PermissionModeAcceptEdits,
	}); err == nil || !strings.Contains(err.Error(), "history reader is unavailable") {
		t.Fatalf("a continuation that cannot be prepared: %v", err)
	}
	assertRestored("after an unsent continuation")
}

func TestSetModelKeepsAReadOnlyCodexReadOnly(t *testing.T) {
	ctx := context.Background()
	sessions := openStore(t)
	rec, err := sessions.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Metadata:  domain.SessionMetadata{Permissions: domain.PermissionModeAsk},
		CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	svc := chatsvc.New(chatsvc.Options{
		Store: sessions, Sessions: sessions, Drivers: fakeRegistry{driver: fakeDriver{conv: newSwitchContinueFakeConversation()}},
		Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString,
	})
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: rec.ID, ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), Permissions: domain.PermissionModeAsk,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Stop(context.Background(), rec.ID) })
	if err := svc.SetModel(ctx, rec.ID, "opus", "", "run-1"); err != nil {
		t.Fatal(err)
	}
	if got := ctrl.Settings(); got.Model != "opus" || got.ApprovalMode != domain.PermissionModeAsk {
		t.Fatalf("settings = %+v, want opus, still read-only", got)
	}
}

// A run retried after its prompt was accepted must reach the chat's own
// deduplication, not an error that starts a second session with the prompt.
func TestSetModelLeavesADeliveredTurnAlone(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "check", ClientMessageID: "run-1", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	conv.cfgMu.Lock()
	conv.validateSwitchErr = errors.New("refused")
	conv.cfgMu.Unlock()
	if err := h.svc.SetModel(ctx, testSession, "opus", "", "run-1"); err != nil {
		t.Fatalf("delivered run: %v", err)
	}
	if err := h.svc.SetModel(ctx, testSession, "opus", "", "run-2"); err == nil {
		t.Fatal("undelivered run: want the refused switch")
	}
}

func TestSetModelHoldsSendsUntilTheEffortIsApplied(t *testing.T) {
	conv := newSwitchContinueFakeConversation()
	conv.options = append(conv.options, ports.ChatConfigOption{
		ID: "effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "high"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "high"}},
	})
	h := newHarnessWithConversation(t, conv)
	ctx := context.Background()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "sonnet", ReasoningEffort: "high"}); err != nil {
		t.Fatal(err)
	}
	sent := make(chan error, 1)
	conv.onSetOption = func(id string) {
		if id != "effort" {
			return
		}
		go func() {
			_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "hi", ClientMessageID: "user-1", Origin: domain.MessageOriginHuman})
			sent <- err
		}()
		time.Sleep(100 * time.Millisecond)
	}

	if err := h.svc.SetModel(ctx, testSession, "opus", "low", "run-1"); err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	conv.mu.Lock()
	defer conv.mu.Unlock()
	if len(conv.sent) != 1 || conv.sent[0].Settings.Model != "opus" || conv.sent[0].Settings.Effort != "low" {
		t.Fatalf("sent = %+v, want one turn on opus/low", conv.sent)
	}
}
