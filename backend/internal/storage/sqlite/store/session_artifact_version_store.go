package store

import (
	"cmp"
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListLatestSessionArtifactVersions returns the newest version of each
// artifact path of a session, ordered by path.
func (s *Store) ListLatestSessionArtifactVersions(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactVersion, error) {
	rows, err := s.qr.ListLatestSessionArtifactVersions(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list latest artifact versions for %s: %w", id, err)
	}
	out := make([]domain.SessionArtifactVersion, len(rows))
	for i, row := range rows {
		out[i] = sessionArtifactVersionFromGen(row.SessionArtifactVersion, id, row.Path)
	}
	return out, nil
}

// ListSessionArtifactVersions returns every version of one artifact path,
// newest first.
func (s *Store) ListSessionArtifactVersions(ctx context.Context, id domain.SessionID, path string) ([]domain.SessionArtifactVersion, error) {
	rows, err := s.qr.ListSessionArtifactVersions(ctx, gen.ListSessionArtifactVersionsParams{SessionID: id, Path: path})
	if err != nil {
		return nil, errors.Errorf("list artifact versions for %s %q: %w", id, path, err)
	}
	out := make([]domain.SessionArtifactVersion, len(rows))
	for i, row := range rows {
		out[i] = sessionArtifactVersionFromGen(row, id, path)
	}
	return out, nil
}

// AppendSessionArtifactVersion inserts v as the next version of the artifact at
// its path, creating the artifact if there is none and ignoring v.Version and
// v.ArtifactID, and then removes that artifact's oldest versions so at most keep
// remain (keep <= 0 keeps all). It returns the inserted version and the hashes
// of the removed rows.
func (s *Store) AppendSessionArtifactVersion(ctx context.Context, v domain.SessionArtifactVersion, keep int) (domain.SessionArtifactVersion, []string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var (
		row    gen.SessionArtifactVersion
		pruned []string
	)
	err := s.inTx(ctx, "append artifact version", func(q *gen.Queries) error {
		if err := q.InsertSessionArtifact(ctx, gen.InsertSessionArtifactParams{
			ID: uuid.NewString(), SessionID: v.SessionID, Path: v.Path, CreatedAt: v.CreatedAt,
		}); err != nil {
			return err
		}
		artifactID, err := q.GetSessionArtifactID(ctx, gen.GetSessionArtifactIDParams{SessionID: v.SessionID, Path: v.Path})
		if err != nil {
			return err
		}
		next, err := q.NextSessionArtifactVersion(ctx, artifactID)
		if err != nil {
			return err
		}
		row, err = q.InsertSessionArtifactVersion(ctx, gen.InsertSessionArtifactVersionParams{
			ArtifactID: artifactID, Version: next, Sha256: v.SHA256, Size: v.Size,
			ContentType: v.ContentType, Mtime: v.ModTime.UnixNano(), CreatedAt: v.CreatedAt,
			Source: string(cmp.Or(v.Source, domain.ArtifactVersionSourceAgent)), Harness: string(v.Harness), RestoredFrom: v.RestoredFrom,
		})
		if err != nil {
			return err
		}
		if keep <= 0 || next <= int64(keep) {
			return nil
		}
		pruned, err = q.DeleteSessionArtifactVersionsBelow(ctx, gen.DeleteSessionArtifactVersionsBelowParams{
			ArtifactID: artifactID, MinVersion: next - int64(keep) + 1,
		})
		return err
	})
	if err != nil {
		return domain.SessionArtifactVersion{}, nil, errors.Errorf("%s %q: %w", v.SessionID, v.Path, err)
	}
	return sessionArtifactVersionFromGen(row, v.SessionID, v.Path), pruned, nil
}

// DeleteSessionArtifactWithVersions removes the artifact at one path and its
// version rows in one transaction, for when the user deletes that file, and
// returns the removed versions' hashes.
func (s *Store) DeleteSessionArtifactWithVersions(ctx context.Context, id domain.SessionID, path string) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var sums []string
	err := s.inTx(ctx, "delete session artifact", func(q *gen.Queries) error {
		var err error
		sums, err = deleteArtifactWithVersions(ctx, q, id, path)
		return err
	})
	if err != nil {
		return nil, errors.Errorf("delete artifact for %s: %w", id, err)
	}
	return sums, nil
}

func deleteArtifactWithVersions(ctx context.Context, q *gen.Queries, id domain.SessionID, path string) ([]string, error) {
	removed, err := q.DeleteSessionArtifactPathVersions(ctx, gen.DeleteSessionArtifactPathVersionsParams{SessionID: id, Path: path})
	if err == nil {
		err = q.DeleteSessionArtifact(ctx, gen.DeleteSessionArtifactParams{SessionID: id, Path: path})
	}
	if err != nil {
		return nil, errors.Errorf("%q: %w", path, err)
	}
	return removed, nil
}

// DeleteSessionArtifactsWithVersions removes only rows that still match the staged files.
func (s *Store) DeleteSessionArtifactsWithVersions(ctx context.Context, id domain.SessionID, expected map[string]domain.SessionArtifactRecord, replaced func(domain.SessionArtifactRecord) bool) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var sums []string
	err := s.inTx(ctx, "delete session artifacts", func(q *gen.Queries) error {
		rows, err := q.ListSessionArtifacts(ctx, id)
		if err != nil {
			return err
		}
		for _, row := range rows {
			current := row.SessionArtifact
			before, ok := expected[current.Path]
			if !ok {
				continue
			}
			record := sessionArtifactRecord(current)
			if before.ID != record.ID || before.File != record.File {
				if !replaced(record) {
					return domain.ErrSessionArtifactsChanged
				}
				continue
			}
			removed, err := deleteArtifactWithVersions(ctx, q, id, current.Path)
			if err != nil {
				return err
			}
			sums = append(sums, removed...)
		}
		return nil
	})
	if err != nil {
		return nil, errors.Errorf("delete artifacts for %s: %w", id, err)
	}
	return sums, nil
}

// CountSessionArtifactVersionsBySHA counts a session's version rows, across
// all paths, whose content is the blob named by sha.
func (s *Store) CountSessionArtifactVersionsBySHA(ctx context.Context, id domain.SessionID, sha string) (int64, error) {
	n, err := s.qr.CountSessionArtifactVersionsBySHA(ctx, gen.CountSessionArtifactVersionsBySHAParams{SessionID: id, Sha256: sha})
	if err != nil {
		return 0, errors.Errorf("count artifact versions for %s by sha: %w", id, err)
	}
	return n, nil
}

func sessionArtifactVersionFromGen(r gen.SessionArtifactVersion, session domain.SessionID, path string) domain.SessionArtifactVersion {
	return domain.SessionArtifactVersion{
		ArtifactID: r.ArtifactID, SessionID: session, Path: path, Version: r.Version, SHA256: r.Sha256, Size: r.Size,
		ContentType: r.ContentType, ModTime: time.Unix(0, r.Mtime).UTC(), CreatedAt: r.CreatedAt,
		Source: domain.ArtifactVersionSource(r.Source), Harness: domain.AgentHarness(r.Harness), RestoredFrom: r.RestoredFrom,
	}
}
