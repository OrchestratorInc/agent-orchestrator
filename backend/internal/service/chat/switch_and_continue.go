package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const switchContinueClientPrefix = "switch-continue:"

// SwitchAndContinueRequest specifies the target model/settings (and optional
// target harness) for an explicit mid-turn switch-and-continue operation.
type SwitchAndContinueRequest struct {
	SenderSessionID   string
	ExpectedTurnID    string
	IdempotencyKey    string
	TargetHarness     domain.AgentHarness
	Model             string
	ReasoningEffort   string
	FastMode          *bool
	PlanMode          *bool
	PermissionMode    domain.PermissionMode
	Ultracode         bool
	AutoCompactWindow string
	ConfigOptions     map[string]ports.ChatConfigOptionValue
}

// SwitchAndContinueResult describes the applied switch and any continuation turn.
type SwitchAndContinueResult struct {
	Harness              domain.AgentHarness
	Settings             domain.ConversationSettings
	ConfigOptions        []ports.ChatConfigOption
	Turn                 *domain.ConversationTurn
	Outcome              string
	AlreadyApplied       bool
	Continued            bool
	PreservedQueuedCount int
}

// SwitchAndContinue safely switches the model, settings, or agent during an
// active turn and continues the interrupted task without losing history,
// approvals, or queued messages, and without duplicate execution on races/retries.
func (s *Service) SwitchAndContinue(
	ctx context.Context,
	id domain.SessionID,
	req SwitchAndContinueRequest,
) (SwitchAndContinueResult, error) {
	key := strings.TrimSpace(req.IdempotencyKey)
	if key == "" {
		return SwitchAndContinueResult{}, apierr.Invalid("INVALID_IDEMPOTENCY_KEY", "idempotencyKey is required", nil)
	}

	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	defer unlock()

	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		if errors.Is(err, domain.ErrNoConversation) {
			return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
				Kind:   domain.ProviderSwitchRefusalRecoveryRequired,
				Detail: "conversation is not ready yet",
				Cause:  err,
			}
		}
		return SwitchAndContinueResult{}, err
	}

	if req.ExpectedTurnID == "" {
		return SwitchAndContinueResult{}, apierr.Invalid("INVALID_EXPECTED_TURN", "expectedTurnId is required", nil)
	}
	saved, err := s.store.GetSwitchContinueOutcome(ctx, conversation.ID, key)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	if saved != "" {
		var result SwitchAndContinueResult
		if err := json.Unmarshal([]byte(saved), &result); err != nil {
			return SwitchAndContinueResult{}, err
		}
		result.AlreadyApplied = true
		return result, nil
	}

	clientMessageID := switchContinueClientPrefix + key
	if existingMsg, found, lookupErr := s.store.ConversationMessageByClientID(ctx, conversation.ID, clientMessageID); lookupErr != nil {
		return SwitchAndContinueResult{}, lookupErr
	} else if found {
		res := SwitchAndContinueResult{
			Harness:              record.Harness,
			Outcome:              "switched_and_continued",
			AlreadyApplied:       true,
			Continued:            true,
			PreservedQueuedCount: s.countQueuedTurns(ctx, conversation.ID),
		}
		if existingMsg.TurnID != "" {
			if turn, turnErr := s.store.TurnByID(ctx, existingMsg.TurnID); turnErr == nil {
				res.Turn = &turn
				if turn.State == domain.TurnStateFailed || turn.State == domain.TurnStateCancelled {
					res.Outcome = "continuation_failed"
					res.Continued = false
				}
			}
		}
		if ctrl, ctrlErr := s.Controller(id); ctrlErr == nil {
			res.Settings = ctrl.Settings()
			if lister, ok := ctrl.conv.(ports.ChatConfigOptionController); ok {
				if opts, listErr := lister.ListConfigOptions(ctx); listErr == nil {
					res.ConfigOptions = composerConfigOptions(record.Harness, opts)
				}
			}
		} else {
			res.Settings = conversation.Settings
		}

		return res, nil
	}

	pending, err := s.store.HasPendingConversationInteractions(ctx, conversation.ID)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	if pending {
		return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalPendingInteraction,
			Detail: "answer the pending approval or question before switching models",
		}
	}

	targetHarness := cmp.Or(req.TargetHarness, record.Harness)
	if err := s.refuseLooserSwitch(ctx, id, targetHarness, req.PermissionMode); err != nil {
		return SwitchAndContinueResult{}, err
	}
	var res SwitchAndContinueResult
	if targetHarness != record.Harness {
		res, err = s.switchAgentAndContinue(ctx, id, conversation, req, targetHarness, clientMessageID)
	} else {
		res, err = s.switchModelAndContinueSameAgent(ctx, id, record, conversation, req, clientMessageID)
	}
	if err != nil || res.Continued {
		return res, err
	}
	data, err := json.Marshal(res)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
	defer cancel()
	if err := s.store.SaveSwitchContinueOutcome(saveCtx, conversation.ID, key, string(data)); err != nil {
		return SwitchAndContinueResult{}, err
	}
	return res, nil
}

