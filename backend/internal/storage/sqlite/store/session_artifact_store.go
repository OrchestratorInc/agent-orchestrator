package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// AddSessionArtifacts registers deliverables with their observed file identity
// and returns all registered paths, oldest first. Files the user saved from chat
// are registered with them. Registering a path again keeps its ID and
// registration time. It returns false for an unknown session.
func (s *Store) AddSessionArtifacts(ctx context.Context, id domain.SessionID, registrations []domain.SessionArtifactRegistration, registeredAt time.Time) ([]string, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var registered []string
	found := true
	err := s.inTx(ctx, "add session artifacts", func(q *gen.Queries) error {
		var err error
		if found, err = q.SessionIDExists(ctx, id); err != nil || !found {
			return err
		}
		for _, registration := range registrations {
			path := registration.Path
			if err := q.InsertSessionArtifact(ctx, gen.InsertSessionArtifactParams{
				ID: uuid.NewString(), SessionID: id, Path: path, CreatedAt: registeredAt,
			}); err != nil {
				return err
			}
			if err := q.RegisterSessionArtifact(ctx, gen.RegisterSessionArtifactParams{
				SessionID: id, Path: path, RegisteredAt: sql.NullTime{Time: registeredAt, Valid: true},
				FileDev: int64(registration.File.Dev), FileIno: int64(registration.File.Ino), FileBirth: registration.File.Birth, FileGeneration: int64(registration.File.Generation), FileMtime: registration.File.ModTime, //nolint:gosec // stored as SQLite's signed integer and read back the same way
			}); err != nil {
				return err
			}
		}
		if err := registerSavedArtifacts(ctx, q, id, registeredAt); err != nil {
			return err
		}
		registered, err = q.ListRegisteredSessionArtifactPaths(ctx, id)
		return err
	})
	if err != nil {
		return nil, false, errors.Errorf("add session artifacts for %s: %w", id, err)
	}
	return registered, found, nil
}

// MarkSessionArtifactSaved records that the user saved the file from chat.
func (s *Store) MarkSessionArtifactSaved(ctx context.Context, id domain.SessionID, saved domain.SessionArtifactRegistration, savedAt time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err := s.inTx(ctx, "mark session artifact saved", func(q *gen.Queries) error {
		if err := q.InsertSessionArtifact(ctx, gen.InsertSessionArtifactParams{
			ID: uuid.NewString(), SessionID: id, Path: saved.Path, CreatedAt: savedAt,
			FileDev: int64(saved.File.Dev), FileIno: int64(saved.File.Ino), FileBirth: saved.File.Birth, FileGeneration: int64(saved.File.Generation), FileMtime: saved.File.ModTime, //nolint:gosec // stored as SQLite's signed integer and read back the same way
		}); err != nil {
			return err
		}
		return q.MarkSessionArtifactSaved(ctx, gen.MarkSessionArtifactSavedParams{
			SessionID: id, Path: saved.Path, SavedAt: sql.NullTime{Time: savedAt, Valid: true},
		})
	})
	if err != nil {
		return errors.Errorf("mark session artifact saved for %s: %w", id, err)
	}
	return nil
}

// RegisterSavedSessionArtifacts registers the files the user saved from chat.
func (s *Store) RegisterSavedSessionArtifacts(ctx context.Context, id domain.SessionID, registeredAt time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := registerSavedArtifacts(ctx, s.qw, id, registeredAt); err != nil {
		return errors.Errorf("register saved session artifacts for %s: %w", id, err)
	}
	return nil
}

func registerSavedArtifacts(ctx context.Context, q *gen.Queries, id domain.SessionID, registeredAt time.Time) error {
	return q.RegisterSavedSessionArtifacts(ctx, gen.RegisterSavedSessionArtifactsParams{
		SessionID: id, RegisteredAt: sql.NullTime{Time: registeredAt, Valid: true},
	})
}

// ListSessionArtifacts returns the session's artifact rows, by path, with
// HasVersions set for a scan to plan from.
func (s *Store) ListSessionArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactRecord, error) {
	rows, err := s.qr.ListSessionArtifacts(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list session artifacts for %s: %w", id, err)
	}
	out := make([]domain.SessionArtifactRecord, 0, len(rows))
	for _, row := range rows {
		record := sessionArtifactRecord(row.SessionArtifact)
		record.HasVersions = row.HasVersions != 0
		out = append(out, record)
	}
	return out, nil
}

// ListSessionArtifactsForSessions returns the artifact rows of each of the
// given sessions, keyed by session. A row may name a file that no longer
// exists; reads ignore it until a file is written there again.
func (s *Store) ListSessionArtifactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.SessionArtifactRecord, error) {
	out := make(map[domain.SessionID][]domain.SessionArtifactRecord)
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("marshal session ids: %w", err)
	}
	rows, err := s.qr.ListSessionArtifactsForSessions(ctx, string(encoded))
	if err != nil {
		return nil, errors.Errorf("list session artifacts: %w", err)
	}
	for _, row := range rows {
		record := sessionArtifactRecord(row.SessionArtifact)
		record.HasVersions = row.HasVersions != 0
		out[record.SessionID] = append(out[record.SessionID], record)
	}
	return out, nil
}

