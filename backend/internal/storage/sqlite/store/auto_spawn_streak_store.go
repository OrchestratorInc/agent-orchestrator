package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListAutoSpawnStreaks returns every stored run of failed automatic starts.
func (s *Store) ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error) {
	rows, err := s.qr.ListAutoSpawnStreaks(ctx)
	if err != nil {
		return nil, errors.Errorf("list auto spawn streaks: %w", err)
	}
	out := make([]domain.AutoSpawnStreak, 0, len(rows))
	for _, row := range rows {
		streak := domain.AutoSpawnStreak{
			ProjectID:    domain.ProjectID(row.ProjectID),
			AutomationID: domain.AutomationID(row.AutomationID),
			Harness:      domain.AgentHarness(row.Harness),
			Model:        row.Model,
			Effort:       row.Effort,
			Kind:         domain.SessionKind(row.Kind),
			Settings:     row.Settings,
			ErrorCode:    row.ErrorCode,
			Message:      row.Message,
			Failures:     int(row.Failures),
			FailedAt:     time.UnixMilli(row.FailedAtMs).UTC(),
		}
		if row.PausedAtMs.Valid {
			streak.PausedAt = time.UnixMilli(row.PausedAtMs.Int64).UTC()
		}
		out = append(out, streak)
	}
	return out, nil
}

// SaveAutoSpawnStreak records a launch configuration's streak, replacing the
// one stored for the same configuration.
func (s *Store) SaveAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	pausedAt := sql.NullInt64{}
	if !streak.PausedAt.IsZero() {
		pausedAt = sql.NullInt64{Int64: streak.PausedAt.UnixMilli(), Valid: true}
	}
	if err := s.qw.UpsertAutoSpawnStreak(ctx, gen.UpsertAutoSpawnStreakParams{
		ProjectID:    string(streak.ProjectID),
		AutomationID: string(streak.AutomationID),
		Harness:      string(streak.Harness),
		Model:        streak.Model,
		Effort:       streak.Effort,
		Kind:         string(streak.Kind),
		Settings:     streak.Settings,
		ErrorCode:    streak.ErrorCode,
		Message:      streak.Message,
		Failures:     int64(streak.Failures),
		FailedAtMs:   streak.FailedAt.UnixMilli(),
		PausedAtMs:   pausedAt,
	}); err != nil {
		return errors.Errorf("save auto spawn streak for %s: %w", streak.ProjectID, err)
	}
	return nil
}

// DeleteAutoSpawnStreak forgets the streak stored for streak's launch
// configuration; only its identifying fields are read.
func (s *Store) DeleteAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteAutoSpawnStreak(ctx, gen.DeleteAutoSpawnStreakParams{
		ProjectID:    string(streak.ProjectID),
		AutomationID: string(streak.AutomationID),
		Harness:      string(streak.Harness),
		Model:        streak.Model,
		Effort:       streak.Effort,
		Kind:         string(streak.Kind),
	}); err != nil {
		return errors.Errorf("delete auto spawn streak for %s: %w", streak.ProjectID, err)
	}
	return nil
}

// PruneAutoSpawnStreaks deletes streaks that have not paused and last failed
// before failedBefore, and pauses that began before pausedBefore.
func (s *Store) PruneAutoSpawnStreaks(ctx context.Context, failedBefore, pausedBefore time.Time) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	if err := s.qw.PruneAutoSpawnStreaks(ctx, gen.PruneAutoSpawnStreaksParams{
		FailedBeforeMs: failedBefore.UnixMilli(),
		PausedBeforeMs: sql.NullInt64{Int64: pausedBefore.UnixMilli(), Valid: true},
	}); err != nil {
		return errors.Errorf("prune auto spawn streaks: %w", err)
	}
	return nil
}
