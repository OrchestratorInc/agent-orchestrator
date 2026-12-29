package chat

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// Steering: guidance delivered into a turn that is already running.
//
// Why this is not "interrupt, then send again". An interrupt destroys the turn —
// its reasoning, its half-applied edits, the command it has running — and the
// resend starts from nothing. A steer adds the correction to the SAME turn and
// leaves the work in place; the agent decides what to abandon. Measured against
// codex-cli 0.146.0, the steered turn kept its id and settled `completed`, having
// abandoned the command it was running on its own. So the user's guidance costs
// them nothing they had already paid for, which is the entire reason to prefer it.
//
// Optional and feature-detected, following the Models precedent: a provider that
// cannot steer gets a typed refusal a client renders as an absent control rather
// than as a failed request.

// Typed outcomes for steering. Each distinguishes advice a client can act on:
// "this agent cannot do it", "send it as a new message instead", "wait, then try
// again".
var (
	// ErrSteerUnsupported reports a driver whose provider cannot take guidance into
	// a running turn. Permanent for that harness — a client should stop offering the
	// control rather than retry.
	ErrSteerUnsupported = errors.New("chat driver cannot steer a running turn")
	// ErrTurnNotSteerable reports a turn that is running but cannot absorb guidance.
	// Codex refuses a compaction or review turn this way. Retryable once that turn
	// finishes, which is what separates it from ErrSteerUnsupported.
	ErrTurnNotSteerable = errors.New("the running turn cannot take guidance")
	// ErrSteerTextRequired refuses an empty steer. There is no keystroke concept in
	// Chat mode: an empty body is a caller bug, not a way to nudge the agent.
	ErrSteerTextRequired = errors.New("steer text is required")
	// ErrTurnNotQueued reports a selected source that has already dispatched,
	// settled, or been claimed by another promotion.
	ErrTurnNotQueued = errors.New("turn is not queued")
	// ErrTurnNotNextQueued refuses to send a queued turn now while an earlier one
	// still waits: starting the queue sends the earliest first.
	ErrTurnNotNextQueued = errors.New("an earlier queued turn goes first")
	// ErrPromotionUncertain prevents automatic redelivery after the provider may
	// have accepted guidance but AO could not durably record the result.
	ErrPromotionUncertain = errors.New("queued turn promotion delivery is uncertain")
	// ErrSteerDeliveryUncertain means AO reserved an idempotency handle but cannot
	// prove whether the provider accepted it. Reusing the handle is safe and must
	// never contact the provider again; inventing a fresh handle is not.
	ErrSteerDeliveryUncertain = errors.New("steer delivery is uncertain")
	// ErrMessageNotReceived answers a recovery that found neither a message nor a
	// steer under its handle. It is checked under the send lock, so nothing under
	// that handle is in progress either: sending it again cannot deliver it twice.
	ErrMessageNotReceived = errors.New("no message was received under this delivery handle")
	// ErrSteerIdempotencyConflict refuses reuse of one handle for different
	// guidance. Dispatching either request would make the handle lie about identity.
	ErrSteerIdempotencyConflict = errors.New("steer idempotency handle belongs to different guidance")
	// ErrSteerContentUnsupported means the provider cannot accept every structured
	// block. The whole queued message stays undelivered.
	ErrSteerContentUnsupported = errors.New("steer content is unsupported")
)

// SteerResult is what a steer did, for a client that has to attribute it.
type SteerResult struct {
	// ProviderTurnID is the turn that absorbed the guidance. Reported rather than
	// assumed to be the one asked for: the provider names it in its own response,
	// and a client matches it against the snapshot's turns.
	ProviderTurnID string
	// ActivityID is the timeline row recording the guidance, so a client can
	// reconcile an optimistic bubble with the durable one instead of showing both.
	ActivityID string
	// Replayed is a retry of an already accepted client message id answered
	// from its stored receipt, without contacting the provider again.
	Replayed bool
}

// SteerOrSendResult identifies whether one atomic request joined an active turn
// or opened a normal turn while the conversation was idle.
type SteerOrSendResult struct {
	Steered   bool
	Duplicate bool
	Steer     SteerResult
	Turn      domain.ConversationTurn
}

// resolveSteerSender enriches CLI-originated steering with the source session's
// current durable identity. A missing source is tolerated so older workers and
// cross-daemon callers keep the raw text prefix as their fallback.
func (s *Service) resolveSteerSender(ctx context.Context, msg ports.ChatUserMessage) ports.ChatUserMessage {
	if msg.SenderSessionID == "" || s.sessions == nil {
		return msg
	}
	record, found, err := s.sessions.GetSession(ctx, domain.SessionID(msg.SenderSessionID))
	if err != nil || !found {
		return msg
	}
	msg.SenderProjectID = string(record.ProjectID)
	msg.SenderDisplayName = strings.TrimSpace(record.DisplayName)
	return msg
}

// PromoteQueuedTurnResult attributes a durable queue item to the running turn
// that absorbed it.
type PromoteQueuedTurnResult struct {
	SourceTurnID   string
	ProviderTurnID string
	ActivityID     string
}

// maxSteerSummaryRunes bounds the one-line label a steer lands on the timeline
// with. The full text is always kept in the activity's detail payload; this is only
// what a collapsed row shows.
const maxSteerSummaryRunes = 120

// Steer sends guidance into this session's running turn.
//
// Dispatch is decided from the persisted session mode like every other Chat
// command, so a TUI session cannot reach this path by calling the URL directly.
func (s *Service) Steer(
	ctx context.Context,
	id domain.SessionID,
	msg ports.ChatUserMessage,
) (SteerResult, error) {
	if strings.TrimSpace(msg.Text) == "" {
		return SteerResult{}, ErrSteerTextRequired
	}
	msg = s.resolveSteerSender(ctx, msg)
	if msg.SenderSessionID != "" {
		msg.Origin = domain.MessageOriginAutomation
	}
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return SteerResult{}, err
	}
	if _, writerErr := s.checkOtherWriter(ctx, record); writerErr != nil {
		if result, found, err := s.steerReceipt(ctx, id, msg); found || err != nil {
			return result, err
		}
		return SteerResult{}, writerErr
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return SteerResult{}, err
	}
	defer release()
	_, heard := s.heardUser(ctx, record, msg)
	result, err := controller.Steer(ctx, msg)
	if err == nil {
		heard(false)
	}
	return result, err
}

