package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// prFollowUpSweepTick paces the PR follow-up sweep. A stopped agent is started
// on one pass and reminded on the next, once it is back.
const prFollowUpSweepTick = time.Minute

type prFollowUpSweeper interface {
	SweepPRFollowUps(ctx context.Context, resume func(context.Context, domain.SessionID) error) error
}

// runPRFollowUpSweep picks up PR work an agent was told about but left: a
// merge conflict, failing CI or an unanswered review thread, starting a stopped
// agent first, since PR reactions only run when a PR's facts change (see
// lifecycle.SweepPRFollowUps).
func runPRFollowUpSweep(ctx context.Context, sweeper prFollowUpSweeper, sessions sessionLifecycle, log *slog.Logger) {
	resume := func(ctx context.Context, id domain.SessionID) error {
		_, err := sessions.ResumeAgentAutomatically(ctx, id)
		return err
	}
	ticker := time.NewTicker(prFollowUpSweepTick)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if err := sweeper.SweepPRFollowUps(ctx, resume); err != nil && ctx.Err() == nil {
			log.Warn("picking up PR work agents left failed", "err", err)
		}
	}
}