func (c *Controller) expectedSwitchTurn(ctx context.Context, expected string) (string, error) {
	c.mu.Lock()
	pending := c.pendingTurnID
	c.mu.Unlock()
	if pending != "" {
		turn, err := c.store.TurnByProviderID(ctx, c.conversation.ID, pending)
		if err != nil {
			return "", err
		}
		if turn.ID == expected && turn.State == domain.TurnStateRunning {
			return pending, nil
		}
	}
	return "", &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "the selected turn is no longer running"}
}

func (c *Controller) interruptSwitchTurn(ctx context.Context, expected, providerID string, done <-chan struct{}) (domain.ConversationTurn, error) {
	waitCtx, cancel := context.WithTimeout(ctx, nativeEditHandoffLimit)
	defer cancel()
	if c.awaitTurnAcknowledged(waitCtx, providerID) {
		c.sendMu.Lock()
		c.mu.Lock()
		pending := c.pendingTurnID
		c.mu.Unlock()
		var err error
		if pending != "" {
			var current string
			current, err = c.expectedSwitchTurn(waitCtx, expected)
			if err == nil && current != providerID {
				err = ErrTurnRunning
			}
			if err == nil {
				var blocked bool
				blocked, err = c.store.HasPendingConversationInteractions(waitCtx, c.conversation.ID)
				if blocked {
					err = &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalPendingInteraction, Detail: "answer the pending approval or question before switching models"}
				}
			}
			if err == nil {
				err = c.conv.Interrupt(waitCtx, providerID)
				if errors.Is(err, ports.ErrChatNoActiveTurn) {
					err = nil
				}
			}
		}
		c.sendMu.Unlock()
		if err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	select {
	case <-done:
	case <-waitCtx.Done():
		return domain.ConversationTurn{}, waitCtx.Err()
	}
	if waiter, ok := c.conv.(ports.ChatTurnIdleWaiter); ok {
		if err := waiter.WaitTurnIdle(waitCtx); err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	turn, err := c.store.TurnByID(waitCtx, expected)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if turn.State == domain.TurnStateRunning || turn.State == domain.TurnStateQueued {
		return domain.ConversationTurn{}, ErrTurnRunning
	}
	return turn, nil
}

func (s *Service) switchAgentAndContinue(
	ctx context.Context,
	id domain.SessionID,
	conversation domain.ConversationRecord,
	req SwitchAndContinueRequest,
	targetHarness domain.AgentHarness,
	clientMessageID string,
) (SwitchAndContinueResult, error) {
	if req.PlanMode != nil {
		return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalUnsupported,
			Detail: "planMode cannot be set during a cross-agent switch-and-continue",
		}
	}
	if len(req.ConfigOptions) > 0 {
		return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalUnsupported,
			Detail: "configOptions cannot be set during a cross-agent switch-and-continue",
		}
	}
	switchReq := domain.ProviderSwitchRequest{
		TargetHarness:     targetHarness,
		IdempotencyKey:    strings.TrimSpace(req.IdempotencyKey),
		Model:             req.Model,
		Effort:            req.ReasoningEffort,
		FastMode:          req.FastMode != nil && *req.FastMode,
		PermissionMode:    req.PermissionMode,
		Ultracode:         req.Ultracode,
		AutoCompactWindow: req.AutoCompactWindow,
		Force:             true,
		KeepQueue:         true,
	}
	var switchResult domain.ProviderSwitchResult
	var target *Controller
	if err := s.switchProviderAgentWithOptions(ctx, id, switchReq, &switchResult, switchAgentOptions{
		expectedTurnID:           req.ExpectedTurnID,
		refusePendingInteraction: true,
		pauseTargetDrain:         true,
		target:                   &target,
	}); err != nil {
		return SwitchAndContinueResult{}, err
	}
	if target == nil {
		var err error
		target, err = s.Controller(id)
		if err != nil {
			return SwitchAndContinueResult{}, err
		}
		target.beginSwitchContinuePause()
	}
	defer target.endSwitchContinuePause()

	var opts []ports.ChatConfigOption
	if lister, ok := target.conv.(ports.ChatConfigOptionController); ok {
		if listed, listErr := lister.ListConfigOptions(ctx); listErr == nil {
			opts = composerConfigOptions(targetHarness, listed)
		}
	}

	queuedCount := s.countQueuedTurns(ctx, conversation.ID)
	if !switchResult.StoppedTurn {
		target.endSwitchContinuePause()
		_ = target.drain(ctx)
		return SwitchAndContinueResult{
			Harness:              targetHarness,
			Settings:             target.Settings(),
			ConfigOptions:        opts,
			Outcome:              "already_completed",
			Continued:            false,
			PreservedQueuedCount: queuedCount,
		}, nil
	}

	stoppedTurnID := req.ExpectedTurnID
	stopped, err := s.store.TurnByID(ctx, stoppedTurnID)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	if stopped.State != domain.TurnStateInterrupted || !continuationRelevantTurn(stopped) {
		stoppedTurnID = ""
	}
	if stoppedTurnID == "" {
		target.endSwitchContinuePause()
		_ = target.drain(ctx)
		return SwitchAndContinueResult{
			Harness:              targetHarness,
			Settings:             target.Settings(),
			ConfigOptions:        opts,
			Outcome:              "switched_without_continuation",
			Continued:            false,
			PreservedQueuedCount: queuedCount,
		}, nil
	}

	target.sendMu.Lock()
	contTurn, sendErr := target.sendLocked(ctx, ports.ChatUserMessage{
		Continuation:    true,
		ContinueTurnID:  stoppedTurnID,
		ClientMessageID: clientMessageID,
		AuthoredByUser:  req.SenderSessionID == "",
		SenderSessionID: req.SenderSessionID,
	}, false, nil, nil, nil)
	target.endSwitchContinuePause()
	target.sendMu.Unlock()
	if sendErr != nil {
		return SwitchAndContinueResult{}, sendErr
	}

	return SwitchAndContinueResult{
		Harness:              targetHarness,
		Settings:             target.Settings(),
		ConfigOptions:        opts,
		Turn:                 &contTurn,
		Outcome:              "switched_and_continued",
		Continued:            true,
		PreservedQueuedCount: queuedCount,
	}, nil
}

