package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// TelemetryEventRecord is the store-facing representation of a telemetry row.
type TelemetryEventRecord struct {
	ID          string
	OccurredAt  time.Time
	Name        string
	Source      string
	Level       string
	ProjectID   *domain.ProjectID
	SessionID   *domain.SessionID
	RequestID   string
	PayloadJSON string
}

// CreateTelemetryEvent persists one telemetry event row.
func (s *Store) CreateTelemetryEvent(ctx context.Context, rec TelemetryEventRecord) error {
	arg := gen.CreateTelemetryEventParams{
		ID:          rec.ID,
		OccurredAt:  rec.OccurredAt.UTC(),
		Name:        rec.Name,
		Source:      rec.Source,
		Level:       rec.Level,
		RequestID:   rec.RequestID,
		PayloadJson: rec.PayloadJSON,
	}
	if rec.ProjectID != nil {
		arg.ProjectID = sql.NullString{String: string(*rec.ProjectID), Valid: true}
	}
	if rec.SessionID != nil {
		arg.SessionID = sql.NullString{String: string(*rec.SessionID), Valid: true}
	}
	if err := s.qw.CreateTelemetryEvent(ctx, arg); err != nil {
		return errors.Errorf("create telemetry event %s: %w", rec.ID, err)
	}
	return nil
}

// ListTelemetryEventsSince returns telemetry rows oldest-first from a time
// boundary, capped by limit.
func (s *Store) ListTelemetryEventsSince(ctx context.Context, since time.Time, limit int64) ([]gen.TelemetryEvent, error) {
	rows, err := s.qr.ListTelemetryEventsSince(ctx, gen.ListTelemetryEventsSinceParams{
		OccurredAt: since.UTC(),
		Limit:      limit,
	})
	if err != nil {
		return nil, errors.Errorf("list telemetry events since %s: %w", since.UTC().Format(time.RFC3339), err)
	}
	return rows, nil
}

// PruneTelemetryEventsBefore deletes at most limit rows older than before and
// returns how many rows were removed.
func (s *Store) PruneTelemetryEventsBefore(ctx context.Context, before time.Time, limit int64) (int64, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return 0, err
	}
	defer s.writeMu.Unlock()
	n, err := s.qw.PruneTelemetryEventsBefore(ctx, gen.PruneTelemetryEventsBeforeParams{
		OccurredAt: before.UTC(),
		Limit:      limit,
	})
	if err != nil {
		return 0, errors.Errorf("prune telemetry events before %s: %w", before.UTC().Format(time.RFC3339), err)
	}
	return n, nil
}

// FreelistCount returns the number of unused pages in the database file.
func (s *Store) FreelistCount(ctx context.Context) (int64, error) {
	var n int64
	if err := s.writeDB.QueryRowContext(ctx, "PRAGMA freelist_count").Scan(&n); err != nil {
		return 0, errors.Errorf("freelist_count: %w", err)
	}
	return n, nil
}

// PageCount returns the size of the database file in pages.
func (s *Store) PageCount(ctx context.Context) (int64, error) {
	var n int64
	if err := s.writeDB.QueryRowContext(ctx, "PRAGMA page_count").Scan(&n); err != nil {
		return 0, errors.Errorf("page_count: %w", err)
	}
	return n, nil
}

// MaxVacuumPages caps one IncrementalVacuum call. Every other write waits for
// the call, and each page can need hundreds of reads.
const MaxVacuumPages = int64(8)

// IncrementalVacuum reclaims up to pages free pages, at most MaxVacuumPages,
// from the database file.
func (s *Store) IncrementalVacuum(ctx context.Context, pages int64) error {
	pages = min(pages, MaxVacuumPages)
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx, fmt.Sprintf("PRAGMA incremental_vacuum(%d)", pages)); err != nil {
		return errors.Errorf("incremental_vacuum: %w", err)
	}
	return nil
}
