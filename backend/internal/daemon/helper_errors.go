package daemon

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry/policyauthority"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
)

// helperErrorDrainInterval is how often the daemon picks up failures that
// ao-chat-host and ao-mcp left under the data dir.
const helperErrorDrainInterval = 5 * time.Minute

// startHelperErrorDrain reports helper failures through the daemon's Sentry
// client, so the user's error-sharing choice covers them too.
func startHelperErrorDrain(ctx context.Context, dataDir string, policy *policyauthority.Reader) {
	go runHelperErrorDrain(ctx, dataDir, helperErrorDrainInterval, func(ctx context.Context, rec helpererrors.Record) {
		if recordedBeforeConsent(ctx, policy, rec) {
			return
		}
		sentryobs.CaptureHelperRecord(ctx, rec)
	})
}

// recordedBeforeConsent reports whether rec was written before the user's
// last change to error sharing. Helpers have no consent state, so a record
// written while sharing was off must not upload after the user turns it on.
// An unreadable policy skips the record; CaptureHelperRecord still applies
// the regular consent check to the rest.
func recordedBeforeConsent(ctx context.Context, policy *policyauthority.Reader, rec helpererrors.Record) bool {
	snapshot, err := policy.Read(ctx)
	if err != nil {
		return true
	}
	return snapshot.Present && rec.At.Before(snapshot.UpdatedAt)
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
