package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// Deltas are folded into the projection; a later event supersedes an activity.started. Keyed rows leave their key behind.
const archiveCompactible = `(e.method IN ('message.delta', 'reasoning.delta', 'command.output.delta')
  OR (e.method = 'activity.started' AND EXISTS (
    SELECT 1 FROM conversation_provider_events later
    WHERE later.conversation_id = e.conversation_id
      AND later.method IN ('activity.started', 'activity.completed')
      AND json_extract(later.payload_json, '$.providerItemId') = json_extract(e.payload_json, '$.providerItemId')
      AND later.id > e.id)))`

const keepCompactedKeys = `INSERT OR IGNORE INTO conversation_provider_event_keys (conversation_id, provider_event_id)
SELECT e.conversation_id, e.provider_event_id FROM conversation_provider_events AS e
WHERE e.provider_event_id <> '' AND `

// Rows of a turn that overlapped the previous one are left for the sweep.
const settledTurnRange = `WITH bounds AS (
    SELECT json_extract(settled.payload_json, '$.providerTurnId') AS turn, COALESCE(
        (SELECT MAX(c.id) FROM conversation_provider_events c
         WHERE c.branch_id = settled.branch_id AND c.method = 'turn.completed' AND c.id < ?2),
        0) AS after_id
    FROM conversation_provider_events settled
    WHERE settled.id = ?2 AND json_extract(settled.payload_json, '$.providerTurnId') <> ''
)
`

const settledTurnRows = `e.conversation_id = ?1
  AND e.id > (SELECT after_id FROM bounds) AND e.id < ?2
  AND e.method IN ('message.delta', 'reasoning.delta', 'command.output.delta', 'activity.started')
  AND json_extract(e.payload_json, '$.providerTurnId') = (SELECT turn FROM bounds)`

var compactSettledTurnQueries = []string{
	settledTurnRange + keepCompactedKeys + settledTurnRows + ` AND ` + archiveCompactible,
	settledTurnRange + `DELETE FROM conversation_provider_events AS e
WHERE ` + settledTurnRows + ` AND ` + archiveCompactible,
}

func lastArchivedID(ctx context.Context, db gen.DBTX) (int64, error) {
	var id int64
	if err := db.QueryRowContext(ctx, `SELECT last_insert_rowid()`).Scan(&id); err != nil {
		return 0, errors.Errorf("read archived event id: %w", err)
	}
	return id, nil
}

func compactSettledTurnArchive(ctx context.Context, db gen.DBTX, conversationID string, completedID int64) error {
	for _, query := range compactSettledTurnQueries {
		if _, err := db.ExecContext(ctx, query, conversationID, completedID); err != nil {
			return errors.Errorf("compact settled turn archive: %w", err)
		}
	}
	return nil
}

// ProviderArchiveSweepBatch bounds how long one sweep transaction holds the writer.
const ProviderArchiveSweepBatch = 2000

// ProviderArchiveSweep reports what one SweepProviderArchive call did.
type ProviderArchiveSweep struct {
	Scanned int64
	Deleted int64
	Done    bool
}

const sweepRange = `e.id > ?1 AND e.id <= ?2`

var sweepQueries = []string{
	keepCompactedKeys + sweepRange + ` AND ` + archiveCompactible,
	`DELETE FROM conversation_provider_events AS e
WHERE ` + sweepRange + ` AND ` + archiveCompactible,
}

// SweepProviderArchive compacts the next batch of rows older than settledBefore that turn settlement missed.
func (s *Store) SweepProviderArchive(ctx context.Context, settledBefore time.Time) (ProviderArchiveSweep, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return ProviderArchiveSweep{}, err
	}
	defer s.writeMu.Unlock()
	var out ProviderArchiveSweep
	err := s.inTxDB(ctx, "sweep provider archive", func(_ *gen.Queries, db gen.DBTX) error {
		var cursor int64
		if err := db.QueryRowContext(ctx,
			`SELECT swept_through_id FROM conversation_provider_event_sweep WHERE id = 1`).Scan(&cursor); err != nil {
			return errors.Errorf("read sweep cursor: %w", err)
		}
		var last sql.NullInt64
		if err := db.QueryRowContext(ctx, `SELECT MAX(id) FROM (
    SELECT id FROM conversation_provider_events WHERE id > ?1 ORDER BY id LIMIT ?2)`,
			cursor, ProviderArchiveSweepBatch).Scan(&last); err != nil {
			return errors.Errorf("read archive batch: %w", err)
		}
		if !last.Valid {
			out.Done = true
			return nil
		}
		var recent sql.NullInt64
		if err := db.QueryRowContext(ctx, `SELECT MIN(id) FROM conversation_provider_events
WHERE id > ?1 AND id <= ?2 AND received_at >= ?3`, cursor, last.Int64, settledBefore).Scan(&recent); err != nil {
			return errors.Errorf("find unsettled archive rows: %w", err)
		}
		if recent.Valid {
			last.Int64 = recent.Int64 - 1
			out.Done = true
		}
		if err := db.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM conversation_provider_events WHERE id > ?1 AND id <= ?2`, cursor, last.Int64).Scan(&out.Scanned); err != nil {
			return errors.Errorf("count archive batch: %w", err)
		}
		if _, err := db.ExecContext(ctx, sweepQueries[0], cursor, last.Int64); err != nil {
			return errors.Errorf("keep compacted archive keys: %w", err)
		}
		res, err := db.ExecContext(ctx, sweepQueries[1], cursor, last.Int64)
		if err != nil {
			return errors.Errorf("compact archive batch: %w", err)
		}
		if out.Deleted, err = res.RowsAffected(); err != nil {
			return err
		}
		if _, err := db.ExecContext(ctx,
			`UPDATE conversation_provider_event_sweep SET swept_through_id = ?1 WHERE id = 1`, last.Int64); err != nil {
			return errors.Errorf("advance sweep cursor: %w", err)
		}
		return nil
	})
	return out, err
}

// ReclaimFreePages runs incremental_vacuum (ao.db is auto_vacuum=INCREMENTAL) and returns the remaining free pages.
func (s *Store) ReclaimFreePages(ctx context.Context, pages int64) (int64, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return 0, err
	}
	defer s.writeMu.Unlock()
	if err := s.IncrementalVacuum(ctx, pages); err != nil {
		return 0, err
	}
	return s.FreelistCount(ctx)
}

func compactedProviderEvent(ctx context.Context, db gen.DBTX, conversationID, providerEventID string) (bool, error) {
	if providerEventID == "" {
		return false, nil
	}
	var found int
	err := db.QueryRowContext(ctx, `SELECT 1 FROM conversation_provider_event_keys
WHERE conversation_id = ? AND provider_event_id = ?`, conversationID, providerEventID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read compacted provider event key: %w", err)
	}
	return true, nil
}
