package chat

import (
	"context"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

// CancelQueuedTurn retains the desktop chat contract.
func (c *Controller) CancelQueuedTurn(ctx context.Context, turnID string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, Cancel: c.store.CancelQueuedTurnByID, Reorder: c.store.ReorderQueuedTurns, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).CancelQueuedTurn(ctx, turnID)
}

// EditQueuedTurn retains the desktop chat contract.
func (c *Controller) EditQueuedTurn(ctx context.Context, turnID string, edit chatflow.QueuedMessageEdit) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, Cancel: c.store.CancelQueuedTurnByID, Reorder: c.store.ReorderQueuedTurns, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).EditQueuedTurn(ctx, turnID, edit)
}

// ReorderQueuedTurns retains the desktop chat contract.
func (c *Controller) ReorderQueuedTurns(ctx context.Context, turnIDs []string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, Cancel: c.store.CancelQueuedTurnByID, Reorder: c.store.ReorderQueuedTurns, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).ReorderQueuedTurns(ctx, turnIDs)
}

func (c *Controller) sendLocked(ctx context.Context, msg ports.ChatUserMessage, queueWhenBusy bool, providerOverride *ports.ChatUserMessage, followers, followerClientIDs []string) (domain.ConversationTurn, error) {
	sender := chatflow.Sender{
		Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID, ReviewID: c.reviewID},
		Store: c.store, Logger: c.log,
		Operations: chatflow.SendOperations{Record: c.recordMessage,
			State:            c.deliveryState,
			WaitingForResume: c.waitingForResume, Blocked: c.sendBlocked, PrepareContinuation: c.prepareContinuation,
			Now: c.now, NewID: c.newID, QueueHeld: c.queueHeld, NeedsRefresh: c.needsEndpointRefresh,
			SetSending: c.setSendingTurn, ClearSending: c.clearSendingTurn, ProviderImages: c.providerImages,
			IntakeRecorded: func() { c.pendingResume = nil },
			Queued: func(clientID, turnID string) {
				c.mu.Lock()
				defer c.mu.Unlock()
				c.log.Info("chat send queued behind busy controller", "session", c.sessionID, "clientMessageId", clientID, "turn", turnID, "pendingTurn", c.pendingTurnID, "compactionPending", c.compactionPending, "state", c.state)
			},
			FitMessage: c.fitAgentMessage, Drain: c.drainLocked, Dispatch: c.dispatch,
		},
	}
	return sender.Send(ctx, msg, queueWhenBusy, providerOverride, followers, followerClientIDs)
}

type controllerHandoff = chatflow.Handoff

const (
	controllerHandoffNone               = chatflow.HandoffNone
	controllerHandoffInterfaceDrain     = chatflow.HandoffDrain
	controllerHandoffInterfaceInterrupt = chatflow.HandoffInterrupt
	controllerHandoffIdleBranch         = chatflow.HandoffIdleBranch
	controllerHandoffHibernate          = chatflow.HandoffHibernate
)

type queueStop = chatflow.QueueStop

func (c *Controller) drainLockedWithOptions(ctx context.Context, allowDispatch bool, limit int, checkEndpointRefresh bool) error {
	var switchAgent func()
	if c.queuedSwitch != nil {
		switchAgent = func() { c.queuedSwitch(c.sessionID) }
	}
	drainer := chatflow.Drainer{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID}, Store: c.store, Logger: c.log, Operations: chatflow.DrainOperations{
		Begin: func(allow bool) chatflow.DrainState {
			c.mu.Lock()
			defer c.mu.Unlock()
			if c.pauseDrainForSwitch && allow {
				c.deferredDrainForSwitch = true
			}
			c.queuedSwitchAsked = false
			return chatflow.DrainState{PauseDrain: c.pauseDrainForSwitch, Stops: slices.Clone(c.queueStops), Busy: c.pendingTurnID != "", Handoff: c.handoff}
		},
		RemoveStop: c.removeQueueStop, Refresh: c.requestEndpointRefreshLocked, WaitingForResume: c.waitingForResume, QueueHeld: c.queueHeld, Blocked: c.sendBlocked,
		DropStale: c.dropStaleQueuedAutomation, UserFirst: c.putsUserFirst, OrderUserFirst: c.userPriority().OrderUserFirst,
		PrepareSwitch: func(next chatflow.QueuedTurn) bool {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.queuedSwitchAsked = next.ProviderSwitchJSON != ""
			if c.stopCleanups > 0 {
				c.queuedSwitchDeferred = true
				return false
			}
			return true
		},
		Switch: switchAgent, CancelDisabled: c.cancelDisabledReviewTurnsInPreview, BatchInput: c.queuedBatchInput, Dispatch: c.dispatch, Now: c.now,
	}}
	return drainer.Drain(ctx, allowDispatch, limit, checkEndpointRefresh)
}

