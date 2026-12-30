package store

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListOrchestratorRoutineRuns returns the runtime state of every routine that has run.
func (s *Store) ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error) {
	rows, err := s.qr.ListOrchestratorRoutineRuns(ctx)
	if err != nil {
		return nil, errors.Errorf("list routine runs: %w", err)
	}
	out := make([]domain.OrchestratorRoutineRun, len(rows))
	for i, row := range rows {
		out[i] = domain.OrchestratorRoutineRun{
			RoutineID: row.RoutineID, ProjectID: domain.ProjectID(row.ProjectID), LastRunAt: nullTimeToTime(row.LastRunAt),
			LastFingerprint: row.LastFingerprint, LastResult: domain.RoutineRunResult(row.LastResult),
			WorkerSessionID: domain.SessionID(row.WorkerSessionID), MissedCount: row.MissedCount, UpdatedAt: row.UpdatedAt,
		}
	}
	return out, nil
}

// PutOrchestratorRoutineRun saves the runtime state of one routine.
func (s *Store) PutOrchestratorRoutineRun(ctx context.Context, run domain.OrchestratorRoutineRun) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return putRoutineRun(ctx, s.qw, run)
}

func putRoutineRun(ctx context.Context, q *gen.Queries, run domain.OrchestratorRoutineRun) error {
	err := q.PutOrchestratorRoutineRun(ctx, gen.PutOrchestratorRoutineRunParams{
		RoutineID: run.RoutineID, ProjectID: string(run.ProjectID), LastRunAt: nullTime(run.LastRunAt.UTC()),
		LastFingerprint: run.LastFingerprint, LastResult: string(run.LastResult), WorkerSessionID: string(run.WorkerSessionID), MissedCount: run.MissedCount,
		UpdatedAt: run.UpdatedAt.UTC(),
	})
	if err != nil {
		return errors.Errorf("save run of routine %s: %w", run.RoutineID, err)
	}
	return nil
}
