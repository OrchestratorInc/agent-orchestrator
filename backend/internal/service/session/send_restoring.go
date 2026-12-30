package session

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

const (
	restoreWaitLimit   = 30 * time.Second
	restoreRetryPoll   = 100 * time.Millisecond
	sendRestoringLimit = 10 * time.Minute
	terminalReadyLimit = 10 * time.Second
)

// SendRestoring runs send, a message written to session id. An archived worker
// refuses it, so the worker is restored first and send runs again.
func (s *Service) SendRestoring(ctx context.Context, id domain.SessionID, send func(context.Context) error) error {
	err := send(ctx)
	if !refusedAsStopped(err) {
		return err
	}
	// A client that stops waiting must not leave the worker half restored or lose the message.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sendRestoringLimit)
	defer cancel()
	// Read before the record: an archive that ends in between is then seen there.
	archiving := s.manager.SessionEnding(id)
	rec, ok, readErr := s.store.GetSession(ctx, id)
	if readErr != nil || !ok || (!rec.IsTerminated && !archiving) || rec.Kind != domain.KindWorker || rec.NeedsImportResume() {
		return err
	}
	if _, restoreErr := s.Restore(ctx, id); restoreErr != nil && apiCode(restoreErr) != "SESSION_NOT_RESTORABLE" {
		return restoreErr
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI {
		readyCtx, cancelReady := context.WithTimeout(ctx, terminalReadyLimit)
		defer cancelReady()
		if readyErr := s.manager.WaitForMessageDeliveryReady(readyCtx, id); readyErr != nil && !errors.Is(readyErr, context.DeadlineExceeded) {
			return toAPIError(readyErr)
		}
	}
	return send(ctx)
}

func refusedAsStopped(err error) bool {
	if errors.Is(err, chatsvc.ErrNoController) || errors.Is(err, chatsvc.ErrNotProvisioning) {
		return true
	}
	switch apiCode(err) {
	case "SESSION_TERMINATED", "CHAT_CONTROLLER_NOT_READY", "SESSION_OPERATION_IN_PROGRESS":
		return true
	}
	return false
}
