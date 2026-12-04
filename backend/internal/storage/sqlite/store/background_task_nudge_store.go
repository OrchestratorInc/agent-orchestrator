package store

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

var _ ports.BackgroundTaskNudgeStore = (*Store)(nil)

// ClaimBackgroundTaskNudge records a stale-job nudge for one job run, once.
func (s *Store) ClaimBackgroundTaskNudge(ctx context.Context, id domain.SessionID, taskID, runID string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.ClaimBackgroundTaskNudge(ctx, gen.ClaimBackgroundTaskNudgeParams{
		SessionID: string(id), TaskID: taskID, RunID: runID, NudgedAt: at.UTC().Format(time.RFC3339),
	})
	return n > 0, err
}
