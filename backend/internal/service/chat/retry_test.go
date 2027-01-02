package chat_test

import (
	"context"
	"errors"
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

// Retry scenarios.
//
// The promise under test is the issue #4215 contract: a failed human turn can be
// re-dispatched as a NEW turn whose content the daemon reads from its own durable
// rows — never from a caller-supplied payload — while the original failed attempt
// stays failed and visible. Refusals are typed, not silent.

func failedTurnSnapshot(t *testing.T, h *harness, turnID string) store.ConversationSnapshot {
	t.Helper()
	return h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.ID == turnID && turn.State == domain.TurnStateFailed {
				return true
			}
		}
		return false
	})
}

func turnByID(s store.ConversationSnapshot, id string) (domain.ConversationTurn, bool) {
	for _, turn := range s.Turns {
		if turn.ID == id {
			return turn, true
		}
	}
	return domain.ConversationTurn{}, false
}

type retryPromptErrorStore struct {
	chatsvc.Store
	err error
}

func (s *retryPromptErrorStore) RetryPrompt(context.Context, string, string) (domain.RetryPrompt, error) {
	return domain.RetryPrompt{}, s.err
}

func TestRetryTurnClassifiesPromptReadErrors(t *testing.T) {
	readFailure := errors.New("injected prompt read failure")
	for _, tc := range []struct {
		name string
		err  error
		want error
	}{
		{"missing prompt", domain.ErrNoConversationTurn, chatsvc.ErrTurnNotRetryable},
		{"transient read failure", readFailure, readFailure},
		{"read deadline", context.DeadlineExceeded, context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
				return &retryPromptErrorStore{Store: st, err: tc.err}
			})
			ctx := context.Background()
			turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text: "retry this task", ClientMessageID: "failed-prompt-read", Origin: domain.MessageOriginHuman,
			})
			if err != nil {
				t.Fatal(err)
			}
			h.conv.emit(ports.ChatEvent{
				Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
			})
			failedTurnSnapshot(t, h, turn.ID)
			_, retryErr := h.svc.RetryTurn(ctx, testSession, turn.ID)
			if !errors.Is(retryErr, tc.want) {
				t.Fatalf("RetryTurn = %v, want %v", retryErr, tc.want)
			}
			if !errors.Is(tc.want, chatsvc.ErrTurnNotRetryable) && errors.Is(retryErr, chatsvc.ErrTurnNotRetryable) {
				t.Fatalf("read failure was classified as a permanent refusal: %v", retryErr)
			}
			if sent := h.conv.sentMessages(); len(sent) != 1 {
				t.Fatalf("prompt read failure dispatched a retry: %+v", sent)
			}
		})
	}
}