func (s *Service) steerReceipt(ctx context.Context, id domain.SessionID, msg ports.ChatUserMessage) (SteerResult, bool, error) {
	if msg.ClientMessageID == "" {
		return SteerResult{}, false, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return SteerResult{}, false, errors.Errorf("%w: load conversation: %w", ErrSteerDeliveryUncertain, err)
	}
	delivery, found, err := s.store.SteerDelivery(ctx, conversation.ID, msg.ClientMessageID)
	if err != nil || !found {
		if err != nil {
			err = errors.Errorf("%w: load prior result: %w", ErrSteerDeliveryUncertain, err)
		}
		return SteerResult{}, false, err
	}
	requestJSON, err := encodeSteerDeliveryRequest(msg)
	if err != nil {
		return SteerResult{}, true, err
	}
	result, err := replaySteerDelivery(delivery, requestJSON)
	return result, true, err
}

// RecoverSteer reads only the durable receipt. A missing controller or a changed
// interface cannot turn an earlier accepted/uncertain delivery into a rejection.
func (s *Service) RecoverSteer(ctx context.Context, id domain.SessionID, clientMessageID string) (SteerResult, error) {
	if clientMessageID == "" {
		return SteerResult{}, ErrSteerDeliveryUncertain
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: load conversation: %w", ErrSteerDeliveryUncertain, err)
	}
	delivery, found, err := s.store.SteerDelivery(ctx, conversation.ID, clientMessageID)
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: load receipt: %w", ErrSteerDeliveryUncertain, err)
	}
	if !found {
		turn, sent, err := sentMessageReceipt(ctx, s.store, conversation.ID, ports.ChatUserMessage{ClientMessageID: clientMessageID}, true)
		if err != nil || !sent || deliveryUnknown(turn) {
			return SteerResult{}, ErrSteerDeliveryUncertain
		}
		return replayPromotedSteer(ctx, s.store, turn)
	}
	return replaySteerDelivery(delivery, delivery.RequestJSON)
}

// SteerOrSend routes one idempotent request through the session's live Chat
// controller without exposing a state-check race to the caller.
func (s *Service) SteerOrSend(
	ctx context.Context,
	id domain.SessionID,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (SteerOrSendResult, error) {
	if strings.TrimSpace(msg.Text) == "" && !recoverOnly {
		return SteerOrSendResult{}, ErrSteerTextRequired
	}
	if msg.ClientMessageID == "" {
		return SteerOrSendResult{}, ErrSteerDeliveryUncertain
	}
	msg = s.resolveSteerSender(ctx, msg)
	// A cross-session steer that finds no active turn falls through to the normal
	// send path. Keep that message attributed as automation so idle and busy
	// targets render the same way.
	if msg.SenderSessionID != "" {
		msg.Origin = domain.MessageOriginAutomation
	}
	heard := func(bool) {}
	if !recoverOnly {
		record, err := s.requireChatSession(ctx, id)
		if err != nil {
			return SteerOrSendResult{}, err
		}
		_, heard = s.heardUser(ctx, record, msg)
		if _, writerErr := s.checkOtherWriter(ctx, record); writerErr != nil {
			conversation, err := s.store.ConversationForSession(ctx, id)
			if err != nil {
				return SteerOrSendResult{}, errors.Errorf("%w: load conversation: %w", ErrSteerDeliveryUncertain, err)
			}
			if result, done, err := steerOrSendReceipt(ctx, s.store, conversation.ID, msg, false); done {
				return result, err
			}
			return SteerOrSendResult{}, writerErr
		}
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return SteerOrSendResult{}, err
	}
	defer release()
	result, err := controller.SteerOrSend(ctx, msg, recoverOnly)
	if err == nil {
		heard(false)
	}
	return result, err
}

// PromoteQueuedTurn delivers one already queued turn into the active turn. The
// daemon reads the queued content; callers identify it but cannot replace it.
func (s *Service) PromoteQueuedTurn(
	ctx context.Context,
	id domain.SessionID,
	turnID string,
) (PromoteQueuedTurnResult, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	return controller.PromoteQueuedTurn(ctx, turnID)
}

// steerer returns the provider's steering port only when the conversation
// negotiated it. The ACP driver implements Steer for every agent, so the type
// alone does not say the agent can take guidance mid-turn.
func (c *Controller) steerer() (ports.ChatSteerer, bool) {
	steerer, ok := c.conv.(ports.ChatSteerer)
	return steerer, ok && c.Capabilities().Has(ports.ChatCapabilitySteer)
}

// PromoteQueuedTurn reserves a durable queue item, asks the provider to absorb
// it, then records the destination and retires the source as one store operation.
// With no turn running it sends the item as the next turn instead, which an
// agent that cannot steer supports too.
func (c *Controller) PromoteQueuedTurn(
	ctx context.Context,
	turnID string,
) (PromoteQueuedTurnResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return c.promoteQueuedTurnLocked(ctx, turnID, "")
}

func (c *Controller) promoteQueuedTurnLocked(ctx context.Context, turnID, note string) (PromoteQueuedTurnResult, error) {
	if c.handoffActive() {
		return PromoteQueuedTurnResult{}, ErrControllerHandoff
	}

	source, err := c.store.TurnByID(ctx, turnID)
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	if source.ConversationID != c.conversation.ID {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", domain.ErrNoConversationTurn, turnID)
	}
	if source.State != domain.TurnStateQueued {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}

	if QueuedSwitchResetsContext(source.ProviderSwitchJSON) {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: this message must wait for a fresh session", ErrSteerUnsupported)
	}

	if !c.busy() {
		return c.startQueueLocked(ctx, turnID)
	}

	steerer, ok := c.steerer()
	if !ok {
		return PromoteQueuedTurnResult{}, ErrSteerUnsupported
	}
	target, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		return PromoteQueuedTurnResult{}, ErrNoActiveTurn
	}
	queued, err := c.store.ReserveQueuedTurnForPromotion(ctx, c.conversation.ID, turnID, c.now())
	if err != nil {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, err)
	}
	release := func() {
		if releaseErr := c.store.ReleaseQueuedTurnPromotion(
			context.WithoutCancel(ctx), c.conversation.ID, turnID); releaseErr != nil {
			c.log.Error("failed to release queued turn promotion", "turn", turnID, "error", releaseErr)
		}
	}
	// Only the user's own queued words can be promoted: typed messages, and
	// user-authored content AO relayed as automation (Browser annotations).
	if queued.Origin != domain.MessageOriginHuman && !queued.AuthoredByUser {
		release()
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	settleUncertain := func(cause error) error {
		// A transport error commonly cancels the request context after the provider
		// may already have accepted the steer. The durable safety transition must
		// survive that cancellation or the source remains visibly queued forever.
		settleCtx := context.WithoutCancel(ctx)
		reason := ErrPromotionUncertain.Error()
		if c.putsUserFirst(settleCtx) {
			reason = undeliveredReason
		}
		if settleErr := c.store.SettleTurnByID(
			settleCtx, turnID, domain.TurnStateFailed, reason, c.now()); settleErr != nil {
			c.log.Error("failed to settle uncertain queued turn promotion",
				"turn", turnID, "cause", cause, "error", settleErr)
		}
		return errors.Errorf("%w: %w", ErrPromotionUncertain, cause)
	}

	var content []ports.ChatContent
	if queued.DeliveryContentJSON != "" {
		if err := json.Unmarshal([]byte(queued.DeliveryContentJSON), &content); err != nil {
			release()
			return PromoteQueuedTurnResult{}, errors.Errorf("decode queued chat content: %w", err)
		}
	}
	msg := ports.ChatUserMessage{
		Text: queued.Text, Content: content, Origin: queued.Origin,
		AuthoredByUser: queued.AuthoredByUser, ClientMessageID: queued.ClientMessageID,
		SenderDisplayName: queued.SenderDisplayName,
		SenderHost:        queued.SenderHost,
	}
	edited, err := c.answerEdited(ctx, queued.ClientMessageID)
	if err != nil {
		release()
		return PromoteQueuedTurnResult{}, err
	}
	providerMessage := c.withSharedSkillInstructions(ctx, msg)
	providerMessage.Text = reportsvc.AppendNoteToUserMessage(providerMessage.Text, note)
	providerMessage = c.providerImages(excerptDeliveryMessage(providerMessage))
	sentAt := c.now()
	ref, err := steerer.Steer(ctx, target, providerMessage)
	if err != nil {
		classified := classify(err)
		switch {
		case errors.Is(err, ports.ErrChatNoSteerableTurn):
			release()
			return PromoteQueuedTurnResult{}, ErrNoActiveTurn
		case errors.Is(err, ports.ErrChatTurnNotSteerable):
			release()
			return PromoteQueuedTurnResult{}, errors.Errorf("%w: %w", ErrTurnNotSteerable, err)
		case errors.Is(err, ports.ErrChatSteerContentUnsupported):
			release()
			return PromoteQueuedTurnResult{}, errors.Errorf("%w: %w", ErrSteerContentUnsupported, err)
		case errors.Is(classified, ErrProviderRefused):
			release()
			return PromoteQueuedTurnResult{}, classified
		default:
			return PromoteQueuedTurnResult{}, settleUncertain(
				errors.Errorf("steer queued turn %s: %w", turnID, err))
		}
	}
	landed := ref.ProviderTurnID
	if landed == "" {
		landed = target
	}
	activityID := c.newID()
	activity, err := makeSteerActivity(activityID, msg, turnID, steerProviderInput{
		Text: providerMessage.Text, Content: providerMessage.Content, SourceTurnIDs: []string{turnID}, SentAt: sentAt, Taken: ref.Taken,
		AnswerEdited: edited,
	})
	if err != nil {
		return PromoteQueuedTurnResult{}, settleUncertain(err)
	}
	if err := c.store.CompleteQueuedTurnPromotion(
		ctx, c.conversation.ID, turnID, landed, activity, c.now()); err != nil {
		return PromoteQueuedTurnResult{}, settleUncertain(err)
	}
	return PromoteQueuedTurnResult{
		SourceTurnID: turnID, ProviderTurnID: landed, ActivityID: activityID,
	}, nil
}

