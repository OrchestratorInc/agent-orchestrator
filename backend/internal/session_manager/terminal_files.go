package sessionmanager

import (
	"context"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// terminalFileDelivery checks the original terminal write before attempting
// a new paste. Only a receipt or a matching submission checkpoint can confirm
// a replay. The current composer might already contain someone else's input.
func (m *Manager) terminalFileDelivery(ctx context.Context, id domain.SessionID, message string, options ports.MessageDeliveryOptions) (*attachmentstore.TerminalReceipt, bool, error) {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return nil, false, err
	}
	if !found {
		return nil, false, ErrNotFound
	}
	key := options.ClientMessageID
	identity := fmt.Sprintf("%t:%q:%s", options.AuthoredByUser, options.SenderSessionID, message)
	receipt, err := m.attachments.TerminalReceipt(ctx, id, key, identity)
	if err != nil {
		return nil, false, err
	}
	if receipt.Done {
		return nil, true, nil
	}
	if receipt.InteractionAt.IsZero() {
		// The caller can reuse a handle from a different kind of delivery.
		// Only the submission ID stored with this payload can prove uptake.
		receipt.DeliveryID = "session-send:" + m.newLaunchID()
		return receipt, false, nil
	}
	accepted := false
	if receipts, ok := m.store.(semanticDeliveryStore); ok && !options.AuthoredByUser {
		accepted, err = receipts.SemanticDeliveryAccepted(ctx, id, receipt.LaunchID, receipt.DeliveryID)
		if err != nil {
			return nil, false, err
		}
		accepted = accepted || (receipt.LaunchID == rec.Metadata.RuntimeLaunchID && semanticMessageAccepted(rec, receipt.DeliveryID))
	}
	// A crash or failed database write can leave a receipt awaiting its
	// interaction timestamp. Restore the original fact, never the retry time.
	if (accepted || receipt.Written) && options.SenderSessionID != "" {
		if recorder, ok := m.store.(ports.SessionInteractionRecorder); ok {
			if err := recorder.RecordSessionInteraction(ctx, id, options.SenderSessionID, receipt.InteractionAt); err != nil {
				return nil, false, errors.Errorf("recover terminal interaction: %w", err)
			}
		}
	}
	if !accepted && (!receipt.Written || receipt.NeedsConfirmation) {
		return nil, false, ErrDeliveryUnconfirmed
	}
	receipt.Done = true
	return nil, true, receipt.Save(ctx, false)
}