func (s *Service) switchModelAndContinueSameAgent(
	ctx context.Context,
	id domain.SessionID,
	record domain.SessionRecord,
	conversation domain.ConversationRecord,
	req SwitchAndContinueRequest,
	clientMessageID string,
) (SwitchAndContinueResult, error) {
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	defer release()

	if err := controller.settingsGate.lock(ctx); err != nil {
		return SwitchAndContinueResult{}, err
	}
	defer controller.settingsGate.unlock()

	pending, err := s.store.HasPendingConversationInteractions(ctx, conversation.ID)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	if pending {
		return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalPendingInteraction,
			Detail: "answer the pending approval or question before switching models",
		}
	}

	nextSettings, err := s.validateSameAgentSwitch(ctx, record, controller, req)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}

	controller.sendMu.Lock()
	providerID, checkErr := controller.expectedSwitchTurn(ctx, req.ExpectedTurnID)
	if checkErr != nil {
		if !controller.busy() {
			turn, err := s.store.TurnByID(ctx, req.ExpectedTurnID)
			if err == nil && turn.ConversationID == conversation.ID && turn.State == domain.TurnStateCompleted {
				controller.sendMu.Unlock()
				return SwitchAndContinueResult{Harness: record.Harness, Settings: controller.Settings(), Outcome: "already_completed", PreservedQueuedCount: s.countQueuedTurns(ctx, conversation.ID)}, nil
			}
		}
		controller.sendMu.Unlock()
		return SwitchAndContinueResult{}, checkErr
	}
	done := controller.beginSwitchContinuePause()
	controller.sendMu.Unlock()
	defer func() {
		controller.sendMu.Lock()
		defer controller.sendMu.Unlock()
		if controller.endSwitchContinuePause() {
			replayCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
			defer cancel()
			if err := controller.drainLocked(replayCtx, true); err != nil {
				controller.log.Warn("failed to replay deferred drain after switch-and-continue", "session", id, "error", err)
			}
		}
	}()

	tracked, err := controller.interruptSwitchTurn(ctx, req.ExpectedTurnID, providerID, done)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	if controller.busy() {
		return SwitchAndContinueResult{}, ErrTurnRunning
	}
	before, nativeMode := controller.Settings(), nativeModeChoice(ctx, controller)
	updatedOpts, err := s.applySameAgentSwitchSettings(ctx, record, controller, req, nextSettings)
	if err != nil {
		return SwitchAndContinueResult{}, errors.Join(err, s.restoreMode(ctx, controller, before, nativeMode))
	}

	queuedCount := s.countQueuedTurns(ctx, conversation.ID)
	if tracked.State != domain.TurnStateInterrupted || !continuationRelevantTurn(tracked) {
		outcome := "switched_without_continuation"
		if tracked.State == domain.TurnStateCompleted {
			outcome = "already_completed"
		}
		controller.endSwitchContinuePause()
		_ = controller.drainLocked(ctx, true)
		return SwitchAndContinueResult{
			Harness:              record.Harness,
			Settings:             controller.Settings(),
			ConfigOptions:        updatedOpts,
			Outcome:              outcome,
			Continued:            false,
			PreservedQueuedCount: queuedCount,
		}, nil
	}

	contTurn, sendErr := controller.sendLocked(ctx, ports.ChatUserMessage{
		Continuation:    true,
		ContinueTurnID:  tracked.ID,
		ClientMessageID: clientMessageID,
		AuthoredByUser:  req.SenderSessionID == "",
		SenderSessionID: req.SenderSessionID,
	}, false, nil, nil, nil)
	if sendErr != nil {
		return SwitchAndContinueResult{}, errors.Join(sendErr, s.restoreMode(ctx, controller, before, nativeMode))
	}

	return SwitchAndContinueResult{
		Harness:              record.Harness,
		Settings:             controller.Settings(),
		ConfigOptions:        updatedOpts,
		Turn:                 &contTurn,
		Outcome:              "switched_and_continued",
		Continued:            true,
		PreservedQueuedCount: queuedCount,
	}, nil
}