type atomicQueuedBatchStarter interface {
	ReleaseQueueAndClaimQueuedBatch(ctx context.Context, conversationID, expectedFirstTurnID string, limit int, now time.Time) ([]domain.QueuedTurn, error)
}

func (c *Controller) startQueueDeferral(switchJSON string) (handoff, deferred bool) {
	needsRefresh := c.needsEndpointRefresh()
	c.mu.Lock()
	handoff = c.handoff != controllerHandoffNone
	deferred = c.stopCleanups > 0 || c.pauseDrainForSwitch || len(c.queueStops) > 0 || c.endpointRefreshInFlight || switchJSON != "" || needsRefresh
	c.mu.Unlock()
	return handoff, deferred
}

// startQueueLocked sends the next queued turn when no turn is running, so there
// is nothing to steer into. The queue then waits only because nothing started it:
// a failed turn holds it, or nothing has been sent since. It starts the queue the
// way sending a new message would, by releasing that hold and draining.
func (c *Controller) startQueueLocked(ctx context.Context, turnID string) (PromoteQueuedTurnResult, error) {
	next, err := c.store.NextQueuedTurn(ctx, c.conversation.ID)
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	if next.TurnID != turnID {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotNextQueued, turnID)
	}
	if next.Origin != domain.MessageOriginHuman && !next.AuthoredByUser {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	// A drain would wait here and leave the message for later, so refuse it, as a
	// send does, while the queue is still held.
	if c.waitingForResume(ctx) {
		return PromoteQueuedTurnResult{}, ErrControllerHandoff
	}
	if err := c.sendBlocked(ctx); err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	// A drain skips a message it cannot send and starts the next one. The user chose
	// this one, so check it while the queue is still held.
	if _, err := c.queuedBatchInput(ctx, []domain.QueuedTurn{next}, nil); err != nil {
		if _, invalid := invalidBatchTurn(err); !invalid {
			return PromoteQueuedTurnResult{}, err
		}
		if settleErr := c.store.SettleTurnByID(ctx, turnID, domain.TurnStateFailed, err.Error(), c.now()); settleErr != nil {
			return PromoteQueuedTurnResult{}, settleErr
		}
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, err)
	}
	starter, canStartAtomically := c.store.(atomicQueuedBatchStarter)
	if canStartAtomically {
		handoff, deferred := c.startQueueDeferral(next.ProviderSwitchJSON)
		if handoff {
			return PromoteQueuedTurnResult{}, ErrControllerHandoff
		}
		if !deferred {
			c.dropStaleQueuedAutomation(ctx)
			userFirst := c.putsUserFirst(ctx)
			if userFirst && typedByUser(next) {
				c.orderUserFirst(ctx)
			}
			var preview []domain.QueuedTurn
			var previewMsg ports.ChatUserMessage
			var take int
			for {
				preview, err = c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
				if errors.Is(err, domain.ErrNoQueuedTurn) {
					return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
				}
				if err != nil {
					return PromoteQueuedTurnResult{}, err
				}
				if preview[0].TurnID != turnID {
					return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotNextQueued, turnID)
				}
				if preview[0].ProviderSwitchJSON != "" {
					break
				}
				preview = preview[:drainRun(preview)]
				if userFirst {
					preview = preview[:userRun(preview)]
				}
				take = len(preview)
				if cancelled, err := c.cancelDisabledReviewTurnsInPreview(ctx, preview); err != nil {
					return PromoteQueuedTurnResult{}, err
				} else if cancelled {
					continue
				}
				previewMsg, err = c.queuedBatchInput(ctx, preview, nil)
				if err != nil {
					if id, ok := invalidBatchTurn(err); ok {
						if settleErr := c.store.SettleTurnByID(ctx, id, domain.TurnStateFailed, err.Error(), c.now()); settleErr != nil {
							return PromoteQueuedTurnResult{}, settleErr
						}
						if id == turnID {
							return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, err)
						}
						continue
					}
					return PromoteQueuedTurnResult{}, err
				}
				break
			}
			now := c.now()
			c.stopMu.Lock()
			handoff, deferred = c.startQueueDeferral(preview[0].ProviderSwitchJSON)
			if handoff {
				c.stopMu.Unlock()
				return PromoteQueuedTurnResult{}, ErrControllerHandoff
			}
			if !deferred {
				batch, startErr := starter.ReleaseQueueAndClaimQueuedBatch(ctx, c.conversation.ID, turnID, take, now)
				c.stopMu.Unlock()
				if startErr != nil {
					if errors.Is(startErr, domain.ErrQueuedTurnNotAvailable) || errors.Is(startErr, domain.ErrNoQueuedTurn) {
						return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, startErr)
					}
					return PromoteQueuedTurnResult{}, startErr
				}
				msg := previewMsg
				if !slices.Equal(preview, batch) {
					msg, err = c.queuedBatchInput(ctx, batch, nil)
					if err != nil {
						if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
							queuedBatchIDs(batch), err.Error(), c.now(), false); failErr != nil {
							return PromoteQueuedTurnResult{}, errors.Join(err, failErr)
						}
						return PromoteQueuedTurnResult{}, err
					}
				}
				followers := queuedBatchIDs(batch[1:])
				sent, err := c.dispatch(ctx, batch[0].TurnID, msg, now, true, followers, queuedClientIDs(batch))
				if err != nil {
					return PromoteQueuedTurnResult{}, err
				}
				return PromoteQueuedTurnResult{SourceTurnID: turnID, ProviderTurnID: sent.ProviderTurnID}, nil
			}
			c.stopMu.Unlock()
		}
	}
	if c.drainFence != nil {
		c.drainFence.Lock()
	}
	c.mu.Lock()
	c.deferredDrainPending++
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		if c.deferredDrainPending > 0 {
			c.deferredDrainPending--
		}
		c.mu.Unlock()
	}()
	if err := releaseHeldQueue(ctx, c.store, c.conversation.ID); err != nil {
		if c.drainFence != nil {
			c.drainFence.Unlock()
		}
		return PromoteQueuedTurnResult{}, errors.Errorf("release held queue: %w", err)
	}
	if c.drainFence != nil {
		c.drainFence.Unlock()
	}
	if err := c.drainLocked(ctx, true); err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	sent, err := c.store.TurnByID(ctx, turnID)
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	switch sent.State {
	case domain.TurnStateQueued:
		// The drain can leave the queue to an agent switch, a refresh of the agent or the
		// cleanup of a stopped turn, which sends this message once it is done.
		c.mu.Lock()
		accepted := c.queuedSwitchAsked || c.queuedSwitchDeferred || c.endpointRefreshInFlight
		c.mu.Unlock()
		if !accepted {
			return PromoteQueuedTurnResult{}, ErrNoActiveTurn
		}
	case domain.TurnStateFailed, domain.TurnStateCancelled:
		// The drain settled this message instead of sending it.
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s %s", ErrTurnNotQueued, turnID, sent.State)
	}
	return PromoteQueuedTurnResult{SourceTurnID: turnID, ProviderTurnID: sent.ProviderTurnID}, nil
}

