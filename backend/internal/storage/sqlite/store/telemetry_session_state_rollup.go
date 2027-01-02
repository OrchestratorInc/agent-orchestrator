package store

import (
	"context"
	"database/sql"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// LoadSessionStateRollup returns the stored open state-rollup window, or nil
// when none was saved.
func (s *Store) LoadSessionStateRollup(ctx context.Context) ([]byte, error) {
	var state string
	err := s.readDB.QueryRowContext(ctx, `SELECT state FROM telemetry_session_state_rollup WHERE singleton = 1`).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return []byte(state), nil
}

// SaveSessionStateRollup replaces the stored open state-rollup window.
func (s *Store) SaveSessionStateRollup(ctx context.Context, state []byte) error {
	_, err := s.writeDB.ExecContext(ctx, `
INSERT INTO telemetry_session_state_rollup (singleton, state) VALUES (1, ?)
ON CONFLICT (singleton) DO UPDATE SET state = excluded.state`, string(state))
	return err
}