func (c *Controller) retryTurnLocked(ctx context.Context, turnID string, armVersion *int64, resolution string) (domain.ConversationTurn, error) {
	var autoResume func(context.Context, chatflow.StoredMessage, string, string, int64, time.Time) (bool, error)
	if store, ok := c.store.(usageLimitStore); ok {
		autoResume = func(ctx context.Context, msg chatflow.StoredMessage, newID, sourceID string, version int64, now time.Time) (bool, error) {
			return store.AppendAutoResumeRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, msg, newID, sourceID, version, now)
		}
	}
	retry := chatflow.Retrier{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID, ReviewID: c.reviewID}, Store: c.store, Operations: chatflow.RetryOperations{Record: c.recordRetry,
		State: c.deliveryState, Blocked: c.sendBlocked, Continuation: c.usageLimitEventContinuation,
		Content: func(raw string) ([]chatflow.Content, error) { return retryPromptContent(raw, c.Capabilities()) }, RestoreOverflow: c.restoreOverflow, Now: c.now, NewID: c.newID, AutoResume: autoResume, Dispatch: c.dispatch, Resolved: c.reportLimitResolved,
	}}
	return retry.Retry(ctx, turnID, armVersion, resolution)
}

func (c *Controller) steering() chatflow.Steering {
	var steerer ports.ChatSteerer
	return chatflow.Steering{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID}, Store: c.store, Logger: c.log, Operations: chatflow.SteeringOperations{
		Hydrate: func(ctx context.Context, msg *chatflow.Message) error { return hydrateExcerptReferences(ctx, c, msg) }, State: c.deliveryState,
		Supported: func() bool { var ok bool; steerer, ok = c.steerer(); return ok }, Target: c.awaitAcknowledgedTurn,
		HoldFiles: func(ctx context.Context, msg chatflow.Message) (func(bool), error) {
			return holdMessageAttachments(ctx, c.store, c.log, c.sessionID, []string{msg.Text})
		},
		QueueHeld: c.queueHeld, UserWaits: c.userPriority().UserWaits, ClaimBatch: c.claimSteerBatch, Instructions: c.withSharedSkillInstructions, Excerpts: excerptDeliveryMessage, FitMessage: c.fitAgentMessage, BatchInput: c.queuedBatchInput,
		Deliver: func(ctx context.Context, target string, msg chatflow.Message) (chatflow.TurnRef, error) {
			return steerer.Steer(ctx, target, msg)
		}, Now: c.now, NewID: c.newID, Dispatched: c.reportDispatched, CloseQuestions: c.closeAskQuestions,
	}}
}

type batchInputItem = chatflow.BatchInputItem

func (c *Controller) queuedBatchInput(ctx context.Context, batch []domain.QueuedTurn, steer *ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	return (chatflow.BatchInput{Operations: chatflow.BatchInputOperations{
		Hydrate: func(ctx context.Context, msg *chatflow.Message) error { return hydrateExcerptReferences(ctx, c, msg) }, Images: c.providerImages,
		Instructions: c.withSharedSkillInstructions, Excerpts: excerptDeliveryMessage, Fit: c.fitAgentText,
	}}).Compose(ctx, batch, steer)
}

