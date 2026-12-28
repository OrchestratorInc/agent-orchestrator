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
	return (chatflow.Queue{Store: c.store, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).CancelQueuedTurn(ctx, turnID)
}

// EditQueuedTurn retains the desktop chat contract.
func (c *Controller) EditQueuedTurn(ctx context.Context, turnID string, edit QueuedMessageEdit) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Queue{Store: c.store, ConversationID: c.conversation.ID, Handoff: c.handoffActive, Now: c.now}).EditQueuedTurn(ctx, turnID, edit)
}

// ReorderQueuedTurns retains the desktop chat contract.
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

// QueuedMessageEdit retains server-owned content by public summary index and
// appends newly uploaded blocks. Nil RetainedContent preserves existing content.
type QueuedMessageEdit = chatflow.QueuedMessageEdit

// SteerResult is what a steer did, for a client that has to attribute it.
type SteerResult = chatflow.SteerResult

// SteerOrSendResult identifies whether one atomic request joined an active turn
// or opened a normal turn while the conversation was idle.
type SteerOrSendResult = chatflow.SteerOrSendResult

var clientPayloadHash = chatflow.ClientPayloadHash

var legacyMessageMatches = chatflow.LegacyMessageMatches

var sentMessageReceipt = chatflow.SentMessageReceipt

var queuedEditDelivery = chatflow.QueuedEditDelivery

var normalizeOrigin = chatflow.NormalizeOrigin

var messageAlreadyRecorded = chatflow.MessageAlreadyRecorded

var encodeSteerDeliveryRequest = chatflow.EncodeSteerDeliveryRequest

var replaySteerDelivery = chatflow.ReplaySteerDelivery

var makeSteerActivity = chatflow.MakeSteerActivity

var classify = chatflow.Classify

// ErrQueuedTurnTextRequired refuses an empty rewrite of a queued prompt.
var ErrQueuedTurnTextRequired = chatflow.ErrQueuedTurnTextRequired

// ErrQueuedContentInvalid refuses invalid retained indices or oversized content.
var ErrQueuedContentInvalid = chatflow.ErrQueuedContentInvalid

// ErrQueuedEditConflict refuses an edit based on an outdated message revision.
var ErrQueuedEditConflict = chatflow.ErrQueuedEditConflict

// ErrInvalidQueuedTurnOrder refuses a queue reorder that does not match the
// current undispatched queue exactly.
var ErrInvalidQueuedTurnOrder = chatflow.ErrInvalidQueuedTurnOrder

// ErrSteerUnsupported retains the desktop refusal identity.
var ErrSteerUnsupported = chatflow.ErrSteerUnsupported

// ErrTurnNotSteerable retains the desktop refusal identity.
var ErrTurnNotSteerable = chatflow.ErrTurnNotSteerable

// ErrSteerTextRequired retains the desktop refusal identity.
var ErrSteerTextRequired = chatflow.ErrSteerTextRequired

// ErrTurnNotQueued retains the desktop refusal identity.
var ErrTurnNotQueued = chatflow.ErrTurnNotQueued

// ErrTurnNotNextQueued retains the desktop refusal identity.
var ErrTurnNotNextQueued = chatflow.ErrTurnNotNextQueued

// ErrPromotionUncertain retains the desktop refusal identity.
var ErrPromotionUncertain = chatflow.ErrPromotionUncertain

// ErrSteerDeliveryUncertain retains the desktop refusal identity.
var ErrSteerDeliveryUncertain = chatflow.ErrSteerDeliveryUncertain

// ErrMessageNotReceived retains the desktop refusal identity.
var ErrMessageNotReceived = chatflow.ErrMessageNotReceived

// ErrSteerIdempotencyConflict retains the desktop refusal identity.
var ErrSteerIdempotencyConflict = chatflow.ErrSteerIdempotencyConflict

// ErrSteerContentUnsupported retains the desktop refusal identity.
var ErrSteerContentUnsupported = chatflow.ErrSteerContentUnsupported

type providerRefusal = chatflow.ProviderRefusal

