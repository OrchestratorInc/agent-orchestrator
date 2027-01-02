package sessionmanager

import (
	"context"
	"fmt"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// fileDelivery checks the original writer before choosing the current
// interface. A completed send stays completed across Chat/terminal switches.
// An unresolved attempt may only recover through its original writer.
func (m *Manager) fileDelivery(ctx context.Context, id domain.SessionID, message string, options ports.MessageDeliveryOptions) (*attachmentstore.FileReceipt, bool, error) {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return nil, false, err
	}
	if !found {
		return nil, false, ErrNotFound
	}
	key := options.ClientMessageID
	identity := fmt.Sprintf("%t:%q:%q:%q:%s", options.AuthoredByUser, options.SenderSessionID, options.SenderHost.HostID, options.SenderHost.SessionID, message)
	receipt, err := m.attachments.FileReceipt(ctx, id, key, identity)
	if err != nil {
		return nil, false, err
	}
	if receipt.Done {
		return nil, true, nil
	}
	if receipt.Chat {
		if rec.Mode != domain.SessionModeChat {
			return nil, false, ErrDeliveryUnconfirmed
		}
		return receipt, false, nil
	}
	if receipt.InteractionAt.IsZero() {
		if rec.Mode == domain.SessionModeChat {
			receipt.Chat = true
			receipt.DeliveryID = key
			return receipt, false, nil
		}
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

// sendChatFile fences a new send before dispatch. Only the attempt that
// reserved it can prove that a handoff refused it before any dispatch.
func (m *Manager) sendChatFile(ctx context.Context, id domain.SessionID, message string, options ports.MessageDeliveryOptions, receipt *attachmentstore.FileReceipt) (ports.MessageDeliveryState, error) {
	fresh := receipt.InteractionAt.IsZero()
	if fresh {
		receipt.InteractionAt = options.InteractionAt
		if err := receipt.Save(ctx, true); err != nil {
			return "", errors.Errorf("reserve Chat file delivery: %w", err)
		}
	}
	_, handled, state, err := m.sendChatState(ctx, id, message, receipt.DeliveryID, options)
	if !handled || errors.Is(err, ports.ErrChatControllerHandoff) || errors.Is(err, ports.ErrNotChatMode) || errors.Is(err, ErrInterfaceTransitionInProgress) {
		if !fresh {
			return "", ErrDeliveryUnconfirmed
		}
		if cancelErr := receipt.Cancel(context.WithoutCancel(ctx)); cancelErr != nil {
			return "", errors.Errorf("release Chat file delivery: %w", cancelErr)
		}
		if !handled && err != nil {
			return "", err
		}
		return "", ErrInterfaceTransitionInProgress
	}
	if err != nil {
		return "", err
	}
	receipt.Done = true
	if err := receipt.Save(context.WithoutCancel(ctx), false); err != nil {
		return "", errors.Errorf("record accepted Chat file delivery: %w", err)
	}
	return state, nil
}
