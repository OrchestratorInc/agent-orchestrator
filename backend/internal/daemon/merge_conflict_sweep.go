package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// mergeConflictSweepTick paces the merge-conflict sweep. A stopped agent is
// started on one pass and nudged on the next, once it is back.
const mergeConflictSweepTick = time.Minute

type mergeConflictSweeper interface {
	SweepMergeConflicts(ctx context.Context, resume func(context.Context, domain.SessionID) error) error
}

// runMergeConflictSweep makes sure every conflicting PR's agent is told about
// the conflict, starting a stopped agent first, since PR reactions only run
// when a PR's facts change (see lifecycle.SweepMergeConflicts).
func runMergeConflictSweep(ctx context.Context, sweeper mergeConflictSweeper, sessions sessionLifecycle, log *slog.Logger) {
	resume := func(ctx context.Context, id domain.SessionID) error {
		_, err := sessions.ResumeAgentWithMode(ctx, id)
		return err
	}
	ticker := time.NewTicker(mergeConflictSweepTick)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if err := sweeper.SweepMergeConflicts(ctx, resume); err != nil && ctx.Err() == nil {
			log.Warn("making sure conflicting PRs reach their agents failed", "err", err)
		}
	}
}