// ErrTurnNotRetryable reports a turn that cannot be retried: it is not part of
// this conversation, not failed, was rolled back, or carries no durable human or
// event prompt to send again.
var ErrTurnNotRetryable = chatflow.ErrTurnNotRetryable

// ErrRetryStaleBranch reports a durable failed turn that is no longer visible
// on the conversation's active branch. Retrying it would inject abandoned
// history into the provider thread the user is currently viewing.
var ErrRetryStaleBranch = chatflow.ErrRetryStaleBranch

// ErrRetryDeliveryUncertain reports a failed turn whose dispatch was never
// acknowledged by the provider. Settling it failed was AO's safe guess rather
// than a fact about delivery: the provider may have accepted the work. Because
// a retry re-sends the prompt as a new turn, an uncertain source could execute
// it twice, so these turns are refused until delivery is confirmed.
var ErrRetryDeliveryUncertain = chatflow.ErrRetryDeliveryUncertain

// ErrRetryContentInvalid reports durable structured prompt content that can no
// longer be reconstructed safely. Retrying must fail clearly rather than drop
// an attachment or hand corrupt data to the provider.
var ErrRetryContentInvalid = chatflow.ErrRetryContentInvalid

// ErrRetryUnsupported reports structured prompt content the current provider
// cannot accept. This can happen after an in-place agent switch: the failed
// prompt remains visible, but the new provider may negotiate fewer capabilities.
var ErrRetryUnsupported = chatflow.ErrRetryUnsupported

// ErrUsageLimitAutoResumeInvalid retains the desktop refusal identity.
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

func (c *Controller) steering() chatflow.Steering {
	var steerer ports.ChatSteerer
	return chatflow.Steering{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID}, Store: c.store, Logger: c.log, Operations: chatflow.SteeringOperations{
		Hydrate: func(ctx context.Context, msg *chatflow.Message) error { return hydrateExcerptReferences(ctx, c, msg) }, Handoff: c.handoffActive,
		Supported: func() bool { var ok bool; steerer, ok = c.steerer(); return ok }, Target: c.awaitAcknowledgedTurn,
		HoldFiles: func(ctx context.Context, msg chatflow.Message) (func(bool), error) {
			return holdMessageAttachments(ctx, c.store, c.log, c.sessionID, []string{msg.Text})
		},
		QueueHeld: c.queueHeld, UserWaits: c.userWaits, ClaimBatch: c.claimSteerBatch, Instructions: c.withSharedSkillInstructions, Excerpts: excerptDeliveryMessage, FitMessage: c.fitAgentMessage, BatchInput: c.queuedBatchInput,
		Deliver: func(ctx context.Context, target string, msg chatflow.Message) (chatflow.TurnRef, error) {
			return steerer.Steer(ctx, target, msg)
		}, Now: c.now, NewID: c.newID, Dispatched: c.reportDispatched, CloseQuestions: c.closeAskQuestions,
	}}
}

func (c *Controller) steerLocked(ctx context.Context, msg ports.ChatUserMessage) (SteerResult, error) {
	return c.steering().Steer(ctx, msg)
}

type batchInputItem = chatflow.BatchInputItem

func (c *Controller) queuedBatchInput(ctx context.Context, batch []domain.QueuedTurn, steer *ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	return (chatflow.BatchInput{Operations: chatflow.BatchInputOperations{
		Hydrate: func(ctx context.Context, msg *chatflow.Message) error { return hydrateExcerptReferences(ctx, c, msg) }, Images: c.providerImages,
		Instructions: c.withSharedSkillInstructions, Excerpts: excerptDeliveryMessage, Fit: c.fitAgentText,
	}}).Compose(ctx, batch, steer)
}

var steerOrSendReceipt = chatflow.SteerOrSendReceipt

