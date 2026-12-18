package sessionmanager

import (
	"context"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// StopAgentsForQuit releases processes without terminating sessions or removing worktrees.
func (m *Manager) StopAgentsForQuit(ctx context.Context) error {
	records, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("stop agents for quit: %w", err)
	}
	errs := make(chan error, len(records))
	var workers sync.WaitGroup
	for _, rec := range records {
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		workers.Go(func() {
			release, shellErr := m.suspendShellTerminals(ctx, rec.ID)
			if release != nil {
				defer release()
			}
			reviewErr := m.teardownReviewerTerminal(ctx, rec.ID)
			var stopErr error
			if rec.Activity.State == domain.ActivityExited {
				// A disconnected controller can still have a surviving provider host.
				if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat || rec.Metadata.RuntimeHandleID != "" {
					stopErr = m.releaseTerminalRuntime(ctx, rec)
					if stopErr == nil {
						stopErr = m.stopAgentController(ctx, rec)
					}
				}
			} else {
				_, stopErr = m.exitAgent(ctx, rec.ID, true, m.beginQuitExitOperation)
				if errors.Is(stopErr, ErrAgentExited) {
					stopErr = nil
				}
			}
			if err := errors.Join(shellErr, reviewErr, stopErr); err != nil {
				errs <- errors.Errorf("stop agent %s for quit: %w", rec.ID, err)
			}
		})
	}
	workers.Wait()
	close(errs)
	var failures []error
	for err := range errs {
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}