// SetModel moves an open chat to model for its next turn, as the model picker
// does. An effort the model does not offer, or an empty one, becomes the model's
// default where the provider names one. A chat that already holds clientMessageID
// is left alone: that turn was delivered, so a failure here must not send its
// caller elsewhere. A failed change puts the chat's previous choices back.
func (s *Service) SetModel(ctx context.Context, id domain.SessionID, model, effort, clientMessageID string) error {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return err
	}
	if delivered, err := s.HasChatMessage(ctx, id, clientMessageID); err != nil || delivered {
		return err
	}
	controller, release, err := s.admitController(ctx, id, wakeForSettings)
	if err != nil {
		return err
	}
	defer release()
	defer controller.settingsGate.unlock()

	previous := controller.Settings()
	if lister, ok := controller.conv.(ports.ChatModelLister); ok {
		models, err := lister.ListModels(ctx)
		if err != nil {
			controller.log.Warn("change chat model without the provider's effort levels", "session", id, "error", err)
		}
		for _, offered := range models {
			if offered.ID == model && !slices.Contains(offered.Efforts, effort) {
				effort = offered.DefaultEffort
			}
		}
	}
	if previous.Model == model && effort != "" && previous.ReasoningEffort == effort {
		return nil
	}
	// "default" is applied only where the provider offers it as a choice.
	req := SwitchAndContinueRequest{Model: model, ReasoningEffort: cmp.Or(effort, "default"), PermissionMode: previous.ApprovalMode}
	if model != previous.Model {
		if _, err := s.validateSameAgentSwitch(ctx, record, controller, SwitchAndContinueRequest{Model: model, ReasoningEffort: effort}); err != nil {
			return err
		}
	}
	next := previous
	next.Model, next.ReasoningEffort = model, effort
	// A turn must not start on the settings between the two provider writes.
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	options, err := s.applySameAgentSwitchSettings(ctx, record, controller, req, next)
	if err == nil {
		err = s.keepOfferedEffort(ctx, controller, domain.SessionConversationOwner(id), options)
	}
	if err != nil {
		restoreCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
		defer cancel()
		back := SwitchAndContinueRequest{Model: previous.Model, ReasoningEffort: previous.ReasoningEffort, PermissionMode: previous.ApprovalMode}
		_, restoreErr := s.applySameAgentSwitchSettings(restoreCtx, record, controller, back, previous)
		return errors.Join(err, restoreErr)
	}
	return nil
}