// SteerOrSend retains the desktop chat contract.
func (c *Controller) SteerOrSend(ctx context.Context, msg ports.ChatUserMessage, recoverOnly bool) (SteerOrSendResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return (chatflow.Fallback{Store: c.store, ConversationID: c.conversation.ID, Logger: c.log, Operations: chatflow.FallbackOperations{
		GoesFirst: c.goesFirst, UserFirst: c.steerUserFirstLocked, QueueHeld: c.queueHeld, UserWaits: c.userWaits, Send: c.sendLocked,
		Target: c.awaitAcknowledgedTurn, Steer: c.steerLocked, NeedsRefresh: c.needsEndpointRefresh, Blocked: c.sendBlocked,
		ClaimBatch: c.claimSteerBatch, BatchInput: c.queuedBatchInput, Now: c.now,
	}}).SteerOrSend(ctx, msg, recoverOnly)
}

// PromoteQueuedTurnResult attributes a durable queue item to the running turn
// that absorbed it.
type PromoteQueuedTurnResult = chatflow.PromoteQueuedTurnResult

func (c *Controller) promoter() chatflow.Promoter {
	var steerer ports.ChatSteerer
	return chatflow.Promoter{ConversationID: c.conversation.ID, Store: c.store, Logger: c.log, Operations: chatflow.PromotionOperations{
		Handoff: c.handoffActive, ResetsContext: QueuedSwitchResetsContext, Busy: c.busy,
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

func (c *Controller) promoteQueuedTurnLocked(ctx context.Context, turnID, note string) (PromoteQueuedTurnResult, error) {
	return c.promoter().Promote(ctx, turnID, note)
}

func validateUsageLimitSource(ctx context.Context, turns Store, store usageLimitStore, source domain.ConversationTurn, sessionID domain.SessionID) error {
	return chatflow.ValidateUsageLimitSource(ctx, usageLimitRetryAdapter{Store: turns, usageLimitStore: store}, usageLimitRetryAdapter{Store: turns, usageLimitStore: store}, source, sessionID)
}

func validateUsageLimitRetry(ctx context.Context, turns Store, store usageLimitStore, source domain.ConversationTurn, events bool) error {
	return chatflow.ValidateUsageLimitRetry(ctx, usageLimitRetryAdapter{Store: turns, usageLimitStore: store}, usageLimitRetryAdapter{Store: turns, usageLimitStore: store}, source, events)
}

type usageLimitRetryAdapter struct {
	Store
	usageLimitStore
}

func (c *Controller) userPriority() chatflow.UserPriority {
	return chatflow.UserPriority{Scope: chatflow.Scope{ConversationID: c.conversation.ID, SessionID: c.sessionID}, Store: c.store, Logger: c.log, Operations: chatflow.UserPriorityOperations{
		Enabled: c.putsUserFirst, Send: c.sendLocked, PendingTarget: func() string { c.mu.Lock(); defer c.mu.Unlock(); return c.pendingTurnID },
		Promote: c.promoteQueuedTurnLocked, CloseQuestions: c.closeAskQuestions, Watch: c.watchUserMessage, Preempt: c.preemptLocked, Now: c.now,
	}}
}
func (c *Controller) sendUserFirstLocked(ctx context.Context, msg ports.ChatUserMessage) (domain.ConversationTurn, PromoteQueuedTurnResult, error) {
	return c.userPriority().Send(ctx, msg)
}
func (c *Controller) backgroundTurn(ctx context.Context, providerTurnID string) (domain.TurnStart, bool) {
	return c.userPriority().BackgroundTurn(ctx, providerTurnID)
}

func (c *Controller) userWaits(ctx context.Context) bool { return c.userPriority().UserWaits(ctx) }
func (c *Controller) usersTurn(ctx context.Context, lead domain.TurnStart) (bool, error) {
	return c.userPriority().UsersTurn(ctx, lead)
}
func (c *Controller) keepsUserWaiting(ctx context.Context, turnID, messageTurnID string) (domain.SteerHold, bool) {
	return c.userPriority().KeepsUserWaiting(ctx, turnID, messageTurnID)
}

func (c *Controller) orderUserFirst(ctx context.Context) { c.userPriority().OrderUserFirst(ctx) }
