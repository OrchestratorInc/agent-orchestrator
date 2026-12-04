package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// maxUsageBrowserCount caps one stored counter, like the message counts.
const maxUsageBrowserCount = 1000000000

// UsageBrowserRunBatch is one session's unsent browser counts for one mode.
// Counters holds only names from the daemon's fixed list.
type UsageBrowserRunBatch struct {
	SessionID          string
	ProjectID          string
	ProjectTelemetryID string
	Mode               string
	Kind               string
	Harness            string
	Counters           map[string]int64
}

// RecordUsageBrowserCounts adds counts for one browser command or run, or one
// approval check inside a run. Nothing is recorded while usage telemetry is
// off, and standalone sessions are excluded like Chat messages.
func (s *Store) RecordUsageBrowserCounts(ctx context.Context, session domain.SessionID, mode string, counters map[string]int64) error {
	if !s.usageAllowed() || len(counters) == 0 {
		return nil
	}
	if mode != "run" && mode != "command" {
		return fmt.Errorf("usage browser mode %q", mode)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for counter, n := range counters {
		if n <= 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO usage_browser_run_counts (session_id, mode, counter, value)
			SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND project_id IS NOT NULL)
			ON CONFLICT(session_id, mode, counter) DO UPDATE SET
				value = MIN(usage_browser_run_counts.value + excluded.value, ?)`,
			string(session), mode, counter, n, string(session), maxUsageBrowserCount); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// DrainUsageBrowserRuns atomically reserves the unsent counts of at most limit
// session and mode pairs, deleting them as they are read.
func (s *Store) DrainUsageBrowserRuns(ctx context.Context, limit int, terminatedOnly bool, installID string) ([]UsageBrowserRunBatch, error) {
	if installID == "" {
		return nil, fmt.Errorf("usage identity requires install")
	}
	if limit < 1 || limit > 1000 {
		limit = 1000
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	out, err := func() ([]UsageBrowserRunBatch, error) {
		rows, err := tx.QueryContext(ctx, `SELECT c.session_id, c.mode, s.project_id, s.kind, s.harness
		FROM usage_browser_run_counts c JOIN sessions s ON s.id = c.session_id
		WHERE c.value > 0 AND s.project_id IS NOT NULL AND (? = 0 OR s.is_terminated = 1)
		GROUP BY c.session_id, c.mode ORDER BY c.session_id, c.mode LIMIT ?`, terminatedOnly, limit)
		if err != nil {
			return nil, err
		}
		defer func() { _ = rows.Close() }()
		var batches []UsageBrowserRunBatch
		for rows.Next() {
			b := UsageBrowserRunBatch{Counters: map[string]int64{}}
			if err := rows.Scan(&b.SessionID, &b.Mode, &b.ProjectID, &b.Kind, &b.Harness); err != nil {
				return nil, err
			}
			batches = append(batches, b)
		}
		return batches, rows.Err()
	}()
	if err != nil {
		return nil, err
	}
	for i := range out {
		b := &out[i]
		if err := func() error {
			rows, err := tx.QueryContext(ctx, `SELECT counter, value FROM usage_browser_run_counts
				WHERE session_id = ? AND mode = ? AND value > 0`, b.SessionID, b.Mode)
			if err != nil {
				return err
			}
			defer func() { _ = rows.Close() }()
			for rows.Next() {
				var counter string
				var n int64
				if err := rows.Scan(&counter, &n); err != nil {
					return err
				}
				b.Counters[counter] = n
			}
			return rows.Err()
		}(); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO usage_project_identity
			(project_id, install_id, telemetry_id) VALUES (?, ?, ?)`,
			b.ProjectID, installID, uuid.NewString()); err != nil {
			return nil, err
		}
		if err := tx.QueryRowContext(ctx, `SELECT telemetry_id FROM usage_project_identity
			WHERE project_id = ? AND install_id = ?`, b.ProjectID, installID).Scan(&b.ProjectTelemetryID); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM usage_browser_run_counts
			WHERE session_id = ? AND mode = ?`, b.SessionID, b.Mode); err != nil {
			return nil, err
		}
	}
	return out, tx.Commit()
}

// DiscardUsageBrowserRuns clears unsent browser counts when the installation
// opts out.
func (s *Store) DiscardUsageBrowserRuns(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM usage_browser_run_counts`)
	return err
}