type durableSteerRefusal struct {
	kind           domain.ConversationSteerRejectionKind
	cause          error
	reserveContext string
	persistContext string
}

func (c *Controller) rejectSteerBeforeDispatch(
	ctx context.Context,
	clientMessageID, requestJSON string,
	refusal durableSteerRefusal,
) (SteerResult, error) {
	if clientMessageID == "" {
		return SteerResult{}, refusal.cause
	}
	delivery, created, err := c.store.ReserveSteerDelivery(
		ctx, c.conversation.ID, clientMessageID, requestJSON, c.now())
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: %s: %w",
			ErrSteerDeliveryUncertain, refusal.reserveContext, err)
	}
	if !created {
		return replaySteerDelivery(delivery, requestJSON)
	}
	if err := c.store.RejectSteerDelivery(
		context.WithoutCancel(ctx), c.conversation.ID, clientMessageID,
		refusal.kind, refusal.cause.Error(), c.now()); err != nil {
		return SteerResult{}, errors.Errorf("%w: %s: %w",
			ErrSteerDeliveryUncertain, refusal.persistContext, err)
	}
	return SteerResult{}, refusal.cause
}

// Steer hands guidance to the provider for the turn currently in flight, then
// records it on that turn.
//
// The wait for acknowledgement is load-bearing, not defensive. Codex refuses a
// steer for a turn it has accepted but not yet announced — probed directly: a steer
// sent immediately after turn/start returned, carrying the id turn/start itself had
// just handed back, came back "no active turn to steer". Steering is most useful in
// exactly that window, the second after someone realizes they sent the wrong thing,
// so the same helper Interrupt uses to ride out that gap is used here.
//
// AO durably reserves a caller-supplied client handle before provider I/O. A
// definitive refusal settles that handle as rejected, success records the visible
// activity and accepted result atomically, and any gap between those facts remains
// uncertain forever. That fail-closed state is what makes a retry unable to deliver
// the same guidance twice even when the provider ignores the client handle.
func (c *Controller) Steer(ctx context.Context, msg ports.ChatUserMessage) (SteerResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.goesFirst(ctx, msg) {
		result, err := c.steerUserFirstLocked(ctx, msg)
		if result.Steered {
			return result.Steer, err
		}
		if err == nil && deliveryUnknown(result.Turn) {
			return SteerResult{}, ErrSteerDeliveryUncertain
		}
		if err == nil && result.Duplicate {
			return replayPromotedSteer(ctx, c.store, result.Turn)
		}
		return SteerResult{ProviderTurnID: result.Turn.ProviderTurnID}, err
	}
	return c.steerLocked(ctx, msg)
}

