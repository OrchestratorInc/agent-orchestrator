package chatflow

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SendStore records intake and reads durable duplicate receipts.
type SendStore interface {
	IntakeReceiptStore
	NextQueuedTurn(context.Context, string) (QueuedTurn, error)
	AppendUserMessage(context.Context, string, SessionID, string, StoredMessage, string, time.Time) (bool, error)
	AppendReviewUserMessage(context.Context, string, SessionID, string, string, StoredMessage, string, time.Time) (bool, error)
}

// Readiness contains the live controller gates checked during delivery.
type Readiness struct{ Handoff, PauseDrain, Busy, Refreshing bool }

// SendOperations supplies readiness facts and delivery effects.
type SendOperations struct {
	State               func() Readiness
	WaitingForResume    func(context.Context) bool
	Blocked             func(context.Context) error
	PrepareContinuation func(context.Context, Message) (Message, error)
	Now                 func() time.Time
	NewID               func() string
	QueueHeld           func(context.Context) (bool, error)
	NeedsRefresh        func() bool
	SetSending          func(string)
	ClearSending        func(string)
	ProviderImages      func(Message) Message
	IntakeRecorded      func()
	Queued              func(string, string)
	FitMessage          func(context.Context, Message) Message
	Drain               func(context.Context, bool) error
	Dispatch            func(context.Context, string, Message, time.Time, bool, []string, []string) (Turn, error)
}

// Sender applies desktop message intake and dispatch rules.
type Sender struct {
	Scope      Scope
	Store      SendStore
	Operations SendOperations
	Logger     *slog.Logger
}

