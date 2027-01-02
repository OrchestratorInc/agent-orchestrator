package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// UpsertSessionCleanupFacts records or updates the durable teardown facts for a
// terminated session. The session_cleanup_facts_cdc_* triggers fan out a
// session_updated CDC event when the disposition or runtime-release state
// actually changes (retry-bookkeeping-only writes are suppressed).
func (s *Store) UpsertSessionCleanupFacts(ctx context.Context, rec domain.SessionCleanupRecord) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	disposition := rec.WorkspaceDisposition
	if disposition == "" {
		// The column default is 'pending' and the CHECK rejects ''; default a
		// zero-value disposition so an unset record still writes a valid row.
		disposition = domain.DispositionPending
	}
	return s.qw.UpsertSessionCleanupFacts(ctx, gen.UpsertSessionCleanupFactsParams{
		SessionID:            rec.SessionID,
		SessionGeneration:    rec.SessionGeneration,
		RuntimeReleasedAt:    timeToNullTime(rec.RuntimeReleasedAt),
		WorkspaceDisposition: string(disposition),
		AttemptCount:         rec.AttemptCount,
		LastAttemptAt:        timeToNullTime(rec.LastAttemptAt),
		NextAttemptAt:        timeToNullTime(rec.NextAttemptAt),
		FailureCode:          rec.FailureCode,
		ReportOnly:           rec.ReportOnly,
	})
}

// GetSessionCleanupFacts returns the cleanup facts for a session, or ok=false
// when the session has no facts row yet.
func (s *Store) GetSessionCleanupFacts(ctx context.Context, id domain.SessionID) (domain.SessionCleanupRecord, bool, error) {
	row, err := s.qr.GetSessionCleanupFacts(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionCleanupRecord{}, false, nil
	}
	if err != nil {
		return domain.SessionCleanupRecord{}, false, errors.Errorf("get session cleanup facts %s: %w", id, err)
	}
	return sessionCleanupFromGen(row), true, nil
}

// ListSessionCleanupFactsForSessions batches GetSessionCleanupFacts for
// session-list reads. Only sessions that have a facts row appear in the map.
func (s *Store) ListSessionCleanupFactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionCleanupRecord, error) {
	out := make(map[domain.SessionID]domain.SessionCleanupRecord, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("marshal session ids: %w", err)
	}
	rows, err := s.qr.ListSessionCleanupFactsBySessions(ctx, string(encoded))
	if err != nil {
		return nil, errors.Errorf("list session cleanup facts: %w", err)
	}
	for _, row := range rows {
		out[row.SessionID] = sessionCleanupFromGen(row)
	}
	return out, nil
}

// listTerminalCleanupCandidatesSQL is the coarse, SESSIONS-driven candidate scan
// for the terminal-resource reconciler's boot / periodic pass. It is a
// `sessions LEFT JOIN facts` (NOT a facts-only `WHERE disposition='pending'`) so
// the pre-existing leaked backlog — terminated sessions with NO facts row — is
// still surfaced. A candidate is a terminated session with no facts row yet,
// facts stale relative to the session's cleanup_generation, or a pending cleanup
// due for retry at or before now. Terminal dispositions (removed / preserved_dirty
// / failed / not_applicable) are excluded; only a user-triggered retry revisits
// preserved_dirty / failed. The restorable-marker exclusion and terminal re-check
// are applied by the Go finalizer under the per-session lock, not in SQL.
//
// It runs as raw SQL rather than a sqlc query because sqlc 1.31's SQLite parser
// truncates the trailing clause after the final `?` placeholder — the scan's
// parameter is nested inside a WHERE group whose closing parens would be stripped
// (see the note in queries/cleanup.sql).
const listTerminalCleanupCandidatesSQL = `
SELECT s.id
FROM sessions s
LEFT JOIN session_cleanup_facts f ON f.session_id = s.id
WHERE s.is_terminated = 1
  AND (
      f.session_id IS NULL
      OR f.session_generation < s.cleanup_generation
      OR (
          f.workspace_disposition = 'pending'
          AND (f.next_attempt_at IS NULL OR f.next_attempt_at <= ?)
      )
  )
ORDER BY s.project_id, s.num;`

// ListTerminalCleanupCandidates returns the ids of terminated sessions whose
// runtime/workspace resources may still need releasing (see
// listTerminalCleanupCandidatesSQL).
func (s *Store) ListTerminalCleanupCandidates(ctx context.Context, now time.Time) ([]domain.SessionID, error) {
	rows, err := s.readDB.QueryContext(ctx, listTerminalCleanupCandidatesSQL, timeToNullTime(now))
	if err != nil {
		return nil, errors.Errorf("list terminal cleanup candidates: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var ids []domain.SessionID
	for rows.Next() {
		var id domain.SessionID
		if err := rows.Scan(&id); err != nil {
			return nil, errors.Errorf("scan terminal cleanup candidate: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("list terminal cleanup candidates: %w", err)
	}
	return ids, nil
}

func sessionCleanupFromGen(row gen.SessionCleanupFact) domain.SessionCleanupRecord {
	return domain.SessionCleanupRecord{
		SessionID:            row.SessionID,
		SessionGeneration:    row.SessionGeneration,
		RuntimeReleasedAt:    nullTimeToTime(row.RuntimeReleasedAt),
		WorkspaceDisposition: domain.WorkspaceDisposition(row.WorkspaceDisposition),
		AttemptCount:         row.AttemptCount,
		LastAttemptAt:        nullTimeToTime(row.LastAttemptAt),
		NextAttemptAt:        nullTimeToTime(row.NextAttemptAt),
		FailureCode:          row.FailureCode,
		ReportOnly:           row.ReportOnly,
	}
}
