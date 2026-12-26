package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// resourceStopObserver is implemented by an ActivityRecorder that looks for a full disk or memory behind a stop.
type resourceStopObserver interface {
	ObserveFailure(ctx context.Context, id domain.SessionID, err error)
	ObserveOwnWrite(ctx context.Context, id domain.SessionID, err error)
}

func (c *Controller) observeFailure(ctx context.Context, err error) {
	if o, ok := c.activity.(resourceStopObserver); ok && c.reviewID == "" && err != nil {
		o.ObserveFailure(ctx, c.sessionID, err)
	}
}

func (c *Controller) observeOwnWrite(ctx context.Context, err error) {
	if o, ok := c.activity.(resourceStopObserver); ok && c.reviewID == "" && err != nil {
		o.ObserveOwnWrite(ctx, c.sessionID, err)
	}
}
