package chat

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const switchContinueClientPrefix = "switch-continue:"

// SwitchAndContinueRequest specifies the target model/settings (and optional
// target harness) for an explicit mid-turn switch-and-continue operation.
type SwitchAndContinueRequest struct {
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

	outcomeKey := string(id) + "\x00" + key
	if cached, ok := s.switchContinueOutcomes.Load(outcomeKey); ok {
		if cachedRes, valid := cached.(SwitchAndContinueResult); valid {
			res := cloneSwitchContinueResult(cachedRes)
			res.AlreadyApplied = true
			return res, nil
		}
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
		s.switchContinueOutcomes.Store(outcomeKey, cloneSwitchContinueResult(res))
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
	if targetHarness != record.Harness {
		res, switchErr := s.switchAgentAndContinue(ctx, id, conversation, req, targetHarness, clientMessageID)
		if switchErr == nil {
			s.switchContinueOutcomes.Store(outcomeKey, cloneSwitchContinueResult(res))
		}
		return res, switchErr
	}

	res, sameErr := s.switchModelAndContinueSameAgent(ctx, id, record, conversation, req, clientMessageID)
	if sameErr == nil {
		s.switchContinueOutcomes.Store(outcomeKey, cloneSwitchContinueResult(res))
	}
	return res, sameErr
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

	stoppedTurnID := s.findLatestInterruptedTurnID(ctx, conversation.ID, "")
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
		AuthoredByUser:  true,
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

	// Capture currently running turn before interrupting so we can tell whether
	// it completed on its own before the interrupt landed.
	controller.sendMu.Lock()
	pendingProviderTurnID := controller.pendingTurnID
	visibleRunning, err := s.store.ListVisibleRunningTurnProviderIDs(ctx, conversation.ID)
	if err != nil {
		controller.sendMu.Unlock()
		return SwitchAndContinueResult{}, err
	}
	trackedTurnID := s.findTurnIDByProviderID(ctx, conversation.ID, pendingProviderTurnID)
	if trackedTurnID == "" && len(visibleRunning) > 0 {
		trackedTurnID = s.findTurnIDByProviderID(ctx, conversation.ID, visibleRunning[0])
	}

	wasRunning := pendingProviderTurnID != "" || len(visibleRunning) > 0
	var doneCh chan struct{}
	lockedEndPause := false
	if wasRunning {
		doneCh = controller.beginSwitchContinuePause()
		defer func() {
			if lockedEndPause {
				return
			}
			controller.sendMu.Lock()
			if controller.endSwitchContinuePause() {
				replayCtx, cancelReplay := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
				drainErr := controller.drainLocked(replayCtx, true)
				cancelReplay()
				if drainErr != nil {
					controller.log.Warn("failed to replay deferred drain after switch-and-continue", "session", id, "error", drainErr)
				}
			}
			controller.sendMu.Unlock()
		}()
	}
	controller.sendMu.Unlock()

	if pendingProviderTurnID != "" {
		if controller.awaitTurnAcknowledged(ctx, pendingProviderTurnID) {
			controller.sendMu.Lock()
			stillPendingBeforeInterrupt := controller.pendingTurnID == pendingProviderTurnID
			pendingInteraction, pendingErr := s.store.HasPendingConversationInteractions(ctx, conversation.ID)
			if pendingErr != nil {
				controller.sendMu.Unlock()
				return SwitchAndContinueResult{}, pendingErr
			}
			if pendingInteraction {
				controller.sendMu.Unlock()
				return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
					Kind:   domain.ProviderSwitchRefusalPendingInteraction,
					Detail: "answer the pending approval or question before switching models",
				}
			}
			waitForTurnDone := false
			waitForDriverIdle := false
			reconcileAfterIdle := false
			if stillPendingBeforeInterrupt {
				if interruptErr := controller.conv.Interrupt(ctx, pendingProviderTurnID); interruptErr != nil {
					if errors.Is(interruptErr, ports.ErrChatNoActiveTurn) {
						if _, hasWaiter := controller.conv.(ports.ChatTurnIdleWaiter); hasWaiter {
							waitForDriverIdle = true
							reconcileAfterIdle = true
						} else {
							latestVisible, listErr := s.store.ListVisibleRunningTurnProviderIDs(ctx, conversation.ID)
							if listErr != nil {
								controller.sendMu.Unlock()
								return SwitchAndContinueResult{}, listErr
							}
							if recErr := controller.reconcileInterruptedTurnsPreservingQueueLocked(ctx, pendingProviderTurnID, latestVisible); recErr != nil {
								controller.sendMu.Unlock()
								return SwitchAndContinueResult{}, recErr
							}
						}
					} else {
						controller.sendMu.Unlock()
						return SwitchAndContinueResult{}, errors.Errorf("interrupt running turn before model switch: %w", interruptErr)
					}
				} else if doneCh != nil {
					waitForTurnDone = true
					waitForDriverIdle = true
				}
			}
			controller.sendMu.Unlock()
			if waitForTurnDone {
				select {
				case <-doneCh:
				case <-ctx.Done():
					return SwitchAndContinueResult{}, ctx.Err()
				}
			}
			if waitForDriverIdle {
				if waiter, ok := controller.conv.(ports.ChatTurnIdleWaiter); ok {
					if err := waiter.WaitTurnIdle(ctx); err != nil {
						return SwitchAndContinueResult{}, err
					}
				}
			}
			if reconcileAfterIdle {
				if doneCh != nil {
					select {
					case <-doneCh:
					case <-ctx.Done():
						return SwitchAndContinueResult{}, ctx.Err()
					case <-time.After(100 * time.Millisecond):
					}
				}
				controller.sendMu.Lock()
				if controller.pendingTurnID == pendingProviderTurnID {
					latestVisible, listErr := s.store.ListVisibleRunningTurnProviderIDs(ctx, conversation.ID)
					if listErr != nil {
						controller.sendMu.Unlock()
						return SwitchAndContinueResult{}, listErr
					}
					if recErr := controller.reconcileInterruptedTurnsPreservingQueueLocked(ctx, pendingProviderTurnID, latestVisible); recErr != nil {
						controller.sendMu.Unlock()
						return SwitchAndContinueResult{}, recErr
					}
				}
				controller.sendMu.Unlock()
			}
		}
	} else if len(visibleRunning) > 0 {
		return SwitchAndContinueResult{}, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalBusy,
			Detail: "a background child turn is still running; wait for it to finish before switching models",
		}
	}

	// Re-acquire sendMu while pauseDrainForSwitch holds off any background drain
	// so new settings take effect cleanly before either continuation or queued turns run.
	controller.sendMu.Lock()
	defer func() {
		if !lockedEndPause {
			if controller.endSwitchContinuePause() {
				replayCtx, cancelReplay := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
				drainErr := controller.drainLocked(replayCtx, true)
				cancelReplay()
				if drainErr != nil {
					controller.log.Warn("failed to replay deferred drain after switch-and-continue", "session", id, "error", drainErr)
				}
			}
			lockedEndPause = true
		}
		controller.sendMu.Unlock()
	}()

	updatedSettings, updatedOpts, err := s.applySameAgentSwitchSettings(ctx, record, controller, req, nextSettings)
	if err != nil {
		return SwitchAndContinueResult{}, err
	}

	queuedCount := s.countQueuedTurns(ctx, conversation.ID)
	trackedCompleted := false
	if trackedTurnID != "" {
		if turn, turnErr := s.store.TurnByID(ctx, trackedTurnID); turnErr == nil && turn.State == domain.TurnStateCompleted {
			trackedCompleted = true
		}
	}

	stoppedTurnID := ""
	if !trackedCompleted {
		stoppedTurnID = s.findLatestInterruptedTurnID(ctx, conversation.ID, trackedTurnID)
	}

	if !wasRunning && stoppedTurnID == "" {
		trackedCompleted = s.latestRelevantTurnCompleted(ctx, conversation.ID)
	}

	if trackedCompleted || stoppedTurnID == "" {
		controller.endSwitchContinuePause()
		lockedEndPause = true
		outcome := "switched_without_continuation"
		if trackedCompleted {
			outcome = "already_completed"
		}
		_ = controller.drainLocked(ctx, true)
		return SwitchAndContinueResult{
			Harness:              record.Harness,
			Settings:             updatedSettings,
			ConfigOptions:        updatedOpts,
			Outcome:              outcome,
			Continued:            false,
			PreservedQueuedCount: queuedCount,
		}, nil
	}

	contTurn, sendErr := controller.sendLocked(ctx, ports.ChatUserMessage{
		Continuation:    true,
		ContinueTurnID:  stoppedTurnID,
		ClientMessageID: clientMessageID,
		AuthoredByUser:  true,
	}, false, nil, nil, nil)
	controller.endSwitchContinuePause()
	lockedEndPause = true
	if sendErr != nil {
		return SwitchAndContinueResult{}, sendErr
	}

	return SwitchAndContinueResult{
		Harness:              record.Harness,
		Settings:             updatedSettings,
		ConfigOptions:        updatedOpts,
		Turn:                 &contTurn,
		Outcome:              "switched_and_continued",
		Continued:            true,
		PreservedQueuedCount: queuedCount,
	}, nil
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

	if len(req.ConfigOptions) > 0 {
		lister, ok := controller.conv.(ports.ChatConfigOptionController)
		if !ok {
			return domain.ConversationSettings{}, ErrConfigOptionsUnsupported
		}
		options, err := lister.ListConfigOptions(ctx)
		if err != nil {
			return domain.ConversationSettings{}, err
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
	_ = owner
	return next, nil
}

func (s *Service) applySameAgentSwitchSettings(
	ctx context.Context,
	record domain.SessionRecord,
	controller *Controller,
	req SwitchAndContinueRequest,
	next domain.ConversationSettings,
) (domain.ConversationSettings, []ports.ChatConfigOption, error) {
	owner := domain.SessionConversationOwner(record.ID)
	updated, err := s.setTurnSettingsLocked(ctx, controller, owner, next)
	if err != nil {
		return domain.ConversationSettings{}, nil, err
	}

	var opts []ports.ChatConfigOption
	modelOptionSpecified := false
	effortOptionSpecified := false
	modeOptionSpecified := false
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
			// Sync native model before dependent config options (such as reasoning
			// effort) so later option writes read the new model from the catalog.
			if !modelOptionSpecified && req.Model != "" {
				var changed bool
				syncOpts, syncUpdated, syncChanged, syncErr := s.syncSelectConfigOption(ctx, record, controller, listed, req.Model, func(opt ports.ChatConfigOption) bool {
					return opt.Category == "model" || opt.ID == "model"
				})
				if syncErr != nil {
					return domain.ConversationSettings{}, nil, syncErr
				}
				changed = syncChanged
				if changed {
					opts = syncOpts
					updated = syncUpdated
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
					opts, err = s.setConfigOptionLocked(ctx, record, controller, configID, req.ConfigOptions[configID])
					if err != nil {
						return domain.ConversationSettings{}, nil, err
					}
				}
				updated = controller.Settings()
				if len(opts) > 0 {
					listed = opts
				}
			}
			if !effortOptionSpecified && req.ReasoningEffort != "" {
				effortOpts, effortUpdated, effortChanged, effortErr := s.syncSelectConfigOption(ctx, record, controller, listed, req.ReasoningEffort, func(opt ports.ChatConfigOption) bool {
					return opt.Category == "thought_level" || opt.ID == "thought_level" || opt.ID == "reasoning_effort"
				})
				if effortErr != nil {
					return domain.ConversationSettings{}, nil, effortErr
				}
				if effortChanged {
					opts = effortOpts
					updated = effortUpdated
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
								return domain.ConversationSettings{}, nil, modeErr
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
				current := controller.Settings()
				if current.ApprovalMode != req.PermissionMode {
					current.ApprovalMode = req.PermissionMode
					restored, restoreErr := s.setTurnSettingsLocked(ctx, controller, owner, current)
					if restoreErr != nil {
						return domain.ConversationSettings{}, nil, restoreErr
					}
					updated = restored
				} else {
					updated = current
				}
			}
			if len(opts) == 0 {
				opts = composerConfigOptions(record.Harness, listed)
			}
		} else if len(req.ConfigOptions) > 0 {
			return domain.ConversationSettings{}, nil, listErr
		}
	} else if len(req.ConfigOptions) > 0 {
		return domain.ConversationSettings{}, nil, ErrConfigOptionsUnsupported
	}
	return updated, opts, nil
}

