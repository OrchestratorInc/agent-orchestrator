package daemon

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
)

// helperErrorDrainInterval is how often the daemon picks up failures that
// ao-chat-host and ao-mcp left under the data dir.
const helperErrorDrainInterval = 5 * time.Minute

// startHelperErrorDrain reports helper failures through the daemon's Sentry
// client, so the user's error-sharing choice covers them too.
func startHelperErrorDrain(ctx context.Context, dataDir string) {
	go runHelperErrorDrain(ctx, dataDir, helperErrorDrainInterval, sentryobs.CaptureHelperRecord)
}

func runHelperErrorDrain(ctx context.Context, dataDir string, interval time.Duration, report func(context.Context, helpererrors.Record)) {
	drain := func() {
		helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { report(ctx, rec) })
	}
	drain()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			drain()
		}
	}
}