// Send records a message before choosing its next delivery step.
//
// followerClientIDs are the client message ids of the queued followers, which
// the provider's acceptance reports along with msg's (see reportDispatched).
func (s Sender) Send(
	ctx context.Context,
	msg ports.ChatUserMessage,
	queueWhenBusy bool,
	providerOverride *ports.ChatUserMessage,
	followers []string,
	followerClientIDs []string,
) (domain.ConversationTurn, error) {
	if s.Logger == nil {
		s.Logger = slog.Default()
	}
	if msg.ClientPayloadHash == "" {
		var err error
		msg.ClientPayloadHash, err = ClientPayloadHash(msg)
		if err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	state := s.Operations.State()
	handoff, pauseDrain := state.Handoff, state.PauseDrain
	if handoff || s.Operations.WaitingForResume(ctx) {
		return domain.ConversationTurn{}, ErrControllerHandoff
	}
	// A retry of a message AO already recorded gets its usual answer; anything
	// new is refused here, before it is recorded, while the provider cannot
	// take it. sendMu, held here, is what a rollback holds too.
	if msg.ClientMessageID == "" || !MessageAlreadyRecorded(ctx, s.Store, s.Scope.ConversationID, msg.ClientMessageID) {
		if err := s.Operations.Blocked(ctx); err != nil {
			return domain.ConversationTurn{}, err
		}
	}

	// Bind retries to the client request before adding durable continuation context.
	var err error
	msg, err = s.Operations.PrepareContinuation(ctx, msg)
	if err != nil {
		return domain.ConversationTurn{}, err
	}

	now := s.Operations.Now()
	turnID := s.Operations.NewID()
	queuedAhead := false
	if queueWhenBusy && !s.Operations.State().Busy {
		if _, err := s.Store.NextQueuedTurn(ctx, s.Scope.ConversationID); err == nil {
			queuedAhead = true
		} else if !errors.Is(err, domain.ErrNoQueuedTurn) {
			return domain.ConversationTurn{}, err
		}
		if !queuedAhead && !domain.UserSentMessage(NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
			if queuedAhead, err = s.Operations.QueueHeld(ctx); err != nil {
				return domain.ConversationTurn{}, err
			}
		}
	}
	// A message sent to another agent waits in the queue even with nothing running:
	// drain runs its switch first.
	waitsForSwitch := queueWhenBusy && msg.QueuedProviderSwitch != "" && s.Scope.ReviewID == ""
	needsRefresh := queueWhenBusy && s.Operations.NeedsRefresh()
	shouldQueue := queueWhenBusy && (s.Operations.State().Busy || queuedAhead || waitsForSwitch || msg.Parked || pauseDrain || needsRefresh)
	markedSending := false
	if !shouldQueue {
		s.Operations.SetSending(turnID)
		markedSending = true
	}
	dispatched := false
	// The marker outlives a send that dispatched, but not one that did not. A failed
	// insert, a duplicate, a queued row or a dispatch error leaves no running turn,
	// and a stale marker would report a still-queued row as running.
	defer func() {
		if markedSending && !dispatched {
			s.Operations.ClearSending(turnID)
		}
	}()
	// Queued messages may run on a different provider. Keep native input for
	// that decision, while immediate file-only prompts stay readable on rollback.
	if !shouldQueue {
		msg = s.Operations.ProviderImages(msg)
	}
	deliveryContent := ""
	if len(msg.Content) > 0 {
		encoded, err := json.Marshal(msg.Content)
		if err != nil {
			return domain.ConversationTurn{}, errors.Errorf("encode chat delivery content: %w", err)
		}
		deliveryContent = string(encoded)
	}
	record := domain.ConversationMessage{
		ID:                  s.Operations.NewID(),
		Text:                msg.Text,
		Origin:              NormalizeOrigin(msg.Origin),
		ClientMessageID:     msg.ClientMessageID,
		ClientPayloadHash:   msg.ClientPayloadHash,
		DeliveryContentJSON: deliveryContent,
		SenderSessionID:     msg.SenderSessionID,
		SenderProjectID:     msg.SenderProjectID,
		SenderDisplayName:   msg.SenderDisplayName,
		SenderHost:          msg.SenderHost,
		AuthoredByUser:      msg.AuthoredByUser,
		SpawnOpeningPrompt:  msg.SpawnOpeningPrompt,
		Continuation:        msg.Continuation,
		InteractionAt:       msg.InteractionAt,
		ExpectedOwnerID:     msg.ExpectedOwnerID,
	}
	if waitsForSwitch {
		record.ProviderSwitchJSON = msg.QueuedProviderSwitch
	}

	var created bool
	if s.Scope.ReviewID == "" {
		created, err = s.Store.AppendUserMessage(ctx, s.Scope.ConversationID, s.Scope.SessionID, s.Scope.Generation, record, turnID, now)
	} else {
		created, err = s.Store.AppendReviewUserMessage(ctx, s.Scope.ConversationID, s.Scope.SessionID, s.Scope.ReviewID, s.Scope.Generation, record, turnID, now)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("record user message: %w", err)
	}
	if !created {
		// Already delivered under this client message id. Returning the empty turn
		// signals "nothing new happened" without claiming a second dispatch.
		s.Logger.Debug("duplicate chat send ignored",
			"session", s.Scope.SessionID, "clientMessageId", msg.ClientMessageID)
		return domain.ConversationTurn{}, nil
	}

	// Intake is durable. Clear the handoff under sendMu so a fast completion
	// can drain the next batch even while the switch call reads its result.
	s.Operations.IntakeRecorded()
	if shouldQueue {
		// AppendUserMessage wrote it as queued, which is exactly where it belongs
		// until the running turn ends. drain picks it up from there.
		s.Operations.Queued(msg.ClientMessageID, turnID)
		queuedTurn := domain.ConversationTurn{
			ID:                 turnID,
			ConversationID:     s.Scope.ConversationID,
			HandledBySessionID: s.Scope.SessionID,
			HandledByReviewID:  s.Scope.ReviewID,
			State:              domain.TurnStateQueued,
			RequestedAt:        now,
		}
		if (queuedAhead || waitsForSwitch || needsRefresh) && !s.Operations.State().Busy && !msg.Parked {
			if err := s.Operations.Drain(ctx, true); err != nil {
				return queuedTurn, err
			}
		}
		return queuedTurn, nil
	}

	var providerMessage ports.ChatUserMessage
	if providerOverride != nil {
		providerMessage = *providerOverride
	} else {
		providerMessage = s.Operations.FitMessage(ctx, msg)
	}
	turn, err := s.Operations.Dispatch(ctx, turnID, providerMessage, now, false, followers, append([]string{msg.ClientMessageID}, followerClientIDs...))
	dispatched = err == nil
	return turn, err
}