// replayPromotedSteer answers a repeated steer whose message was first queued: the turn that took it, or its own.
func replayPromotedSteer(ctx context.Context, st Store, turn domain.ConversationTurn) (SteerResult, error) {
	providerTurnID, activityID, found, err := st.PromotedTurnSteer(ctx, turn.ConversationID, turn.ID)
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, err)
	}
	if !found {
		providerTurnID = turn.ProviderTurnID
	}
	return SteerResult{ProviderTurnID: providerTurnID, ActivityID: activityID, Replayed: true}, nil
}

// deliveryUnknown reports a message that failed because the agent may or may not have received it.
func deliveryUnknown(turn domain.ConversationTurn) bool {
	return turn.State == domain.TurnStateFailed && turn.ErrorMessage == undeliveredReason
}

func (c *Controller) steerUserFirstLocked(ctx context.Context, msg ports.ChatUserMessage) (SteerOrSendResult, error) {
	if msg.ClientMessageID != "" {
		if result, done, err := steerOrSendReceipt(ctx, c.store, c.conversation.ID, msg, false); done {
			return result, err
		}
	}
	turn, promoted, err := c.sendUserFirstLocked(ctx, msg)
	return SteerOrSendResult{
		Steered: promoted.ActivityID != "", Turn: turn,
		Steer: SteerResult{ProviderTurnID: promoted.ProviderTurnID, ActivityID: promoted.ActivityID},
	}, err
}