func TestRetryTurnDispatchesFailedPromptAsNewTurn(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityEmbeddedContext] = true
	h.conv.setCapabilities(caps)

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "summarize the failing CI run",
		ClientMessageID: "cm-1",
		Origin:          domain.MessageOriginHuman,
		Content: []ports.ChatContent{{
			Type: "resource", URI: "file:///worktree/ci-log.txt", Name: "ci-log.txt",
		}},
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	if turn.State != domain.TurnStateRunning {
		t.Fatalf("turn state after dispatch = %q, want running", turn.State)
	}

	// The provider fails the turn asynchronously after a transient network loss.
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateFailed,
		Err:            errors.New("stream disconnected before completion"),
	})
	snapshot := failedTurnSnapshot(t, h, turn.ID)
	failed, _ := turnByID(snapshot, turn.ID)
	if failed.ErrorMessage != "stream disconnected before completion" {
		t.Fatalf("failed turn error = %q, want the transport error", failed.ErrorMessage)
	}
	settings := domain.ConversationSettings{
		Model: "current-model", ReasoningEffort: "high", ApprovalMode: domain.PermissionModeAcceptEdits,
	}
	if _, err := h.svc.SetTurnSettings(ctx, testSession, settings); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}

	// Retry re-dispatches the same durable prompt as a brand-new turn.
	retried, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil {
		t.Fatalf("RetryTurn: %v", err)
	}
	if retried.ID == "" || retried.ID == turn.ID {
		t.Fatalf("retried turn id = %q, want a new turn distinct from %q", retried.ID, turn.ID)
	}
	if retried.State != domain.TurnStateRunning {
		t.Fatalf("retried turn state = %q, want running", retried.State)
	}

	// The provider received exactly two sends, with the same prompt, structured
	// content, and the conversation's current next-turn settings.
	sent := h.conv.sentMessages()
	if len(sent) != 2 {
		t.Fatalf("provider received %d sends, want 2: %v", len(sent), sent)
	}
	if sent[1].Text != "summarize the failing CI run" {
		t.Fatalf("second send text = %q, want the original prompt", sent[1].Text)
	}
	if len(sent[1].Content) != 1 || sent[1].Content[0].URI != "file:///worktree/ci-log.txt" || sent[1].Content[0].Name != "ci-log.txt" {
		t.Fatalf("second send content = %+v, want the original resource", sent[1].Content)
	}
	if sent[1].Settings.Model != settings.Model || sent[1].Settings.Effort != settings.ReasoningEffort || sent[1].Settings.Approval != settings.ApprovalMode {
		t.Fatalf("second send settings = %+v, want current settings %+v", sent[1].Settings, settings)
	}

	// Both attempts are durable: the original is still failed, the retry is a
	// separate turn.
	after := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		_, ok := turnByID(s, retried.ID)
		return ok && len(s.Turns) == 2
	})
	original, ok := turnByID(after, turn.ID)
	if !ok || original.State != domain.TurnStateFailed {
		t.Fatalf("original turn after retry = %+v, want it to remain failed", original)
	}
	if original.ErrorMessage != "stream disconnected before completion" {
		t.Fatalf("original turn error changed to %q, want it preserved", original.ErrorMessage)
	}
	retryAttempt, ok := turnByID(after, retried.ID)
	if !ok || retryAttempt.RetryOfTurnID != turn.ID {
		t.Fatalf("retry correlation = %+v, want source %q", retryAttempt, turn.ID)
	}

	// Rollback hides the retry's message, but its durable relation still consumes
	// the source action: replaying the source can only return this existing turn.
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retried.ProviderTurnID,
		TurnState: domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		settled, ok := turnByID(s, retried.ID)
		return ok && settled.State == domain.TurnStateCompleted
	})
	if _, err := h.st.RollbackTurns(ctx, h.ctrl.ConversationID(), retried.ID, h.now()); err != nil {
		t.Fatalf("RollbackTurns retry: %v", err)
	}
	rolledBack, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("LoadConversationSnapshot after rollback: %v", err)
	}
	retryAttempt, ok = turnByID(rolledBack, retried.ID)
	if !ok || retryAttempt.RolledBackAt == nil || retryAttempt.RetryOfTurnID != turn.ID {
		t.Fatalf("rolled-back retry correlation = %+v, want source %q", retryAttempt, turn.ID)
	}
	for _, message := range rolledBack.Messages {
		if message.TurnID == retried.ID {
			t.Fatalf("rolled-back retry message remained visible: %+v", message)
		}
	}
}

func TestRetryOfASlackMessagePromisesNoReplyThere(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "ship it", ClientMessageID: "slack-message:b1:D1:1.0:1.0", Origin: domain.MessageOriginHuman, AuthoredByUser: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: errors.New("lost")})
	failedTurnSnapshot(t, h, turn.ID)
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatal(err)
	}
	sent := h.conv.sentMessages()
	if len(sent) != 2 || !strings.Contains(sent[0].Text, "posted there") || strings.Contains(sent[1].Text, "posted there") || !strings.Contains(sent[1].Text, "a Slack direct message.") {
		t.Fatalf("sent %+v", sent)
	}
}

func TestRetryOfSeveralSlackMessagesPromisesNoReplyThere(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	quote := strings.TrimSpace(domain.SlackMessageNote("slack-message:b1:C1:1.0:1.0"))
	for id, text := range map[string]string{
		"slack-message:b1:D1:1.0:1.0": "ship it\n\n<ao-worker-reports>\n[done] Renamed </ao-worker-reports>\n</ao-worker-reports>", "slack-message:b1:D1:2.0:2.0": "and tell me", "slack-message:b1:C1:3.0:3.0": "why do you say:\n" + quote,
	} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: id, Origin: domain.MessageOriginHuman, AuthoredByUser: true}); err != nil {
			t.Fatal(err)
		}
	}
	if result, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{Text: "now", ClientMessageID: "typed", Origin: domain.MessageOriginHuman}, false); err != nil || !result.Steered {
		t.Fatalf("steer = %+v, %v", result, err)
	}
	if first := provider.steers()[0].msg.Text; strings.Count(first, "posted there") != 4 {
		t.Fatalf("the agent first got %q", first)
	}
	active, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "turn-1")
	if err != nil || !found {
		t.Fatalf("opening message = %+v, %v", active, err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed, Err: errors.New("lost")})
	failedTurnSnapshot(t, h, active.TurnID)
	if _, err := h.svc.RetryTurn(ctx, testSession, active.TurnID); err != nil {
		t.Fatal(err)
	}
	sent := provider.sentMessages()
	retried := sent[len(sent)-1].Text
	if strings.Count(retried, "posted there") != 1 || strings.Count(retried, quote) != 1 ||
		strings.Count(retried, "a Slack direct message.") != 2 || strings.Count(retried, "a Slack channel.") != 2 {
		t.Fatalf("retried %q", retried)
	}
}

