package ports

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// BackgroundTaskNudgeStore records which provider-reported background jobs were
// already told to their agent as stale, so a restart never repeats a nudge.
type BackgroundTaskNudgeStore interface {
	// ClaimBackgroundTaskNudge records the nudge and reports true only for the
	// caller that recorded it. A job run is claimed at most once.
	ClaimBackgroundTaskNudge(ctx context.Context, id domain.SessionID, taskID, runID string, at time.Time) (bool, error)
}