func (c *Controller) steerLocked(ctx context.Context, msg ports.ChatUserMessage) (SteerResult, error) {

	requestJSON, err := encodeSteerDeliveryRequest(msg)
	if err != nil {
		return SteerResult{}, err
	}
	if msg.ClientMessageID != "" {
		delivery, found, loadErr := c.store.SteerDelivery(
			ctx, c.conversation.ID, msg.ClientMessageID)
		if loadErr != nil {
			return SteerResult{}, errors.Errorf("%w: load prior result: %w",
				ErrSteerDeliveryUncertain, loadErr)
		}
		if found {
			return replaySteerDelivery(delivery, requestJSON)
		}
	}
	excerpted := len(msg.Excerpts) > 0
	if err := hydrateExcerptReferences(ctx, c, &msg); err != nil {
		return SteerResult{}, err
	}
	if c.handoffActive() {
		return c.rejectSteerBeforeDispatch(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedInterfaceTransition,
				cause:          ErrControllerHandoff,
				reserveContext: "reserve interface-transition refusal",
				persistContext: "persist interface-transition refusal",
			})
	}
	steerer, ok := c.steerer()
	if !ok {
		return c.rejectSteerBeforeDispatch(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedUnsupported,
				cause:          ErrSteerUnsupported,
				reserveContext: "reserve unsupported result",
				persistContext: "persist unsupported result",
			})
	}

	turn, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		// Nothing is in flight. Reusing the interrupt sentinel keeps one code for
		// "there is no turn" across every command that needs one; the endpoint says
		// what to do about it.
		return c.rejectSteerBeforeDispatch(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedNoActiveTurn,
				cause:          ErrNoActiveTurn,
				reserveContext: "reserve refusal",
				persistContext: "persist no-active-turn refusal",
			})
	}
	// Only provider dispatch can give an unrecorded steer ownership of
	// staged files. A failed look-up or reservation must leave them releasable.
	keepFiles := false
	if msg.UploadedFiles {
		settle, holdErr := holdMessageAttachments(ctx, c.store, c.log, c.sessionID, []string{msg.Text})
		if holdErr != nil {
			return SteerResult{}, holdErr
		}
		defer func() { settle(keepFiles) }()
	}
	if msg.ClientMessageID != "" {
		delivery, created, reserveErr := c.store.ReserveSteerDelivery(
			ctx, c.conversation.ID, msg.ClientMessageID, requestJSON, c.now())
		if reserveErr != nil {
			return SteerResult{}, errors.Errorf("%w: reserve delivery: %w",
				ErrSteerDeliveryUncertain, reserveErr)
		}
		if !created {
			return replaySteerDelivery(delivery, requestJSON)
		}
	}
	held := false
	if !domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
		held, err = c.queueHeld(ctx)
		held = held || c.userWaits(ctx)
	}
	var batch []domain.QueuedTurn
	if err == nil && !held {
		batch, err = c.claimSteerBatch(ctx)
	}
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		batch = nil
	} else if err != nil {
		return SteerResult{}, errors.Errorf("%w: claim pending messages: %w", ErrSteerDeliveryUncertain, err)
	}
	providerMessage := c.withSharedSkillInstructions(ctx, msg)
	if len(batch) == 0 {
		if excerpted {
			providerMessage = excerptDeliveryMessage(providerMessage)
		}
		providerMessage = c.fitAgentMessage(ctx, providerMessage)
	} else {
		providerMessage, err = c.queuedBatchInput(ctx, batch, &msg)
		if err != nil {
			if releaseErr := c.store.ReleaseQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch)); releaseErr != nil {
				return SteerResult{}, errors.Join(err, releaseErr)
			}
			if msg.ClientMessageID != "" {
				if rejectErr := c.store.RejectSteerDelivery(context.WithoutCancel(ctx), c.conversation.ID,
					msg.ClientMessageID, domain.ConversationSteerRejectedContentUnsupported, err.Error(), c.now()); rejectErr != nil {
					return SteerResult{}, errors.Errorf("%w: reject invalid batch: %w", ErrSteerDeliveryUncertain, rejectErr)
				}
			}
			return SteerResult{}, err
		}
	}

	ref, err := steerer.Steer(ctx, turn, providerMessage)
	keepFiles = true
	if err != nil {
		kind, definitive, refused := classifySteerRejection(err)
		if definitive {
			keepFiles = false
			if len(batch) > 0 {
				if releaseErr := c.store.ReleaseQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch)); releaseErr != nil {
					return SteerResult{}, errors.Errorf("%w: release refused batch: %w", ErrSteerDeliveryUncertain, releaseErr)
				}
			}
			if msg.ClientMessageID != "" {
				if rejectErr := c.store.RejectSteerDelivery(
					context.WithoutCancel(ctx), c.conversation.ID, msg.ClientMessageID,
					kind, refused.Error(), c.now()); rejectErr != nil {
					return SteerResult{}, errors.Errorf("%w: persist provider refusal: %w",
						ErrSteerDeliveryUncertain, rejectErr)
				}
			}
			return SteerResult{}, refused
		}
		wrapped := classify(errors.Errorf("steer turn %s: %w", turn, err))
		if len(batch) > 0 {
			if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
				queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), false); failErr != nil {
				c.log.Error("failed to settle uncertain steered batch", "error", failErr)
			}
		}
		if msg.ClientMessageID != "" {
			return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, wrapped)
		}
		return SteerResult{}, wrapped
	}

	landed := ref.ProviderTurnID
	if landed == "" {
		landed = turn
	}
	if err := c.store.MarkQueuedBatchStarted(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch), c.now()); err != nil {
		c.log.Error("failed to record steered batch acceptance", "error", err)
	}
	c.reportDispatched(append(queuedClientIDs(batch), msg.ClientMessageID)...)
	c.closeAskQuestions(context.WithoutCancel(ctx), msg)
	providerInput := steerProviderInput{
		Text: providerMessage.Text, Content: providerMessage.Content,
		SourceTurnIDs: queuedBatchIDs(batch),
	}
	if len(batch) > 0 {
		settleCtx := context.WithoutCancel(ctx)
		target, err := c.store.TurnByProviderID(settleCtx, c.conversation.ID, landed)
		if err == nil && target.ProviderInputText == "" {
			err = c.store.RecordProviderInput(settleCtx, target.ID, providerMessage.Text)
			providerInput.StoredOnTurn = err == nil
		}
		if err != nil {
			if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
				queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), true); failErr != nil {
				c.log.Error("failed to settle steered batch with unrecorded provider input", "error", failErr)
			}
			return SteerResult{ProviderTurnID: landed}, errors.Errorf("%w: record steered batch provider input: %w", ErrSteerDeliveryUncertain, err)
		}
	}
	if msg.ClientMessageID == "" {
		activityID, recordErr := c.recordSteer(ctx, landed, msg, providerInput)
		if recordErr != nil {
			if len(batch) > 0 {
				_ = c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
					queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), true)
			}
			// The guidance IS with the agent; only AO's record of it failed. Reporting the
			// error rather than swallowing it, because a steer the timeline never mentions
			// is a conversation whose next answer has no visible cause.
			return SteerResult{ProviderTurnID: landed}, recordErr
		}
		if len(batch) > 0 {
			if err := c.store.CompleteQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch), landed, activityID, c.now()); err != nil {
				_ = c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
					queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), true)
				return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, errors.Errorf("%w: complete pending messages: %w", ErrSteerDeliveryUncertain, err)
			}
		}
		return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, nil
	}
	activityID := c.newID()
	activity, err := makeSteerActivity(activityID, msg, "", providerInput)
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, err)
	}
	var completeErr error
	if len(batch) == 0 {
		completeErr = c.store.CompleteSteerDelivery(context.WithoutCancel(ctx), c.conversation.ID,
			msg.ClientMessageID, landed, activity, c.now())
	} else {
		completeErr = c.store.CompleteSteerBatchDelivery(context.WithoutCancel(ctx), c.conversation.ID,
			msg.ClientMessageID, landed, activity, queuedBatchIDs(batch), c.now())
	}
	if completeErr != nil {
		if len(batch) > 0 {
			_ = c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
				queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), true)
		}
		return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, completeErr)
	}
	return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, nil
}

// SteerOrSend selects and persists one delivery outcome while holding the same
// lock used by ordinary sends and steering.
func (c *Controller) SteerOrSend(
	ctx context.Context,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (SteerOrSendResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	if result, done, err := steerOrSendReceipt(ctx, c.store, c.conversation.ID, msg, recoverOnly); done {
		return result, err
	}

	if c.goesFirst(ctx, msg) {
		return c.steerUserFirstLocked(ctx, msg)
	}

	if !domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
		if held, err := c.queueHeld(ctx); err != nil {
			return SteerOrSendResult{}, err
		} else if held || c.userWaits(ctx) {
			turn, err := c.sendLocked(ctx, msg, true, nil, nil, nil)
			return SteerOrSendResult{Turn: turn}, err
		}
	}

	if _, active := c.awaitAcknowledgedTurn(ctx); active {
		steered, err := c.steerLocked(ctx, msg)
		if err == nil {
			return SteerOrSendResult{Steered: true, Steer: steered}, nil
		}
		if !errors.Is(err, ErrNoActiveTurn) {
			return SteerOrSendResult{}, err
		}
	}
	if c.needsEndpointRefresh() {
		turn, err := c.sendLocked(ctx, msg, true, nil, nil, nil)
		return SteerOrSendResult{Turn: turn}, err
	}

	// A provider that cannot take a prompt now, such as one with a rollback
	// unsettled, refuses this send before the queue is claimed: the queued
	// messages never reached it, so they stay queued to go once it can.
	if err := c.sendBlocked(ctx); err != nil {
		return SteerOrSendResult{}, err
	}
	batch, batchErr := c.claimSteerBatch(ctx)
	if errors.Is(batchErr, domain.ErrNoQueuedTurn) {
		batch = nil
	} else if batchErr != nil {
		return SteerOrSendResult{}, batchErr
	}
	var override *ports.ChatUserMessage
	if len(batch) > 0 {
		combined, composeErr := c.queuedBatchInput(ctx, batch, &msg)
		if composeErr != nil {
			_ = c.store.ReleaseQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch))
			return SteerOrSendResult{}, composeErr
		}
		override = &combined
	}
	turn, err := c.sendLocked(ctx, msg, false, override, queuedBatchIDs(batch), queuedClientIDs(batch))
	if err != nil {
		if len(batch) > 0 {
			if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
				queuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), c.now(), false); failErr != nil {
				c.log.Error("failed to settle fallback batch", "error", failErr)
			}
		}
		return SteerOrSendResult{}, err
	}
	if turn.ID == "" && len(batch) > 0 {
		if err := c.store.ReleaseQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID, queuedBatchIDs(batch)); err != nil {
			return SteerOrSendResult{}, errors.Errorf("release batch after duplicate send: %w", err)
		}
	}
	return SteerOrSendResult{Turn: turn}, nil
}