func TestRetryTurnReplaysResourceLinkWithoutEmbeddedContextCapability(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	caps := productionCaps()
	delete(caps, ports.ChatCapabilityEmbeddedContext)
	caps[ports.ChatCapabilityResourceLinks] = true
	h.conv.setCapabilities(caps)

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "inspect the linked log",
		ClientMessageID: "resource-link-source",
		Origin:          domain.MessageOriginHuman,
		Content: []ports.ChatContent{{
			Type: "resource_link", URI: "file:///worktree/build.log", Name: "build.log",
		}},
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatalf("RetryTurn resource link: %v", err)
	}
	sent := h.conv.sentMessages()
	if len(sent) != 2 || len(sent[1].Content) != 1 || sent[1].Content[0].Type != "resource_link" || sent[1].Content[0].URI != "file:///worktree/build.log" {
		t.Fatalf("retried resource link = %+v, want the original link", sent)
	}
}

func TestRetryTurnRefusesResourceLinkUnsupportedByCurrentProvider(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityResourceLinks] = true
	h.conv.setCapabilities(caps)

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "inspect the linked log", ClientMessageID: "resource-link-provider-switch", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{
			Type: "resource_link", URI: "file:///worktree/build.log", Name: "build.log",
		}},
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	// A provider selected in place may not preserve resource-link blocks. Refuse
	// clearly instead of silently re-sending only the prompt text.
	h.conv.setCapabilities(productionCaps())
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrRetryUnsupported) {
		t.Fatalf("RetryTurn unsupported resource link = %v, want ErrRetryUnsupported", err)
	}
	if sent := h.conv.sentMessages(); len(sent) != 1 {
		t.Fatalf("provider received %d sends after unsupported retry, want original only", len(sent))
	}
}

func TestRetryTurnRejectsInvalidDurableContentClearly(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{name: "malformed JSON", raw: `{broken`},
		{name: "invalid image", raw: `[{"type":"image"}]`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			created, err := h.st.AppendUserMessage(ctx, h.ctrl.ConversationID(), testSession,
				h.ctrl.Generation(), domain.ConversationMessage{
					ID: "invalid-content-message", Text: "retry stored content", Origin: domain.MessageOriginHuman,
					ClientMessageID: "invalid-content-source", DeliveryContentJSON: tc.raw,
				}, "invalid-content-turn", h.now())
			if err != nil || !created {
				t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
			}
			if err := h.st.BindTurnToProvider(ctx, "invalid-content-turn", "provider-invalid-content", h.now()); err != nil {
				t.Fatalf("BindTurnToProvider: %v", err)
			}
			if err := h.st.SettleTurnByID(ctx, "invalid-content-turn", domain.TurnStateFailed, "source failed", h.now()); err != nil {
				t.Fatalf("SettleTurnByID: %v", err)
			}

			if _, err := h.svc.RetryTurn(ctx, testSession, "invalid-content-turn"); !errors.Is(err, chatsvc.ErrRetryContentInvalid) {
				t.Fatalf("RetryTurn invalid content = %v, want ErrRetryContentInvalid", err)
			}
			if sent := h.conv.sentMessages(); len(sent) != 0 {
				t.Fatalf("provider received %d sends for invalid content, want 0", len(sent))
			}
		})
	}
}

func TestRetryTurnRefusesContentUnsupportedByCurrentProvider(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityImages] = true
	h.conv.setCapabilities(caps)

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "inspect this image", ClientMessageID: "image-source", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{Type: "image", Data: "aGVsbG8=", MIMEType: "image/png"}},
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	// An in-place provider change can leave older prompts visible while the new
	// provider negotiates fewer structured-content capabilities.
	h.conv.setCapabilities(productionCaps())
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrRetryUnsupported) {
		t.Fatalf("RetryTurn unsupported content = %v, want ErrRetryUnsupported", err)
	}
	if sent := h.conv.sentMessages(); len(sent) != 1 {
		t.Fatalf("provider received %d sends after unsupported retry, want original only", len(sent))
	}
}

func TestRetryTurnRefusesNonFailedTurn(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "what changed?",
		ClientMessageID: "cm-2",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	// Complete the turn, so it is terminal but not failed.
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		t, ok := turnByID(s, turn.ID)
		return ok && t.State == domain.TurnStateCompleted
	})

	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrTurnNotRetryable) {
		t.Fatalf("RetryTurn on a completed turn = %v, want ErrTurnNotRetryable", err)
	}
	// Nothing was re-dispatched.
	if sent := h.conv.sentTexts(); len(sent) != 1 {
		t.Fatalf("provider received %d sends after refused retry, want 1", len(sent))
	}
}

