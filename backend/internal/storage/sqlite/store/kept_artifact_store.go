package store

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// keepArtifacts takes a session's artifacts out of it, just before the session
// is deleted: each keeps its row and, when files says it was saved, its newest
// version.
func keepArtifacts(ctx context.Context, q *gen.Queries, kept domain.KeptArtifactSession, files domain.KeptArtifactFiles) error {
	saved, err := json.Marshal(append([]string{}, files.Saved...))
	if err != nil {
		return err
	}
	gone, err := json.Marshal(append([]string{}, files.Gone...))
	if err != nil {
		return err
	}
	if err := q.UpsertKeptArtifactSession(ctx, gen.UpsertKeptArtifactSessionParams{
		SessionID: string(kept.SessionID),
		ProjectID: sql.NullString{String: string(kept.ProjectID), Valid: kept.ProjectID != ""},
		Title:     kept.Title,
		KeptAt:    kept.KeptAt,
	}); err != nil {
		return err
	}
	if err := q.ReleaseSessionArtifacts(ctx, &kept.SessionID); err != nil {
		return err
	}
	if err := q.DeleteKeptArtifactsByID(ctx, gen.DeleteKeptArtifactsByIDParams{SessionID: kept.SessionID, ArtifactIds: string(gone)}); err != nil {
		return err
	}
	return q.DeleteKeptArtifactVersionsExcept(ctx, gen.DeleteKeptArtifactVersionsExceptParams{SessionID: kept.SessionID, ArtifactIds: string(saved)})
}

// ListKeptArtifactSessions returns the deleted sessions whose artifacts are
// kept, most recently deleted first.
func (s *Store) ListKeptArtifactSessions(ctx context.Context) ([]domain.KeptArtifactSession, error) {
	rows, err := s.qr.ListKeptArtifactSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list kept artifact sessions: %w", err)
	}
	out := make([]domain.KeptArtifactSession, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.KeptArtifactSession{
			SessionID: domain.SessionID(row.SessionID), ProjectID: domain.ProjectID(row.ProjectID), Title: row.Title, KeptAt: row.KeptAt,
		})
	}
	return out, nil
}

// GetKeptArtifactSession returns the kept record of a deleted session, and
// false when there is none or the session still exists.
func (s *Store) GetKeptArtifactSession(ctx context.Context, id domain.SessionID) (domain.KeptArtifactSession, bool, error) {
	row, err := s.qr.GetKeptArtifactSession(ctx, string(id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.KeptArtifactSession{}, false, nil
	}
	if err != nil {
		return domain.KeptArtifactSession{}, false, errors.Errorf("get kept artifact session %s: %w", id, err)
	}
	return domain.KeptArtifactSession{
		SessionID: domain.SessionID(row.SessionID), ProjectID: domain.ProjectID(row.ProjectID), Title: row.Title, KeptAt: row.KeptAt,
	}, true, nil
}

// ForgetKeptArtifactSession drops a deleted session's kept record, its artifact
// rows and their versions.
func (s *Store) ForgetKeptArtifactSession(ctx context.Context, id domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err := s.inTx(ctx, "forget kept artifacts", func(q *gen.Queries) error {
		if err := q.DeleteKeptArtifacts(ctx, id); err != nil {
			return err
		}
		return q.DeleteKeptArtifactSession(ctx, string(id))
	})
	if err != nil {
		return errors.Errorf("%s: %w", id, err)
	}
	return nil
}

// ListRemovedProjectSessionIDs returns the sessions of removed projects. Their
// rows stay, but no project lists them.
func (s *Store) ListRemovedProjectSessionIDs(ctx context.Context) ([]domain.SessionID, error) {
	ids, err := s.qr.ListRemovedProjectSessionIDs(ctx)
	if err != nil {
		return nil, errors.Errorf("list removed project sessions: %w", err)
	}
	return ids, nil
}
