package store

import (
	"context"
	"database/sql"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const (
	checkpointInterval = time.Second
	checkpointPages    = 1000
)

// WriterCheckpointPages is the log size, about 31 MiB, at which the writer checkpoints itself. It stays under journal_size_limit.
const WriterCheckpointPages = 8000

// StartCheckpoints runs checkpoints on db, so their disk syncs do not stall the writer. Close stops them and closes db.
func (s *Store) StartCheckpoints(db *sql.DB) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.stopCheckpoints = func() error {
		cancel()
		<-done
		return db.Close()
	}
	go func() {
		defer close(done)
		ticker := time.NewTicker(checkpointInterval)
		defer ticker.Stop()
		failing := false
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			err := checkpoint(ctx, db)
			if err != nil && ctx.Err() == nil && !failing {
				slog.Warn("background database checkpoint failed; retrying every second", "error", err)
			}
			failing = err != nil
		}
	}()
}

func checkpoint(ctx context.Context, db *sql.DB) error {
	var busy, logged, copied int
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(NOOP)`).Scan(&busy, &logged, &copied); err != nil {
		return errors.Errorf("read checkpoint backlog: %w", err)
	}
	// The log restarts only when no write lands during a checkpoint, which past this size only the writer can ensure.
	if logged-copied < checkpointPages || logged >= WriterCheckpointPages {
		return nil
	}
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(PASSIVE)`).Scan(&busy, &logged, &copied); err != nil {
		return errors.Errorf("checkpoint: %w", err)
	}
	return nil
}