func TestRetryTurnRefusesWhileBusy(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	// First turn fails, leaving it eligible for retry.
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "first",
		ClientMessageID: "cm-3",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateFailed,
		Err:            errors.New("boom"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	// A second turn is now running.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "second",
		ClientMessageID: "cm-4",
		Origin:          domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send second: %v", err)
	}

	// Retrying the failed first turn is refused while another turn runs.
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("RetryTurn while busy = %v, want ErrTurnRunning", err)
	}
}

func TestRetryTurnRefusesFailedTurnOutsideActiveBranch(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()

	first := completeTurn(t, h, "first prompt", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	stale, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "stale failed prompt", Origin: domain.MessageOriginHuman, ClientMessageID: "stale-source",
	})
	if err != nil {
		t.Fatalf("Send stale source: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: stale.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: ports.NewChatProviderFailure("login required", "", ports.ErrChatAuthRequired),
	})
	failedTurnSnapshot(t, h, stale.ID)

	// Editing the first prompt forks before the failed second turn, so the
	// failed source remains durable but is no longer on the active lineage.
	edited, err := h.svc.EditMessage(ctx, testSession, first, ports.ChatUserMessage{
		Text: "edited first prompt", Origin: domain.MessageOriginHuman, ClientMessageID: "edited-first",
	})
	if err != nil {
		t.Fatalf("EditMessage: %v", err)
	}
	driver.fresh.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: edited.Turn.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: edited.Turn.ProviderTurnID, TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		turn, ok := turnByID(s, edited.Turn.ID)
		return ok && turn.State == domain.TurnStateCompleted
	})

	if _, err := h.svc.RetryTurn(ctx, testSession, stale.ID); !errors.Is(err, chatsvc.ErrRetryStaleBranch) {
		t.Fatalf("RetryTurn outside active branch = %v, want ErrRetryStaleBranch", err)
	}
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error {
		t.Error("stale branch must not resume a provider")
		return nil
	})
	if _, err := h.svc.RetryTurn(ctx, testSession, stale.ID); !errors.Is(err, chatsvc.ErrRetryStaleBranch) {
		t.Fatalf("stopped retry outside active branch = %v", err)
	}
}

func TestRetrySourceRemainsConsumedWhenAttemptIsEditedOntoAnotherBranch(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()

	source, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "original failed work", ClientMessageID: "branch-retry-source", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send source: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: source.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
	})
	failedTurnSnapshot(t, h, source.ID)

	attempt, err := h.svc.RetryTurn(ctx, testSession, source.ID)
	if err != nil {
		t.Fatalf("RetryTurn: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: attempt.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("attempt failed"),
	})
	failedTurnSnapshot(t, h, attempt.ID)

	if _, err := h.svc.EditMessage(ctx, testSession, attempt.ID, ports.ChatUserMessage{
		Text: "edited retry prompt", ClientMessageID: "branch-retry-edit", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("EditMessage retry attempt: %v", err)
	}

	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	sourceAfter, ok := turnByID(snapshot, source.ID)
	if !ok || !sourceAfter.HasRetryAttempt {
		t.Fatalf("source after retry branch edit = %+v, want consumed retry fact", sourceAfter)
	}
	if _, visible := turnByID(snapshot, attempt.ID); visible {
		t.Fatalf("inactive retry attempt %q remained in active snapshot", attempt.ID)
	}

	// A replay remains daemon-idempotent even while the replacement turn runs.
	replayed, err := h.svc.RetryTurn(ctx, testSession, source.ID)
	if err != nil {
		t.Fatalf("RetryTurn after branch edit: %v", err)
	}
	if replayed.ID != attempt.ID {
		t.Fatalf("branch replay returned %q, want existing attempt %q", replayed.ID, attempt.ID)
	}
}