// keepOfferedEffort replaces a saved effort the provider does not offer, or an
// empty one, with the one it is using, so the chat reports what the next turn runs.
func (s *Service) keepOfferedEffort(ctx context.Context, controller *Controller, owner domain.ConversationOwner, options []ports.ChatConfigOption) error {
	settings := controller.Settings()
	for _, option := range options {
		if option.Category != "thought_level" && option.ID != "effort" || option.Type != ports.ChatConfigOptionSelect {
			continue
		}
		if slices.ContainsFunc(option.Choices, func(c ports.ChatConfigOptionChoice) bool { return c.Value == settings.ReasoningEffort }) {
			return nil
		}
		current := option.Current.Select
		if current == "default" {
			current = ""
		}
		if settings.ReasoningEffort == current {
			return nil
		}
		settings.ReasoningEffort = current
		_, err := s.setTurnSettingsLocked(ctx, controller, owner, settings)
		return err
	}
	return nil
}

func (s *Service) validateSameAgentSwitch(
	ctx context.Context,
	record domain.SessionRecord,
	controller *Controller,
	req SwitchAndContinueRequest,
) (domain.ConversationSettings, error) {
	next := controller.Settings()
	if req.Model != "" {
		next.Model = strings.TrimSpace(req.Model)
	}
	if req.ReasoningEffort != "" {
		next.ReasoningEffort = strings.TrimSpace(req.ReasoningEffort)
	}
	if req.PermissionMode != "" {
		if !req.PermissionMode.Valid() {
			return domain.ConversationSettings{}, apierr.Invalid("CHAT_APPROVAL_MODE_INVALID", fmt.Sprintf("unknown approval mode %q", req.PermissionMode), nil)
		}
		next.ApprovalMode = req.PermissionMode
	}
	if req.FastMode != nil {
		next.FastMode = *req.FastMode
	}
	if req.PlanMode != nil {
		next.PlanMode = *req.PlanMode
	}
	if req.AutoCompactWindow != "" {
		next.AutoCompactWindow = strings.TrimSpace(req.AutoCompactWindow)
	}

	owner := domain.SessionConversationOwner(record.ID)
	previous := controller.Settings()
	if owner.Kind == domain.ConversationOwnerReview && next.ApprovalMode != previous.ApprovalMode {
		return domain.ConversationSettings{}, ErrReviewerPermissionsFixed
	}
	if owner.Kind == domain.ConversationOwnerSession && next.ApprovalMode != previous.ApprovalMode {
		fixed, err := s.sessionPermissionsFixed(ctx, controller)
		if err != nil {
			return domain.ConversationSettings{}, err
		}
		if fixed {
			return domain.ConversationSettings{}, ErrOrchestratorPermissionsFixed
		}
	}
	if next.AutoCompactWindow != previous.AutoCompactWindow {
		if problem := domain.AutoCompactWindowProblem(controller.harness, next.AutoCompactWindow); problem != "" {
			return domain.ConversationSettings{}, apierr.Invalid("AUTO_COMPACT_WINDOW_UNSUPPORTED", problem, nil)
		}
	}
	if next.FastMode && !previous.FastMode && !domain.CanUseFastMode(controller.harness) {
		return domain.ConversationSettings{}, apierr.Invalid("FAST_MODE_UNSUPPORTED", fmt.Sprintf("%s has no Fast mode", controller.harness), nil)
	}
	if next.Model != "" {
		if validator, ok := controller.conv.(ports.ChatModelSwitchValidator); ok {
			if err := validator.ValidateModelSwitch(ctx, next.Model); err != nil {
				return domain.ConversationSettings{}, err
			}
		}
	}

	effective := next
	if len(req.ConfigOptions) > 0 {
		lister, ok := controller.conv.(ports.ChatConfigOptionController)
		if !ok {
			return domain.ConversationSettings{}, ErrConfigOptionsUnsupported
		}
		options, err := lister.ListConfigOptions(ctx)
		if err != nil {
			return domain.ConversationSettings{}, err
		}
		if native := nativeModeApproval(record.Harness, options, req.ConfigOptions); native != "" {
			effective.ApprovalMode = native
		}
		for configID, val := range req.ConfigOptions {
			if record.Harness == domain.HarnessCopilot {
				if err := copilotConfigOptionAllowed(configID, val); err != nil {
					return domain.ConversationSettings{}, err
				}
			}
			if configID == "model" && val.Boolean == nil && val.Select != "" {
				if validator, ok := controller.conv.(ports.ChatModelSwitchValidator); ok {
					if err := validator.ValidateModelSwitch(ctx, val.Select); err != nil {
						return domain.ConversationSettings{}, err
					}
				}
			}
			found := false
			for _, opt := range options {
				if opt.ID != configID {
					continue
				}
				found = true
				switch opt.Type {
				case ports.ChatConfigOptionSelect:
					if val.Boolean != nil {
						return domain.ConversationSettings{}, errors.Errorf("%w: config option %q requires a select value", ports.ErrChatConfigOptionInvalid, configID)
					}
					if !slices.ContainsFunc(opt.Choices, func(c ports.ChatConfigOptionChoice) bool {
						return c.Value == val.Select && c.UnavailableReason == ""
					}) {
						return domain.ConversationSettings{}, errors.Errorf("%w: config option %q does not accept %q", ports.ErrChatConfigOptionInvalid, configID, val.Select)
					}
				case ports.ChatConfigOptionBoolean:
					if val.Boolean == nil {
						return domain.ConversationSettings{}, errors.Errorf("%w: config option %q requires a boolean value", ports.ErrChatConfigOptionInvalid, configID)
					}
				default:
					return domain.ConversationSettings{}, errors.Errorf("%w: config option %q has unsupported type %q", ports.ErrChatConfigOptionInvalid, configID, opt.Type)
				}
				break
			}
			if !found {
				return domain.ConversationSettings{}, errors.Errorf("%w: unknown config option %q", ports.ErrChatConfigOptionInvalid, configID)
			}
		}
	}
	if err := validateChangedSettings(controller.conv, previous, effective); err != nil {
		return domain.ConversationSettings{}, err
	}
	return next, nil
}

