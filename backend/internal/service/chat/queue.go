package chat

import (
	"context"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrQueuedTurnTextRequired refuses an empty rewrite of a queued prompt.
var ErrQueuedTurnTextRequired = errors.New("queued message text is required")

// ErrQueuedContentInvalid refuses invalid retained indices or oversized content.
var ErrQueuedContentInvalid = errors.New("queued message attachments are invalid")

// ErrQueuedEditConflict refuses an edit based on an outdated message revision.
var ErrQueuedEditConflict = errors.New("queued message changed during editing")

// QueuedMessageEdit retains server-owned content by public summary index and
// appends newly uploaded blocks. Nil RetainedContent preserves existing content.
type QueuedMessageEdit struct {
	ClientMessageID  string
	Text             string
	Content          []ports.ChatContent
	RetainedContent  *[]int
	ExpectedRevision *int64
}

// ErrInvalidQueuedTurnOrder refuses a queue reorder that does not match the
// current undispatched queue exactly.
var ErrInvalidQueuedTurnOrder = errors.New("invalid queued turn order")

// CancelQueuedTurn removes one undispatched queue item without stopping the
// running turn or cancelling later queue items.
func (s *Service) CancelQueuedTurn(
	ctx context.Context,
	id domain.SessionID,
	turnID string,
) error {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.CancelQueuedTurn(ctx, turnID)
}

// EditQueuedTurn rewrites the durable human prompt for a turn that has not yet
// dispatched. This is not a branch edit: the turn has never reached the provider.
func (s *Service) EditQueuedTurn(
	ctx context.Context,
	id domain.SessionID,
	turnID string,
	edit QueuedMessageEdit,
) error {
	delivery, err := queuedEditDelivery(turnID, edit)
	if err != nil {
		return err
	}
	if delivery.ClientMessageID != "" {
		conversation, err := s.store.ConversationForSession(ctx, id)
		if err != nil {
			return err
		}
		hash, found, err := s.store.QueuedEditDelivery(ctx, conversation.ID, delivery.ClientMessageID)
		if err != nil {
			return err
		}
		if found {
			if hash != delivery.RequestHash {
				return domain.ErrQueuedEditDeliveryConflict
			}
			return nil
		}
	}
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.EditQueuedTurn(ctx, turnID, edit)
}

// ReorderQueuedTurns rewrites the durable queue order for undispatched turns.
func (s *Service) ReorderQueuedTurns(
	ctx context.Context,
	id domain.SessionID,
	turnIDs []string,
) error {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.ReorderQueuedTurns(ctx, turnIDs)
}