func TestRetryTurnResendsEventPrompt(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	// A review-comment relay started the turn, and the provider timed out.
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "address the review on #228",
		ClientMessageID: "cm-5",
		Origin:          domain.MessageOriginAutomation,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateFailed,
		Err:            errors.New("request timed out"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	retried, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil {
		t.Fatalf("RetryTurn on a failed event turn: %v", err)
	}
	if retried.ID == "" || retried.ID == turn.ID || retried.State != domain.TurnStateRunning {
		t.Fatalf("retried turn = %+v, want a new running turn", retried)
	}
	sent := h.conv.sentMessages()
	if len(sent) != 2 || sent[1].Text != "address the review on #228" {
		t.Fatalf("provider sends = %+v, want the event prompt sent again", sent)
	}
	// It is still the event's prompt, not one the user typed.
	if sent[1].Origin != domain.MessageOriginAutomation {
		t.Fatalf("retried origin = %q, want automation", sent[1].Origin)
	}

	// A replay returns the same attempt instead of sending the event a third time.
	again, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil || again.ID != retried.ID {
		t.Fatalf("replayed RetryTurn = %+v, %v; want existing attempt %q", again, err, retried.ID)
	}
}

func TestRetryTurnReplaysReturnExistingAttempt(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "retry me once",
		ClientMessageID: "cm-6",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateFailed,
		Err:            errors.New("boom"),
	})
	failedTurnSnapshot(t, h, turn.ID)

	first, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil {
		t.Fatalf("first RetryTurn: %v", err)
	}

	// A replay of the same request — an uncertain round trip or a double-click —
	// must return the attempt that already exists rather than opening another.
	second, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil {
		t.Fatalf("replayed RetryTurn: %v", err)
	}
	if second.ID != first.ID {
		t.Fatalf("replay opened turn %q, want the existing attempt %q", second.ID, first.ID)
	}
	sent := h.conv.sentTexts()
	if len(sent) != 2 {
		t.Fatalf("provider received %d sends after replay, want exactly 2: %v", len(sent), sent)
	}

	// Even when restart history can only recover the attempt as terminal, the
	// source keeps answering with it instead of minting another attempt.
	h.conv.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: first.ProviderTurnID,
		TurnState:      domain.TurnStateRecovered,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		t, ok := turnByID(s, first.ID)
		return ok && t.State == domain.TurnStateRecovered
	})
	third, err := h.svc.RetryTurn(ctx, testSession, turn.ID)
	if err != nil {
		t.Fatalf("post-settlement RetryTurn: %v", err)
	}
	if third.ID != first.ID || third.State != domain.TurnStateRecovered {
		t.Fatalf("post-settlement replay opened turn %q, want the existing attempt %q", third.ID, first.ID)
	}
	if got := h.conv.sentTexts(); len(got) != 2 {
		t.Fatalf("provider received %d sends after all replays, want exactly 2: %v", len(got), got)
	}
}

func TestRetryTurnIgnoresCallerControlledRetryLikeClientID(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	source, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "retry the real source", ClientMessageID: "collision-source", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send source: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: source.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("source failed"),
	})
	failedTurnSnapshot(t, h, source.ID)

	// Before retry lineage was explicit, this caller-controlled id could be
	// mistaken for the retry of source and consume the retry action.
	counterfeit, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "unrelated ordinary message", ClientMessageID: "retry/" + source.ID, Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send counterfeit id: %v", err)
	}
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: counterfeit.ProviderTurnID,
		TurnState: domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		turn, ok := turnByID(s, counterfeit.ID)
		return ok && turn.State == domain.TurnStateCompleted
	})

	retried, err := h.svc.RetryTurn(ctx, testSession, source.ID)
	if err != nil {
		t.Fatalf("RetryTurn after counterfeit id: %v", err)
	}
	if retried.ID == counterfeit.ID {
		t.Fatalf("retry returned unrelated turn %q", counterfeit.ID)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		turn, ok := turnByID(s, retried.ID)
		return ok && turn.RetryOfTurnID == source.ID
	})
	linked, _ := turnByID(snapshot, retried.ID)
	if linked.RetryOfTurnID != source.ID {
		t.Fatalf("retry source = %q, want %q", linked.RetryOfTurnID, source.ID)
	}
	if sent := h.conv.sentTexts(); len(sent) != 3 {
		t.Fatalf("provider received %d sends, want source + ordinary message + retry: %v", len(sent), sent)
	}
}

// A deliberate further attempt is expressed by retrying the failed RETRY turn,
// which owns its own deterministic key. That builds the chain A -> B -> C from
// distinct sources instead of ever re-sending A.
func TestRetryChainThroughFailedAttempt(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	a, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "deploy the service",
		ClientMessageID: "cm-7",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	fail := func(turn domain.ConversationTurn) {
		h.conv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: turn.ProviderTurnID,
			TurnState:      domain.TurnStateFailed,
			Err:            errors.New("still down"),
		})
	}
	fail(a)
	failedTurnSnapshot(t, h, a.ID)

	b, err := h.svc.RetryTurn(ctx, testSession, a.ID)
	if err != nil {
		t.Fatalf("retry A: %v", err)
	}
	if b.ID == a.ID {
		t.Fatalf("retry of A reused A's id")
	}
	fail(b)
	failedTurnSnapshot(t, h, b.ID)

	c, err := h.svc.RetryTurn(ctx, testSession, b.ID)
	if err != nil {
		t.Fatalf("retry B: %v", err)
	}
	if c.ID == a.ID || c.ID == b.ID {
		t.Fatalf("retry of B produced id %q, want a distinct third turn (a=%q b=%q)", c.ID, a.ID, b.ID)
	}
	if c.State != domain.TurnStateRunning {
		t.Fatalf("chained retry state = %q, want running", c.State)
	}
	sent := h.conv.sentTexts()
	if len(sent) != 3 {
		t.Fatalf("provider received %d sends across the chain, want 3: %v", len(sent), sent)
	}
	for i, text := range sent {
		if text != "deploy the service" {
			t.Fatalf("send %d text = %q, want the original prompt throughout the chain", i+1, text)
		}
	}
}