func steerOrSendReceipt(
	ctx context.Context,
	st Store,
	conversationID string,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (SteerOrSendResult, bool, error) {
	if turn, found, err := sentMessageReceipt(ctx, st, conversationID, msg, recoverOnly); found || err != nil {
		return SteerOrSendResult{Duplicate: found, Turn: turn}, true, err
	}

	requestJSON, err := encodeSteerDeliveryRequest(msg)
	if err != nil {
		return SteerOrSendResult{}, true, err
	}
	if delivery, found, err := st.SteerDelivery(
		ctx, conversationID, msg.ClientMessageID,
	); err != nil {
		return SteerOrSendResult{}, true, errors.Errorf("%w: load prior result: %w", ErrSteerDeliveryUncertain, err)
	} else if found {
		replayRequest := requestJSON
		if recoverOnly {
			replayRequest = delivery.RequestJSON
		}
		steered, replayErr := replaySteerDelivery(delivery, replayRequest)
		if replayErr == nil {
			return SteerOrSendResult{Steered: true, Duplicate: true, Steer: steered}, true, nil
		}
		if !errors.Is(replayErr, ErrNoActiveTurn) || recoverOnly {
			return SteerOrSendResult{}, true, replayErr
		}
	}
	if recoverOnly {
		return SteerOrSendResult{}, true, ErrMessageNotReceived
	}
	return SteerOrSendResult{}, false, nil
}

type steerDeliveryRequest struct {
	Text            string                       `json:"text"`
	Content         []ports.ChatContent          `json:"content,omitempty"`
	Excerpts        []ports.ChatExcerptReference `json:"excerpts,omitempty"`
	Origin          domain.MessageOrigin         `json:"origin"`
	SenderSessionID string                       `json:"senderSessionId,omitempty"`
	Settings        deliveryRequestSettings      `json:"settings"`
}

func encodeSteerDeliveryRequest(msg ports.ChatUserMessage) (string, error) {
	encoded, err := json.Marshal(steerDeliveryRequest{
		Text: msg.Text, Content: msg.Content, Excerpts: msg.Excerpts, Origin: normalizeOrigin(msg.Origin),
		SenderSessionID: msg.SenderSessionID,
		Settings: deliveryRequestSettings{
			Model: msg.Settings.Model, Effort: msg.Settings.Effort, Approval: msg.Settings.Approval,
		},
	})
	if err != nil {
		return "", errors.Errorf("encode steer delivery request: %w", err)
	}
	if msg.UploadedFiles {
		// Reservation is not acceptance. Store only the replay identity so
		// the draft trigger doesn't commit files before provider dispatch.
		// The steer activity itself retains the message and its previews.
		return fmt.Sprintf(`{"uploadSHA256":"%x"}`, sha256.Sum256(encoded)), nil
	}
	return string(encoded), nil
}

func replaySteerDelivery(
	delivery domain.ConversationSteerDelivery,
	requestJSON string,
) (SteerResult, error) {
	if delivery.RequestJSON != requestJSON {
		return SteerResult{}, ErrSteerIdempotencyConflict
	}
	switch delivery.State {
	case domain.ConversationSteerAccepted:
		return SteerResult{
			ProviderTurnID: delivery.ProviderTurnID,
			ActivityID:     delivery.ActivityID,
			Replayed:       true,
		}, nil
	case domain.ConversationSteerRejected:
		return SteerResult{}, replaySteerRejection(delivery)
	case domain.ConversationSteerReserved:
		return SteerResult{}, ErrSteerDeliveryUncertain
	default:
		return SteerResult{}, errors.Errorf("%w: invalid durable state %q",
			ErrSteerDeliveryUncertain, delivery.State)
	}
}

type storedSteerRejection struct {
	message string
	cause   error
}

func (e storedSteerRejection) Error() string { return e.message }
func (e storedSteerRejection) Unwrap() error { return e.cause }

func replaySteerRejection(delivery domain.ConversationSteerDelivery) error {
	var cause error
	switch delivery.RejectionKind {
	case domain.ConversationSteerRejectedNoActiveTurn:
		cause = ErrNoActiveTurn
	case domain.ConversationSteerRejectedUnsupported:
		cause = ErrSteerUnsupported
	case domain.ConversationSteerRejectedTurnNotSteerable:
		cause = ErrTurnNotSteerable
	case domain.ConversationSteerRejectedContentUnsupported:
		cause = ErrSteerContentUnsupported
	case domain.ConversationSteerRejectedByProvider:
		cause = ErrProviderRefused
	case domain.ConversationSteerRejectedInterfaceTransition:
		cause = ErrControllerHandoff
	default:
		return errors.Errorf("%w: invalid durable rejection %q",
			ErrSteerDeliveryUncertain, delivery.RejectionKind)
	}
	return storedSteerRejection{message: delivery.RejectionMessage, cause: cause}
}

func classifySteerRejection(
	err error,
) (domain.ConversationSteerRejectionKind, bool, error) {
	switch {
	case errors.Is(err, ports.ErrChatNoSteerableTurn):
		// The turn ended, or was replaced, between AO's check and the provider's.
		// The provider is the authority on that, and losing the race is ordinary.
		return domain.ConversationSteerRejectedNoActiveTurn, true, ErrNoActiveTurn
	case errors.Is(err, ports.ErrChatTurnNotSteerable):
		return domain.ConversationSteerRejectedTurnNotSteerable, true,
			errors.Errorf("%w: %w", ErrTurnNotSteerable, err)
	case errors.Is(err, ports.ErrChatSteerContentUnsupported):
		return domain.ConversationSteerRejectedContentUnsupported, true,
			errors.Errorf("%w: %w", ErrSteerContentUnsupported, err)
	}
	classified := classify(err)
	if errors.Is(classified, ErrProviderRefused) {
		return domain.ConversationSteerRejectedByProvider, true, classified
	}
	return "", false, classified
}

// recordSteer writes the guidance onto the turn that took it.
//
// It lands as an activity, not as a message, and the reason is structural rather
// than semantic: a steer joins a turn that is already running, and AO's only durable
// write that can attach to a turn in flight is the activity row. AppendUserMessage
// opens a NEW turn — using it here would mint a second turn row that the drain loop
// would later dispatch as its own turn, sending the user's correction twice. The row
// is tagged `event: "steer"` in its detail so a client can render it as the user's
// own words rather than as a system notice. Cross-session CLI steers additionally
// carry sender metadata so the client can attribute them as automation without
// changing the activity storage model.
//
// The provider's own echo is not the record. It replays the guidance as a
// `userMessage` item on the turn, but the driver drops those: AO records what the
// user said when it accepts the request, and re-emitting the echo would show it
// twice.
func (c *Controller) recordSteer(
	ctx context.Context,
	providerTurnID string,
	msg ports.ChatUserMessage,
	providerInput steerProviderInput,
) (string, error) {
	id := c.newID()
	activity, err := makeSteerActivity(id, msg, "", providerInput)
	if err != nil {
		return "", err
	}
	if err := c.store.UpsertActivity(ctx, c.conversation.ID, providerTurnID,
		activity, c.now()); err != nil {
		return "", errors.Errorf("record steer on turn %s: %w", providerTurnID, err)
	}
	return id, nil
}

type steerProviderInput struct {
	Text          string
	Content       []ports.ChatContent
	SourceTurnIDs []string
	StoredOnTurn  bool
	// SentAt is when it went to the provider, which may answer before the steer is recorded.
	SentAt       time.Time
	Taken        bool
	AnswerEdited bool
}

func makeSteerActivity(
	id string,
	msg ports.ChatUserMessage,
	sourceTurnID string,
	providerInputs ...steerProviderInput,
) (domain.ConversationActivity, error) {
	detail := map[string]any{
		"event":  "steer",
		"text":   msg.Text,
		"origin": string(normalizeOrigin(msg.Origin)),
	}
	if msg.AuthoredByUser {
		detail["authoredByUser"] = true
	}
	if msg.SenderSessionID != "" {
		detail["senderSessionId"] = msg.SenderSessionID
		if msg.SenderProjectID != "" {
			detail["senderProjectId"] = msg.SenderProjectID
		}
	}
	if msg.SenderDisplayName != "" {
		detail["senderDisplayName"] = msg.SenderDisplayName
	}
	if msg.SenderHost.HostID != "" {
		detail["senderHost"] = msg.SenderHost
	}
	if msg.ClientMessageID != "" {
		detail["clientMessageId"] = msg.ClientMessageID
	}
	if sourceTurnID != "" {
		detail["sourceTurnId"] = sourceTurnID
	}
	if len(providerInputs) > 0 {
		detail["providerInputCaptured"] = true
		detail["providerInputText"] = providerInputs[0].Text
		detail["providerInputContent"] = providerInputs[0].Content
		detail["providerInputSourceTurnIds"] = providerInputs[0].SourceTurnIDs
		detail["providerInputStoredOnTurn"] = providerInputs[0].StoredOnTurn
		if !providerInputs[0].SentAt.IsZero() {
			detail["sentAt"] = providerInputs[0].SentAt.UTC().Format(time.RFC3339Nano)
		}
		if providerInputs[0].Taken {
			detail["taken"] = true
		}
		if providerInputs[0].AnswerEdited {
			detail["answerEdited"] = true
		}
	}
	if len(msg.Content) > 0 {
		detail["content"] = msg.Content
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return domain.ConversationActivity{}, errors.Errorf("encode steer detail: %w", err)
	}
	return domain.ConversationActivity{
		ID:     id,
		Kind:   domain.ActivityKindSystem,
		Status: domain.ActivityStatusCompleted,
		// Delivered, not pending: the provider accepted it before this ran.
		Summary: steerSummary(msg.Text),
		Detail:  encoded,
		// A synthetic item key, so a client retrying with the same idempotency
		// handle updates this row instead of adding a second one. Prefixed because
		// this id is AO's, not the provider's, and the two share a column.
		ProviderItemID: steerItemID(msg.ClientMessageID),
	}, nil
}

// answerEdited reports a question's answer the user edited in the queue: the
// question still shows the first answer, so the chat keeps this one too.
func (c *Controller) answerEdited(ctx context.Context, clientMessageID string) (bool, error) {
	if !strings.HasPrefix(clientMessageID, ports.ChatInputAnswerPrefix) {
		return false, nil
	}
	message, found, err := c.store.ConversationMessageByClientID(ctx, c.conversation.ID, clientMessageID)
	if err != nil {
		return false, errors.Errorf("read queued answer %s: %w", clientMessageID, err)
	}
	return found && message.Revision > 0, nil
}

// steerItemID is the dedupe key for a recorded steer, or empty when the caller
// supplied no idempotency handle and every request is a distinct piece of guidance.
func steerItemID(clientMessageID string) string {
	if clientMessageID == "" {
		return ""
	}
	return "steer:" + clientMessageID
}

// steerSummary reduces guidance to a one-line label. The full text stays in the
// detail payload, so this only decides what a collapsed row reads like.
func steerSummary(text string) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(collapsed) <= maxSteerSummaryRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimRight(string(runes[:maxSteerSummaryRunes]), " ") + "…"
}
