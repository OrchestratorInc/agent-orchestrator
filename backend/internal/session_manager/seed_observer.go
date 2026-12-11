package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type seedCreatedKey struct{}

// WithSeedCreated has Spawn call fn with the new session's id once its row is
// in the store. The session service uses it to hand a worker-cap reservation
// over to that row, so the spawn is not counted twice while it finishes.
func WithSeedCreated(ctx context.Context, fn func(domain.SessionID)) context.Context {
	return context.WithValue(ctx, seedCreatedKey{}, fn)
}

// NotifySeedCreated calls the WithSeedCreated hook in ctx, if any. Spawn
// calls it; a fake manager calls it to stand in for Spawn.
func NotifySeedCreated(ctx context.Context, id domain.SessionID) {
	if fn, ok := ctx.Value(seedCreatedKey{}).(func(domain.SessionID)); ok && fn != nil {
		fn(id)
	}
}