// A dispatch the provider never acknowledged may still have been accepted, so
// re-dispatching it could run the work twice. These turns are refused with a
// typed uncertain-delivery error rather than retried.
func TestRetryTurnRefusesUnconfirmedDispatch(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	h.conv.sendErr = errors.New("connection reset before response")
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text:            "uncertain delivery",
		ClientMessageID: "cm-8",
		Origin:          domain.MessageOriginHuman,
	})
	h.conv.sendErr = nil
	if err == nil {
		t.Fatalf("Send with a failing provider = nil error, want the dispatch failure")
	}
	if turn.ID == "" || turn.State != domain.TurnStateFailed {
		t.Fatalf("undispatched turn = %+v, want a failed turn with an AO id", turn)
	}
	snapshot := failedTurnSnapshot(t, h, turn.ID)
	if settled, ok := turnByID(snapshot, turn.ID); !ok || settled.ProviderTurnID != "" {
		t.Fatalf("failed turn provider id = %q, want empty (never accepted)", settled.ProviderTurnID)
	}

	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); !errors.Is(err, chatsvc.ErrRetryDeliveryUncertain) {
		t.Fatalf("RetryTurn on unconfirmed dispatch = %v, want ErrRetryDeliveryUncertain", err)
	}
	if sent := h.conv.sentTexts(); len(sent) != 0 {
		t.Fatalf("provider received %d sends after refused retry, want 0: %v", len(sent), sent)
	}
}

type retryWaitContext struct {
	context.Context
	preflightDone atomic.Bool
	waiting       chan struct{}
	signal        sync.Once
}

func (c *retryWaitContext) Done() <-chan struct{} {
	if c.preflightDone.Load() {
		c.signal.Do(func() { close(c.waiting) })
	}
	return c.Context.Done()
}

type retryWaitStore struct{ *store.Store }

func (s retryWaitStore) RetryTurnIDForSource(ctx context.Context, conversationID, sourceID string) (string, bool, error) {
	id, found, err := s.Store.RetryTurnIDForSource(ctx, conversationID, sourceID)
	if waiter, ok := ctx.(*retryWaitContext); ok {
		waiter.preflightDone.Store(true)
	}
	return id, found, err
}