// ApplySessionArtifactChanges applies one scan's changes to the session's
// artifact rows in one transaction. A row that no longer has the path the
// changes expect, a dropped one registered or given a version since, or a move
// onto a path another artifact has taken since, fails the whole set with
// domain.ErrSessionArtifactsChanged.
func (s *Store) ApplySessionArtifactChanges(ctx context.Context, id domain.SessionID, changes domain.SessionArtifactChanges) error {
	if changes.Empty() {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err := s.inTx(ctx, "apply session artifact changes", func(q *gen.Queries) error {
		for _, drop := range changes.Drop {
			n, err := q.ForgetSessionArtifact(ctx, gen.ForgetSessionArtifactParams{ID: drop.ID, Path: drop.Path})
			if err != nil {
				return err
			}
			if n != 1 {
				return domain.ErrSessionArtifactsChanged
			}
		}
		// Moves go through a path no file can have first, so artifacts that
		// take each other's paths never meet on one.
		for _, move := range changes.Move {
			if err := moveSessionArtifact(ctx, q, move.ID, move.From, movingPath(move.ID), nil, domain.FileIdentity{}); err != nil {
				return err
			}
		}
		for _, move := range changes.Move {
			if err := moveSessionArtifact(ctx, q, move.ID, movingPath(move.ID), move.To, move.PreviousPaths, move.File); err != nil {
				return err
			}
		}
		for _, update := range changes.SetFile {
			n, err := q.SetSessionArtifactFile(ctx, gen.SetSessionArtifactFileParams{
				ID: update.ID, Path: update.Path,
				FileDev: int64(update.File.Dev), FileIno: int64(update.File.Ino), FileBirth: update.File.Birth, FileGeneration: int64(update.File.Generation), FileMtime: update.File.ModTime, //nolint:gosec // stored as SQLite's signed integer and read back the same way
			})
			if err != nil {
				return err
			}
			if n != 1 {
				return domain.ErrSessionArtifactsChanged
			}
		}
		for _, forget := range changes.Forget {
			n, err := q.ForgetSessionArtifact(ctx, gen.ForgetSessionArtifactParams{ID: forget.ID, Path: forget.Path})
			if err != nil {
				return err
			}
			if n == 1 {
				continue
			}
			// Kept for its history, with no file; or changed since it was read.
			if n, err = q.SetSessionArtifactFile(ctx, gen.SetSessionArtifactFileParams{ID: forget.ID, Path: forget.Path}); err != nil {
				return err
			}
			if n != 1 {
				return domain.ErrSessionArtifactsChanged
			}
		}
		for _, row := range changes.Insert {
			if err := q.InsertSessionArtifact(ctx, gen.InsertSessionArtifactParams{
				ID: row.ID, SessionID: id, Path: row.Path, CreatedAt: row.CreatedAt,
				FileDev: int64(row.File.Dev), FileIno: int64(row.File.Ino), FileBirth: row.File.Birth, FileGeneration: int64(row.File.Generation), FileMtime: row.File.ModTime, //nolint:gosec // see above
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, domain.ErrSessionArtifactsChanged) {
			return domain.ErrSessionArtifactsChanged
		}
		return errors.Errorf("apply session artifact changes for %s: %w", id, err)
	}
	return nil
}

// movingPath is where an artifact's row waits during a move. A
// path in the artifact directory never starts with a NUL byte.
func movingPath(id string) string {
	return "\x00moving/" + id
}

func moveSessionArtifact(ctx context.Context, q *gen.Queries, id, from, to string, previous []string, file domain.FileIdentity) error {
	if previous == nil {
		previous = []string{}
	}
	encoded, err := json.Marshal(previous)
	if err != nil {
		return err
	}
	n, err := q.MoveSessionArtifact(ctx, gen.MoveSessionArtifactParams{
		ID: id, FromPath: from, ToPath: to, PreviousPaths: string(encoded),
		FileDev: int64(file.Dev), FileIno: int64(file.Ino), FileBirth: file.Birth, FileGeneration: int64(file.Generation), FileMtime: file.ModTime, //nolint:gosec // see ApplySessionArtifactChanges
	})
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrSessionArtifactsChanged
	}
	return nil
}

func sessionArtifactRecord(row gen.SessionArtifact) domain.SessionArtifactRecord {
	record := domain.SessionArtifactRecord{
		ID:        row.ID,
		SessionID: row.SessionID,
		Path:      row.Path,
		File:      domain.FileIdentity{Dev: uint64(row.FileDev), Ino: uint64(row.FileIno), Birth: row.FileBirth, Generation: uint64(row.FileGeneration), ModTime: row.FileMtime}, //nolint:gosec // written from these uint64 values
		CreatedAt: row.CreatedAt,
	}
	if row.RegisteredAt.Valid {
		registeredAt := row.RegisteredAt.Time
		record.RegisteredAt = &registeredAt
	}
	if row.SavedAt.Valid {
		savedAt := row.SavedAt.Time
		record.SavedAt = &savedAt
	}
	if json.Unmarshal([]byte(row.PreviousPaths), &record.PreviousPaths) != nil {
		record.PreviousPaths = nil
	}
	return record
}

// RemoveSessionArtifact forgets the artifact at path, if any, after the user
// deleted its file.
func (s *Store) RemoveSessionArtifact(ctx context.Context, id domain.SessionID, path string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteSessionArtifact(ctx, gen.DeleteSessionArtifactParams{SessionID: id, Path: path}); err != nil {
		return errors.Errorf("remove session artifact for %s: %w", id, err)
	}
	return nil
}

// ClearSessionArtifacts forgets every artifact of the session and its versions,
// for when the user deletes the session's artifacts.
func (s *Store) ClearSessionArtifacts(ctx context.Context, id domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteSessionArtifacts(ctx, id); err != nil {
		return errors.Errorf("clear session artifacts for %s: %w", id, err)
	}
	return nil
}
