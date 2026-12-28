package chatflow

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ReleaseQueueAfterTurn applies desktop queue release rules to a settled turn.
func ReleaseQueueAfterTurn(ctx context.Context, state domain.TurnState, stoppedInternally bool, cause error, authenticationRequired bool, waiting func(context.Context) bool, background func(context.Context) bool, release func(context.Context) error) bool {
	releaseQueue := state == domain.TurnStateCompleted ||
		(stoppedInternally && state == domain.TurnStateInterrupted) ||
		errors.Is(cause, ports.ErrChatPromptStalled)
	if !releaseQueue && !authenticationRequired && waiting(ctx) {
		isBackground := background(ctx)
		if isBackground || stoppedInternally {
			releaseQueue = release(ctx) == nil
		}
	}
	return releaseQueue
}