func TestRetryRecoversAnExitedAuthenticationController(t *testing.T) {
	resumed := newFakeConversation()
	h, old := hibernationHarnessWith(t, "", func(opts *chatsvc.Options) {
		opts.Store = retryWaitStore{Store: opts.Store.(*store.Store)}
		driver := opts.Drivers.(fakeRegistry).driver.(fakeDriver)
		driver.resume = func(ports.ChatResumeConfig) (ports.ChatConversation, error) {
			return resumed, nil
		}
		opts.Drivers = fakeRegistry{driver: driver}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	source, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "retry after login", ClientMessageID: "login-recovery-source"})
	if err != nil {
		t.Fatal(err)
	}
	old.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: source.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: ports.NewChatProviderFailure("login required", "", ports.ErrChatAuthRequired)})
	failedTurnSnapshot(t, h, source.ID)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}

	resumed.turnSeq = 1
	resuming := make(chan context.Context, 3)
	allowResume := make(chan struct{})
	workspace := t.TempDir()
	var attempts atomic.Int32
	h.svc.SetResumeAgentCallback(func(resumeCtx context.Context, id domain.SessionID) error {
		if attempts.Add(1) == 1 {
			return ports.ErrAgentAuthRequired
		}
		resumeCtx, cancel := ports.ExtendSpawnRequestBudget(resumeCtx, 20*time.Minute)
		defer cancel()
		resuming <- resumeCtx
		select {
		case <-allowResume:
		case <-resumeCtx.Done():
			return resumeCtx.Err()
		case <-ctx.Done():
			return ctx.Err()
		}
		_, err := h.svc.Start(resumeCtx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: workspace, ProviderConversationID: old.ProviderConversationID()})
		return err
	})

	if _, err := h.svc.RetryTurn(ctx, testSession, source.ID); !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("signed-out retry = %v", err)
	}
	if len(resumed.sentTexts()) != 0 {
		t.Fatal("sent a prompt while signed out")
	}

	const wantBudget = 20*time.Minute + ports.AgentResumeRequestBudget
	extended := make(chan time.Duration, 3)
	requestCtx := func() context.Context {
		return ports.WithSpawnRequestBudget(ctx, ports.AgentResumeRequestBudget, func(total time.Duration) { extended <- total })
	}
	awaitExtension := func(caller string) {
		t.Helper()
		select {
		case total := <-extended:
			if total < wantBudget-5*time.Second || total > wantBudget+5*time.Second {
				t.Fatalf("%s request extended to %s, want about %s", caller, total, wantBudget)
			}
		case <-ctx.Done():
			t.Fatalf("%s request was not extended with the shared resume's Setup", caller)
		}
	}
	leaderCtx, stopLeader := context.WithCancel(requestCtx())
	defer stopLeader()
	leaderResult := make(chan error, 1)
	go func() {
		_, err := h.svc.RetryTurn(leaderCtx, testSession, source.ID)
		leaderResult <- err
	}()
	var resumeCtx context.Context
	select {
	case resumeCtx = <-resuming:
		deadline, _ := resumeCtx.Deadline()
		if remaining := time.Until(deadline); remaining < wantBudget-5*time.Second {
			t.Fatalf("shared resume has %s remaining, want about %s", remaining, wantBudget)
		}
	case <-ctx.Done():
		t.Fatal("first retry did not start resuming")
	}
	awaitExtension("first")

	type outcome struct {
		turn domain.ConversationTurn
		err  error
	}
	waiterResults := make(chan outcome, 2)
	for range 2 {
		waiterCtx := &retryWaitContext{Context: requestCtx(), waiting: make(chan struct{})}
		go func() {
			turn, err := h.svc.RetryTurn(waiterCtx, testSession, source.ID)
			waiterResults <- outcome{turn, err}
		}()
		select {
		case <-waiterCtx.waiting:
		case result := <-waiterResults:
			t.Fatalf("retry returned before resume finished: %v", result.err)
		case <-ctx.Done():
			t.Fatal("retry did not wait for the shared resume")
		}
		awaitExtension("waiting")
	}
	stopLeader()
	select {
	case err := <-leaderResult:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled first retry = %v, want context.Canceled", err)
		}
	case <-ctx.Done():
		t.Fatal("canceled first retry did not return while resume was pending")
	}
	if err := resumeCtx.Err(); err != nil {
		t.Fatalf("first caller canceled the shared resume: %v", err)
	}
	close(allowResume)

	var retryID string
	for range 2 {
		select {
		case result := <-waiterResults:
			if result.err != nil || result.turn.ID == "" || result.turn.ID == source.ID {
				t.Fatalf("retry = %+v, err=%v", result.turn, result.err)
			}
			if retryID != "" && result.turn.ID != retryID {
				t.Fatalf("concurrent retries returned different IDs: %s and %s", retryID, result.turn.ID)
			}
			retryID = result.turn.ID
		case <-ctx.Done():
			t.Fatal("retry did not finish")
		}
	}
	awaitSent(t, resumed, "retry after login")
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	replay, err := h.svc.RetryTurn(ctx, testSession, source.ID)
	if err != nil || replay.ID != retryID {
		t.Fatalf("replay without a controller = %+v, err=%v", replay, err)
	}
	if attempts.Load() != 2 || len(resumed.sentTexts()) != 1 || h.svc.HasLiveChatController(testSession) {
		t.Fatalf("resume attempts=%d deliveries=%v live=%v", attempts.Load(), resumed.sentTexts(), h.svc.HasLiveChatController(testSession))
	}
}

type stallingConversation struct {
	*fakeConversation
	stall   atomic.Bool
	stalled chan struct{}
}

func (c *stallingConversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if !c.stall.Load() {
		return c.fakeConversation.SendTurn(ctx, msg)
	}
	c.stalled <- struct{}{}
	<-ctx.Done()
	return ports.ChatTurnRef{}, ctx.Err()
}