func (s *Service) syncSelectConfigOption(
	ctx context.Context,
	record domain.SessionRecord,
	controller *Controller,
	listed []ports.ChatConfigOption,
	targetValue string,
	matches func(ports.ChatConfigOption) bool,
) ([]ports.ChatConfigOption, domain.ConversationSettings, bool, error) {
	if targetValue == "" {
		return nil, controller.Settings(), false, nil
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
			return nil, domain.ConversationSettings{}, false, err
		}
		return opts, controller.Settings(), true, nil
	}
	return nil, controller.Settings(), false, nil
}

func (s *Service) countQueuedTurns(ctx context.Context, conversationID string) int {
	queued, err := s.store.ListQueuedBatch(ctx, conversationID, 0)
	if err != nil {
		return 0
	}
	return len(queued)
}

func (s *Service) findTurnIDByProviderID(ctx context.Context, conversationID, providerTurnID string) string {
	if providerTurnID == "" {
		return ""
	}
	turn, err := s.store.TurnByProviderID(ctx, conversationID, providerTurnID)
	if err != nil {
		return ""
	}
	return turn.ID
}

func (s *Service) findLatestInterruptedTurnID(ctx context.Context, conversationID, preferredTurnID string) string {
	if s.reader == nil {
		return ""
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return ""
	}
	if preferredTurnID != "" {
		for _, turn := range rows.Turns {
			if turn.ID == preferredTurnID && turn.State == domain.TurnStateInterrupted && continuationRelevantTurn(turn) {
				return turn.ID
			}
		}
	}
	for i := len(rows.Turns) - 1; i >= 0; i-- {
		turn := rows.Turns[i]
		if !continuationRelevantTurn(turn) || turn.State == domain.TurnStateQueued {
			continue
		}
		if turn.State == domain.TurnStateInterrupted {
			return turn.ID
		}
		return ""
	}
	return ""
}

func (s *Service) latestRelevantTurnCompleted(ctx context.Context, conversationID string) bool {
	if s.reader == nil {
		return false
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return false
	}
	for i := len(rows.Turns) - 1; i >= 0; i-- {
		turn := rows.Turns[i]
		if !continuationRelevantTurn(turn) || turn.State == domain.TurnStateQueued {
			continue
		}
		return turn.State == domain.TurnStateCompleted
	}
	return false
}

func cloneSwitchContinueResult(res SwitchAndContinueResult) SwitchAndContinueResult {
	if res.Turn != nil {
		copyTurn := *res.Turn
		res.Turn = &copyTurn
	}
	if len(res.ConfigOptions) > 0 {
		res.ConfigOptions = slices.Clone(res.ConfigOptions)
	}
	return res
}
