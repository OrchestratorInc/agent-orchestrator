package chat

import (
	"context"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

func (c *Controller) CancelQueuedTurn(ctx context.Context, turnID string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).CancelQueuedTurn(ctx, turnID)
}

func (c *Controller) EditQueuedTurn(ctx context.Context, turnID string, edit QueuedMessageEdit) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).EditQueuedTurn(ctx, turnID, edit)
}

func (c *Controller) ReorderQueuedTurns(ctx context.Context, turnIDs []string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).ReorderQueuedTurns(ctx, turnIDs)
}

func (c *Controller) sendLocked(ctx context.Context, msg ports.ChatUserMessage, queueWhenBusy bool, providerOverride *ports.ChatUserMessage, followers, followerClientIDs []string) (domain.ConversationTurn, error) {
	sender := chatflow.Sender{
		Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID, ReviewID: c.reviewID, Generation: c.generation},
		Store: c.store, Logger: c.log,
		Operations: chatflow.SendOperations{
			State: func() chatflow.SendState {
				c.mu.Lock()
				defer c.mu.Unlock()
				return chatflow.SendState{Handoff: c.handoff != controllerHandoffNone, PauseDrain: c.pauseDrainForSwitch}
			},
			WaitingForResume: c.waitingForResume, Blocked: c.sendBlocked, PrepareContinuation: c.prepareContinuation,
			Now: c.now, NewID: c.newID, Busy: c.busy, QueueHeld: c.queueHeld, NeedsRefresh: c.needsEndpointRefresh,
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

type QueuedMessageEdit = chatflow.QueuedMessageEdit
type SteerResult = chatflow.SteerResult
type SteerOrSendResult = chatflow.SteerOrSendResult
type steerProviderInput = chatflow.SteerProviderInput

var clientPayloadHash = chatflow.ClientPayloadHash

var legacyMessageMatches = chatflow.LegacyMessageMatches

var sentMessageReceipt = chatflow.SentMessageReceipt

var queuedEditDelivery = chatflow.QueuedEditDelivery

var normalizeOrigin = chatflow.NormalizeOrigin

var messageAlreadyRecorded = chatflow.MessageAlreadyRecorded

var queuedBatchIDs = chatflow.QueuedBatchIDs

var drainRun = chatflow.DrainRun

var typedByUser = chatflow.TypedByUser

var resumesUser = chatflow.ResumesUser

var userRun = chatflow.UserRun

var encodeSteerDeliveryRequest = chatflow.EncodeSteerDeliveryRequest

var replaySteerDelivery = chatflow.ReplaySteerDelivery

var classifySteerRejection = chatflow.ClassifySteerRejection

var makeSteerActivity = chatflow.MakeSteerActivity

var steerItemID = chatflow.SteerItemID

var classify = chatflow.Classify

var ErrQueuedTurnTextRequired = chatflow.ErrQueuedTurnTextRequired

var ErrQueuedContentInvalid = chatflow.ErrQueuedContentInvalid

var ErrQueuedEditConflict = chatflow.ErrQueuedEditConflict

var ErrInvalidQueuedTurnOrder = chatflow.ErrInvalidQueuedTurnOrder

var ErrSteerUnsupported = chatflow.ErrSteerUnsupported

var ErrTurnNotSteerable = chatflow.ErrTurnNotSteerable

var ErrSteerTextRequired = chatflow.ErrSteerTextRequired

var ErrTurnNotQueued = chatflow.ErrTurnNotQueued

var ErrTurnNotNextQueued = chatflow.ErrTurnNotNextQueued

var ErrPromotionUncertain = chatflow.ErrPromotionUncertain

var ErrSteerDeliveryUncertain = chatflow.ErrSteerDeliveryUncertain

var ErrMessageNotReceived = chatflow.ErrMessageNotReceived

var ErrSteerIdempotencyConflict = chatflow.ErrSteerIdempotencyConflict

var ErrSteerContentUnsupported = chatflow.ErrSteerContentUnsupported

type providerRefusal = chatflow.ProviderRefusal

var ErrTurnNotRetryable = chatflow.ErrTurnNotRetryable

var ErrRetryStaleBranch = chatflow.ErrRetryStaleBranch

var ErrRetryDeliveryUncertain = chatflow.ErrRetryDeliveryUncertain

var ErrRetryContentInvalid = chatflow.ErrRetryContentInvalid

var ErrRetryUnsupported = chatflow.ErrRetryUnsupported

var ErrUsageLimitAutoResumeInvalid = chatflow.ErrUsageLimitAutoResumeInvalid

type controllerHandoff = chatflow.Handoff

const (
	controllerHandoffNone               = chatflow.HandoffNone
	controllerHandoffInterfaceDrain     = chatflow.HandoffDrain
	controllerHandoffInterfaceInterrupt = chatflow.HandoffInterrupt
	controllerHandoffIdleBranch         = chatflow.HandoffIdleBranch
	controllerHandoffHibernate          = chatflow.HandoffHibernate
)

type queueStop = chatflow.QueueStop

var queuedClientIDs = chatflow.QueuedClientIDs
var invalidBatchTurn = chatflow.InvalidBatchTurn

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
		DropStale: c.dropStaleQueuedAutomation, UserFirst: c.putsUserFirst, OrderUserFirst: c.orderUserFirst,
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
	retry := chatflow.Retrier{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID, ReviewID: c.reviewID, Generation: c.generation}, Store: c.store, Operations: chatflow.RetryOperations{
		Handoff: c.handoffActive, RefreshActive: c.endpointRefreshActive, Busy: c.busy, Blocked: c.sendBlocked, Continuation: c.usageLimitEventContinuation,
		Content: func(raw string) ([]chatflow.Content, error) { return retryPromptContent(raw, c.Capabilities()) }, RestoreOverflow: c.restoreOverflow, Now: c.now, NewID: c.newID, AutoResume: autoResume, Dispatch: c.dispatch, Resolved: c.reportLimitResolved,
	}}
	return retry.Retry(ctx, turnID, armVersion, resolution)
}
