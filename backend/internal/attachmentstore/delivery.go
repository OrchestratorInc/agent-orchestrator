package attachmentstore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// RestoreFile projects a previously staged file again on an idempotent retry.
func (s *Store) RestoreFile(ctx context.Context, id domain.SessionID, workspace, name string) error {
	lock := s.projectionLock(id)
	lock.Lock()
	defer lock.Unlock()
	if err := validateSessionID(id); err != nil {
		return err
	}
	if err := validateName(name); err != nil {
		return err
	}
	root, err := s.openCanonicalSession(ctx, id, false)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	file, _, err := openRegularFile(ctx, root, name, noLimit)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	if workspace == "" {
		return nil
	}
	return writeReaderAtomicUnder(ctx, workspace, filepath.FromSlash(WorkspaceDir), name, file, true)
}

// TerminalReceipt keeps a delivery handle across runtime launches without
// changing the prompt or attributing a person's send to a coordination hook.
// Receipt names are outside validateName, so they never enter the workspace.
func (s *Store) TerminalReceipt(ctx context.Context, id domain.SessionID, handle, message string) (bool, func(context.Context) error, error) {
	if err := validateSessionID(id); err != nil {
		return false, nil, err
	}
	root, err := s.openCanonicalSession(ctx, id, true)
	if err != nil {
		return false, nil, err
	}
	defer func() { _ = root.Close() }()
	name := fmt.Sprintf(".delivery-%x", sha256.Sum256([]byte(handle)))
	digest := sha256.Sum256([]byte(message))
	file, _, err := openRegularFile(ctx, root, name, sha256.Size)
	if errors.Is(err, fs.ErrNotExist) {
		return false, func(writeCtx context.Context) error {
			return s.writeCanonicalReader(writeCtx, id, name, bytes.NewReader(digest[:]), sha256.Size)
		}, nil
	}
	if err != nil {
		return false, nil, err
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(file)
	if err != nil {
		return false, nil, err
	}
	if !bytes.Equal(data, digest[:]) {
		return false, nil, errors.New("delivery handle already used for a different file message")
	}
	return true, nil, nil
}

// ReserveUpload checks available storage before reading a multipart command.
// Leave space for both the durable file and its workspace projection, as well
// as one maximum-size in-memory file for other daemon operations.
func (s *Store) ReserveUpload(ctx context.Context, sizes []int64) (func(), error) {
	root, err := s.openUploadsRoot(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	s.spaceMu.Lock()
	defer s.spaceMu.Unlock()
	free, err := freeSpace(root.Name())
	if err != nil {
		return nil, err
	}
	budget := (free - MaxFileBytes - s.reserved) / 2
	var total int64
	for i, size := range sizes {
		if size <= 0 || size > budget-total {
			return nil, errors.Errorf("attachment %d: insufficient disk space for the file and its workspace copy", i+1)
		}
		total += size
	}
	s.reserved += total * 2
	return func() {
		s.spaceMu.Lock()
		s.reserved -= total * 2
		s.spaceMu.Unlock()
	}, nil
}

// DiscardUpload removes the pending link once staging owns the file or a
// multipart command has failed. The regular upload sweep covers interruptions.
func (s *Store) DiscardUpload(ctx context.Context, upload string) {
	if ValidateUploadID(upload) != nil {
		return
	}
	root, err := s.openUploadsRoot(ctx)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	_ = root.Remove(upload)
}