// nativeModeApproval is the permission mode a picked native mode stands for, or "" when it stands for none.
func nativeModeApproval(harness domain.AgentHarness, options []ports.ChatConfigOption, picks map[string]ports.ChatConfigOptionValue) domain.PermissionMode {
	for _, opt := range permissionConfigOptions(harness, options) {
		if opt.ID != "mode" {
			continue
		}
		for _, choice := range opt.Choices {
			if choice.Value == picks["mode"].Select {
				return choice.PermissionMode
			}
		}
	}
	return ""
}

func (s *Service) applySameAgentSwitchSettings(
	ctx context.Context,
	record domain.SessionRecord,
	controller *Controller,
	req SwitchAndContinueRequest,
	next domain.ConversationSettings,
) ([]ports.ChatConfigOption, error) {
	owner := domain.SessionConversationOwner(record.ID)
	// The mode goes last: it stays as it was when anything before it is refused.
	next.ApprovalMode = controller.Settings().ApprovalMode
	if _, err := s.setTurnSettingsLocked(ctx, controller, owner, next); err != nil {
		return nil, err
	}

	var opts []ports.ChatConfigOption
	modelOptionSpecified := false
	effortOptionSpecified := false
	modeOptionSpecified := false
	modeOptionSetsApproval := false
	if configurer, ok := controller.conv.(ports.ChatConfigOptionController); ok {
		listed, listErr := configurer.ListConfigOptions(ctx)
		if listErr == nil {
			for configID := range req.ConfigOptions {
				for _, opt := range listed {
					if opt.ID != configID {
						continue
					}
					if opt.Category == "model" || opt.ID == "model" {
						modelOptionSpecified = true
					}
					if opt.Category == "thought_level" || opt.ID == "thought_level" || opt.ID == "reasoning_effort" {
						effortOptionSpecified = true
					}
					if opt.ID == "mode" {
						modeOptionSpecified = true
					}
					break
				}
			}
			modeOptionSetsApproval = nativeModeApproval(record.Harness, listed, req.ConfigOptions) != ""
			// Sync native model before dependent config options (such as reasoning
			// effort) so later option writes read the new model from the catalog.
			if !modelOptionSpecified && req.Model != "" {
				var changed bool
				syncOpts, syncChanged, syncErr := s.syncSelectConfigOption(ctx, record, controller, listed, req.Model, func(opt ports.ChatConfigOption) bool {
					return opt.Category == "model" || opt.ID == "model"
				})
				if syncErr != nil {
					return nil, syncErr
				}
				changed = syncChanged
				if changed {
					opts = syncOpts
					if len(syncOpts) > 0 {
						listed = syncOpts
					}
				}
			}
			if len(req.ConfigOptions) > 0 {
				// Apply "model" before dependent config options like reasoning effort so
				// providers that rebuild dependent choices on model changes stay valid.
				keys := make([]string, 0, len(req.ConfigOptions))
				for key := range req.ConfigOptions {
					keys = append(keys, key)
				}
				slices.SortFunc(keys, func(a, b string) int {
					if a == "model" && b != "model" {
						return -1
					}
					if b == "model" && a != "model" {
						return 1
					}
					return cmp.Compare(a, b)
				})
				for _, configID := range keys {
					set, err := s.setConfigOptionLocked(ctx, record, controller, configID, req.ConfigOptions[configID])
					if err != nil {
						return nil, err
					}
					opts = set
				}
				if len(opts) > 0 {
					listed = opts
				}
			}
			if !effortOptionSpecified && req.ReasoningEffort != "" {
				effortOpts, effortChanged, effortErr := s.syncSelectConfigOption(ctx, record, controller, listed, req.ReasoningEffort, func(opt ports.ChatConfigOption) bool {
					return opt.Category == "thought_level" || opt.ID == "thought_level" || opt.ID == "reasoning_effort"
				})
				if effortErr != nil {
					return nil, effortErr
				}
				if effortChanged {
					opts = effortOpts
					if len(effortOpts) > 0 {
						listed = effortOpts
					}
				}
			}
			// Keep an explicit permission mode from being overwritten by the
			// provider catalog echoed during model or effort updates.
			if !modeOptionSpecified && req.PermissionMode != "" {
				for _, opt := range permissionConfigOptions(record.Harness, listed) {
					if opt.ID != "mode" || opt.Type != ports.ChatConfigOptionSelect {
						continue
					}
					for _, choice := range opt.Choices {
						if choice.PermissionMode != req.PermissionMode || choice.UnavailableReason != "" {
							continue
						}
						if opt.Current.Select != choice.Value {
							modeOpts, modeErr := s.setConfigOptionLocked(ctx, record, controller, opt.ID, ports.ChatConfigOptionValue{Select: choice.Value})
							if modeErr != nil {
								return nil, modeErr
							}
							if len(modeOpts) > 0 {
								opts = modeOpts
								listed = modeOpts
							}
						}
						break
					}
					break
				}
			}
			if len(opts) == 0 {
				opts = composerConfigOptions(record.Harness, listed)
			}
		} else if len(req.ConfigOptions) > 0 {
			return nil, listErr
		}
	} else if len(req.ConfigOptions) > 0 {
		return nil, ErrConfigOptionsUnsupported
	}
	if current := controller.Settings(); !modeOptionSetsApproval && req.PermissionMode != "" && current.ApprovalMode != req.PermissionMode {
		current.ApprovalMode = req.PermissionMode
		if _, err := s.setTurnSettingsLocked(ctx, controller, owner, current); err != nil {
			return nil, err
		}
	}
	return opts, nil
}

func (s *Service) syncSelectConfigOption(
	ctx context.Context,
	record domain.SessionRecord,
	controller *Controller,
	listed []ports.ChatConfigOption,
	targetValue string,
	matches func(ports.ChatConfigOption) bool,
) ([]ports.ChatConfigOption, bool, error) {
	if targetValue == "" {
		return nil, false, nil
	}
	for _, opt := range listed {
		if !matches(opt) || opt.Type != ports.ChatConfigOptionSelect || opt.Current.Select == targetValue {
			continue
		}
		if !slices.ContainsFunc(opt.Choices, func(c ports.ChatConfigOptionChoice) bool { return c.Value == targetValue }) {
			continue
		}
		opts, err := s.setConfigOptionLocked(ctx, record, controller, opt.ID, ports.ChatConfigOptionValue{Select: targetValue})
		if err != nil {
			return nil, false, err
		}
		return opts, true, nil
	}
	return nil, false, nil
}

func (s *Service) countQueuedTurns(ctx context.Context, conversationID string) int {
	queued, err := s.store.ListQueuedBatch(ctx, conversationID, 0)
	if err != nil {
		return 0
	}
	return len(queued)
}