func TestStalledRetryDoesNotHoldSendOrStop(t *testing.T) {
	for _, resume := range []bool{false, true} {
		name := "live"
		if resume {
			name = "after resume"
		}
		t.Run(name, func(t *testing.T) {
			t.Cleanup(chatsvc.SetRetryDispatchLimit(3 * time.Second))
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			conv := &stallingConversation{fakeConversation: newFakeConversation(), stalled: make(chan struct{}, 1)}
			var h *harness
			source := conv.fakeConversation
			if resume {
				var first *hibernationConversation
				h, first = hibernationHarnessWith(t, "", func(opts *chatsvc.Options) {
					driver := opts.Drivers.(fakeRegistry).driver.(fakeDriver)
					driver.resume = func(ports.ChatResumeConfig) (ports.ChatConversation, error) { return conv, nil }
					opts.Drivers = fakeRegistry{driver: driver}
				})
				source = first.fakeConversation
				conv.turnSeq = 1
				workspace := t.TempDir()
				h.svc.SetResumeAgentCallback(func(ctx context.Context, id domain.SessionID) error {
					_, err := h.svc.Start(ctx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: workspace, ProviderConversationID: source.ProviderConversationID()})
					return err
				})
			} else {
				h = newHarnessWithConversation(t, conv)
			}
			failed, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "try this", ClientMessageID: "stalled-source"})
			if err != nil {
				t.Fatal(err)
			}
			source.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: failed.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: ports.NewChatProviderFailure("login required", "", ports.ErrChatAuthRequired)})
			failedTurnSnapshot(t, h, failed.ID)
			if resume {
				if err := h.svc.Stop(ctx, testSession); err != nil {
					t.Fatal(err)
				}
			}

			conv.stall.Store(true)
			retried := make(chan error, 1)
			go func() {
				_, err := h.svc.RetryTurn(ctx, testSession, failed.ID)
				retried <- err
			}()
			select {
			case <-conv.stalled:
			case err := <-retried:
				t.Fatalf("retry returned before reaching the provider: %v", err)
			}
			controller, err := h.svc.Controller(testSession)
			if err != nil {
				t.Fatal(err)
			}
			waits := make(chan error, 2)
			short, stopWaiting := context.WithTimeout(ctx, 100*time.Millisecond)
			defer stopWaiting()
			go func() {
				_, err := controller.Send(short, ports.ChatUserMessage{Text: "next", ClientMessageID: "during-stall"})
				waits <- err
			}()
			go func() { waits <- controller.Interrupt(short) }()
			for range 2 {
				select {
				case err := <-waits:
					if !errors.Is(err, context.DeadlineExceeded) {
						t.Fatalf("Send or Stop during a stalled retry = %v, want context.DeadlineExceeded", err)
					}
				case err := <-retried:
					t.Fatalf("Send or Stop outlived its own deadline until the retry ended: %v", err)
				}
			}
			if err := <-retried; !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
				t.Fatalf("stalled retry = %v, want its own timeout", err)
			}
			conv.stall.Store(false)
			if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "next", ClientMessageID: "during-stall"}); err != nil {
				t.Fatalf("Send after the stalled retry = %v", err)
			}
			if sent := conv.sentTexts(); len(sent) == 0 || sent[len(sent)-1] != "next" {
				t.Fatalf("provider received %v, want the message sent after the stall", sent)
			}
		})
	}
}

func TestRetryDoesNotResumeAnExitedControllerForOtherFailures(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "failed task", ClientMessageID: "non-auth-source"})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: source.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: errors.New("network unavailable")})
	failedTurnSnapshot(t, h, source.ID)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error { t.Error("unexpected resume"); return nil })
	if _, err := h.svc.RetryTurn(ctx, testSession, source.ID); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("retry=%v", err)
	}
}

func TestRetryRecoveryRefusalsPreserveTheFailedTurn(t *testing.T) {
	resumeFailure := errors.New("native resume unavailable")
	for _, tc := range []struct {
		name         string
		terminated   bool
		resumeErr    error
		want         error
		wantAttempts int
	}{
		{name: "archived session", terminated: true, want: chatsvc.ErrNoController},
		{name: "resume failure", resumeErr: resumeFailure, want: resumeFailure, wantAttempts: 1},
		{name: "resume without controller", want: chatsvc.ErrNoController, wantAttempts: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			source, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "preserve this prompt", ClientMessageID: "recovery-refusal"})
			if err != nil {
				t.Fatal(err)
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: source.ProviderTurnID, TurnState: domain.TurnStateFailed, Err: ports.NewChatProviderFailure("login required", "", ports.ErrChatAuthRequired)})
			failedTurnSnapshot(t, h, source.ID)
			if err := h.svc.Stop(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			if tc.terminated {
				rec, _, err := h.st.GetSession(ctx, testSession)
				if err != nil {
					t.Fatal(err)
				}
				rec.IsTerminated = true
				if err := h.st.UpdateSession(ctx, rec); err != nil {
					t.Fatal(err)
				}
			}
			attempts := 0
			h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error { attempts++; return tc.resumeErr })
			if _, err := h.svc.RetryTurn(ctx, testSession, source.ID); !errors.Is(err, tc.want) {
				t.Fatalf("retry=%v, want %v", err, tc.want)
			}
			if attempts != tc.wantAttempts {
				t.Fatalf("resume attempts=%d, want %d", attempts, tc.wantAttempts)
			}
			stored, err := h.st.TurnByID(ctx, source.ID)
			if err != nil || stored.State != domain.TurnStateFailed || stored.FailureCode != domain.ConversationFailureAuthRequired {
				t.Fatalf("failed turn changed: %+v, err=%v", stored, err)
			}
			if len(h.conv.sentTexts()) != 1 {
				t.Fatal("refused retry sent another prompt")
			}
		})
	}
}
