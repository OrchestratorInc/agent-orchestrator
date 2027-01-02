package attachmentstore

import (
	"context"
	"io/fs"
	"os"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// DraftFilesID is where files attached to a new task's brief wait until it is
// sent. It stands in for a session id in this store and in the attachment
// routes; no session can have it, since theirs end in a number. The brief names
// its files by their random names, so every draft shares the one directory.
const DraftFilesID domain.SessionID = "draft-files"

// DraftFileTTL is how long an attached file waits for its brief to be sent, from
// when the brief was last opened.
const DraftFileTTL = 30 * 24 * time.Hour

// TakeDraftFile copies a draft's file into a session's canonical store under
// the same name. A name that is not a waiting draft file is left alone.
func (s *Store) TakeDraftFile(ctx context.Context, id domain.SessionID, name string) (bool, error) {
	if err := validateSessionID(id); err != nil {
		return false, err
	}
	file, _, err := s.Open(ctx, DraftFilesID, name)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("open draft file: %w", err)
	}
	defer func() { _ = file.Close() }()
	if err := s.writeCanonicalReader(ctx, id, name, file, noLimit); err != nil && !errors.Is(err, ErrExists) {
		return false, err
	}
	return true, nil
}

// RenewDraftFile restarts a draft file's wait and reports whether it is still there.
func (s *Store) RenewDraftFile(ctx context.Context, name string, now time.Time) (bool, error) {
	if err := validateName(name); err != nil {
		return false, err
	}
	root, err := s.openCanonicalSession(ctx, DraftFilesID, false)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer func() { _ = root.Close() }()
	lock := s.projectionLock(DraftFilesID)
	lock.Lock()
	defer lock.Unlock()
	if err := root.Chtimes(name, now, now); errors.Is(err, fs.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return true, nil
}

// SweepDraftFiles removes draft files whose brief nobody opened for DraftFileTTL. Best
// effort: a failure leaves the file for the next sweep.
func (s *Store) SweepDraftFiles(ctx context.Context, now time.Time) {
	root, err := s.openCanonicalSession(ctx, DraftFilesID, false)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	// A renewal must not land between reading a file's age and removing it.
	lock := s.projectionLock(DraftFilesID)
	lock.Lock()
	defer lock.Unlock()
	sweepOlderThan(ctx, root, now.Add(-DraftFileTTL))
}

func sweepOlderThan(ctx context.Context, root *os.Root, cutoff time.Time) {
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return
	}
	for _, entry := range entries {
		if ctx.Err() != nil {
			return
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || info.ModTime().After(cutoff) {
			continue
		}
		_ = root.Remove(entry.Name())
	}
}
