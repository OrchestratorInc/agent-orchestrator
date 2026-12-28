package chat

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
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

// Steer sends guidance into this session's running turn.
//
// Dispatch is decided from the persisted session mode like every other Chat
// command, so a TUI session cannot reach this path by calling the URL directly.
func (s *Service) Steer(
	ctx context.Context,
	id domain.SessionID,
	msg ports.ChatUserMessage,
) (chatflow.SteerResult, error) {
	if strings.TrimSpace(msg.Text) == "" {
		return chatflow.SteerResult{}, chatflow.ErrSteerTextRequired
	}
	msg = s.resolveSteerSender(ctx, msg)
	if msg.SenderSessionID != "" {
		msg.Origin = domain.MessageOriginAutomation
	}
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return chatflow.SteerResult{}, err
	}
	if _, writerErr := s.checkOtherWriter(ctx, record); writerErr != nil {
		if result, found, err := s.steerReceipt(ctx, id, msg); found || err != nil {
			return result, err
		}
		return chatflow.SteerResult{}, writerErr
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return chatflow.SteerResult{}, err
	}
	defer release()
	_, heard := s.heardUser(ctx, record, msg)
	result, err := controller.Steer(ctx, msg)
	if err == nil {
		heard(false)
	}
	return result, err
}

func (s *Service) steerReceipt(ctx context.Context, id domain.SessionID, msg ports.ChatUserMessage) (chatflow.SteerResult, bool, error) {
	if msg.ClientMessageID == "" {
		return chatflow.SteerResult{}, false, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return chatflow.SteerResult{}, false, errors.Errorf("%w: load conversation: %w", chatflow.ErrSteerDeliveryUncertain, err)
	}
	delivery, found, err := s.store.SteerDelivery(ctx, conversation.ID, msg.ClientMessageID)
	if err != nil || !found {
		if err != nil {
			err = errors.Errorf("%w: load prior result: %w", chatflow.ErrSteerDeliveryUncertain, err)
		}
		return chatflow.SteerResult{}, false, err
	}
	requestJSON, err := chatflow.EncodeSteerDeliveryRequest(msg)
	if err != nil {
		return chatflow.SteerResult{}, true, err
	}
	result, err := chatflow.ReplaySteerDelivery(delivery, requestJSON)
	return result, true, err
}

// RecoverSteer reads only the durable receipt. A missing controller or a changed
// interface cannot turn an earlier accepted/uncertain delivery into a rejection.
func (s *Service) RecoverSteer(ctx context.Context, id domain.SessionID, clientMessageID string) (chatflow.SteerResult, error) {
	if clientMessageID == "" {
		return chatflow.SteerResult{}, chatflow.ErrSteerDeliveryUncertain
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return chatflow.SteerResult{}, errors.Errorf("%w: load conversation: %w", chatflow.ErrSteerDeliveryUncertain, err)
	}
	delivery, found, err := s.store.SteerDelivery(ctx, conversation.ID, clientMessageID)
	if err != nil {
		return chatflow.SteerResult{}, errors.Errorf("%w: load receipt: %w", chatflow.ErrSteerDeliveryUncertain, err)
	}
	if !found {
		turn, sent, err := chatflow.SentMessageReceipt(ctx, s.store, conversation.ID, ports.ChatUserMessage{ClientMessageID: clientMessageID}, true)
		if err != nil || !sent || deliveryUnknown(turn) {
			return chatflow.SteerResult{}, chatflow.ErrSteerDeliveryUncertain
		}
		return replayPromotedSteer(ctx, s.store, turn)
	}
	return chatflow.ReplaySteerDelivery(delivery, delivery.RequestJSON)
}

// SteerOrSend routes one idempotent request through the session's live Chat
// controller without exposing a state-check race to the caller.
func (s *Service) SteerOrSend(
	ctx context.Context,
	id domain.SessionID,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (chatflow.SteerOrSendResult, error) {
	if strings.TrimSpace(msg.Text) == "" && !recoverOnly {
		return chatflow.SteerOrSendResult{}, chatflow.ErrSteerTextRequired
	}
	if msg.ClientMessageID == "" {
		return chatflow.SteerOrSendResult{}, chatflow.ErrSteerDeliveryUncertain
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
			return chatflow.SteerOrSendResult{}, err
		}
		_, heard = s.heardUser(ctx, record, msg)
		if _, writerErr := s.checkOtherWriter(ctx, record); writerErr != nil {
			conversation, err := s.store.ConversationForSession(ctx, id)
			if err != nil {
				return chatflow.SteerOrSendResult{}, errors.Errorf("%w: load conversation: %w", chatflow.ErrSteerDeliveryUncertain, err)
			}
			if result, done, err := chatflow.SteerOrSendReceipt(ctx, s.store, conversation.ID, msg, false); done {
				return result, err
			}
			return chatflow.SteerOrSendResult{}, writerErr
		}
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return chatflow.SteerOrSendResult{}, err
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
) (chatflow.PromoteQueuedTurnResult, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return chatflow.PromoteQueuedTurnResult{}, err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return chatflow.PromoteQueuedTurnResult{}, err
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
) (chatflow.PromoteQueuedTurnResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return c.promoter().Promote(ctx, turnID, "")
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
func (c *Controller) Steer(ctx context.Context, msg ports.ChatUserMessage) (chatflow.SteerResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.goesFirst(ctx, msg) {
		result, err := c.steerUserFirstLocked(ctx, msg)
		if result.Steered {
			return result.Steer, err
		}
		if err == nil && deliveryUnknown(result.Turn) {
			return chatflow.SteerResult{}, chatflow.ErrSteerDeliveryUncertain
		}
		if err == nil && result.Duplicate {
			return replayPromotedSteer(ctx, c.store, result.Turn)
		}
		return chatflow.SteerResult{ProviderTurnID: result.Turn.ProviderTurnID}, err
	}
	return c.steering().Steer(ctx, msg)
}

// replayPromotedSteer answers a repeated steer whose message was first queued: the turn that took it, or its own.
func replayPromotedSteer(ctx context.Context, st Store, turn domain.ConversationTurn) (chatflow.SteerResult, error) {
	providerTurnID, activityID, found, err := st.PromotedTurnSteer(ctx, turn.ConversationID, turn.ID)
	if err != nil {
		return chatflow.SteerResult{}, errors.Errorf("%w: %w", chatflow.ErrSteerDeliveryUncertain, err)
	}
	if !found {
		providerTurnID = turn.ProviderTurnID
	}
	return chatflow.SteerResult{ProviderTurnID: providerTurnID, ActivityID: activityID, Replayed: true}, nil
}

// deliveryUnknown reports a message that failed because the agent may or may not have received it.
func deliveryUnknown(turn domain.ConversationTurn) bool {
	return turn.State == domain.TurnStateFailed && turn.ErrorMessage == undeliveredReason
}

func (c *Controller) steerUserFirstLocked(ctx context.Context, msg ports.ChatUserMessage) (chatflow.SteerOrSendResult, error) {
	if msg.ClientMessageID != "" {
		if result, done, err := chatflow.SteerOrSendReceipt(ctx, c.store, c.conversation.ID, msg, false); done {
			return result, err
		}
	}
	turn, promoted, err := c.userPriority().Send(ctx, msg)
	return chatflow.SteerOrSendResult{
		Steered: promoted.ActivityID != "", Turn: turn,
		Steer: chatflow.SteerResult{ProviderTurnID: promoted.ProviderTurnID, ActivityID: promoted.ActivityID},
	}, err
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