// SteerOrSend retains the desktop chat contract.
func (c *Controller) SteerOrSend(ctx context.Context, msg ports.ChatUserMessage, recoverOnly bool) (chatflow.SteerOrSendResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Fallback{Store: c.store, ConversationID: c.conversation.ID, Logger: c.log, Operations: chatflow.FallbackOperations{
		GoesFirst: c.goesFirst, UserFirst: c.steerUserFirstLocked, QueueHeld: c.queueHeld, UserWaits: c.userPriority().UserWaits, Send: c.sendLocked,
		Target: c.awaitAcknowledgedTurn, Steer: c.steering().Steer, NeedsRefresh: c.needsEndpointRefresh, Blocked: c.sendBlocked,
		ClaimBatch: c.claimSteerBatch, BatchInput: c.queuedBatchInput, Now: c.now,
	}}).SteerOrSend(ctx, msg, recoverOnly)
}

func (c *Controller) promoter() chatflow.Promoter {
	var steerer ports.ChatSteerer
	return chatflow.Promoter{ConversationID: c.conversation.ID, Store: c.store, Logger: c.log, Operations: chatflow.PromotionOperations{
		State: c.deliveryState, ResetsContext: QueuedSwitchResetsContext,
		Supported: func() bool { var ok bool; steerer, ok = c.steerer(); return ok }, Target: c.awaitAcknowledgedTurn,
		UserFirst: c.putsUserFirst, AnswerEdited: c.answerEdited, Instructions: c.withSharedSkillInstructions, AppendNote: reportsvc.AppendNoteToUserMessage,
		Images: c.providerImages, Excerpts: excerptDeliveryMessage, WaitingForResume: c.waitingForResume, Blocked: c.sendBlocked, BatchInput: c.queuedBatchInput,
		ReleaseHold: func(ctx context.Context) error { return releaseHeldQueue(ctx, c.store, c.conversation.ID) }, Drain: c.drainLocked,
		SwitchAccepted: func() bool {
			c.mu.Lock()
			defer c.mu.Unlock()
			return c.queuedSwitchAsked || c.queuedSwitchDeferred || c.endpointRefreshInFlight
		},
		Deliver: func(ctx context.Context, target string, msg chatflow.Message) (chatflow.TurnRef, error) {
			return steerer.Steer(ctx, target, msg)
		}, Now: c.now, NewID: c.newID,
	}}
}

func (c *Controller) userPriority() chatflow.UserPriority {
	return chatflow.UserPriority{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID}, Store: c.store, Logger: c.log, Operations: chatflow.UserPriorityOperations{Record: func(ctx context.Context, msg chatflow.StoredMessage, id, source string, now time.Time) (bool, error) {
		return c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, msg, id, source, now)
	},
		Enabled: c.putsUserFirst, Send: c.sendLocked, PendingTarget: func() string { c.mu.Lock(); defer c.mu.Unlock(); return c.pendingTurnID },
		Promote: c.promoter().Promote, CloseQuestions: c.closeAskQuestions, Now: c.now, NewID: c.newID, HoldLimit: c.userHold,
		Background: func(work func(context.Context)) { c.bgWG.Go(func() { work(c.bgCtx) }) },
		Serialize:  func() func() { c.sendMu.Lock(); return c.sendMu.Unlock }, Interrupt: c.interruptTurn,
		StopUndone: func() { c.mu.Lock(); c.daemonStoppedTurn = ""; c.mu.Unlock() },
	}}
}

func (c *Controller) deliveryState() chatflow.Readiness {
	c.mu.Lock()
	defer c.mu.Unlock()
	return chatflow.Readiness{Handoff: c.handoff != controllerHandoffNone, PauseDrain: c.pauseDrainForSwitch, Busy: c.pendingTurnID != "" || c.compactionPending, Refreshing: c.endpointRefreshInFlight}
}

func (c *Controller) recordMessage(ctx context.Context, msg chatflow.StoredMessage, id string, now time.Time) (bool, error) {
	if c.reviewID != "" {
		return c.store.AppendReviewUserMessage(ctx, c.conversation.ID, c.sessionID, c.reviewID, c.generation, msg, id, now)
	}
	return c.store.AppendUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, msg, id, now)
}

func (c *Controller) recordRetry(ctx context.Context, msg chatflow.StoredMessage, id, source string, now time.Time) (bool, error) {
	if c.reviewID != "" {
		return c.store.AppendReviewRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.reviewID, c.generation, msg, id, source, now)
	}
	return c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, msg, id, source, now)
}
