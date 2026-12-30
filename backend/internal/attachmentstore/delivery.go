package attachmentstore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"path/filepath"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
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

// FileReceipt binds a handle to one session, payload and interface. A
// pending Chat send may retry through Chat's own transactional deduplication.
// A pending terminal write must never paste again without proof of refusal.
type FileReceipt struct {
	Digest            string
	DeliveryID        string
	Chat              bool
	InteractionAt     time.Time
	LaunchID          string
	Written           bool
	NeedsConfirmation bool
	Done              bool

	store *Store
	id    domain.SessionID
	name  string
}

// FileReceipt loads a matching delivery or prepares a new, unsaved reservation.
func (s *Store) FileReceipt(ctx context.Context, id domain.SessionID, handle, identity string) (*FileReceipt, error) {
	if err := validateSessionID(id); err != nil {
		return nil, err
	}
	root, err := s.openCanonicalSession(ctx, id, true)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(identity)))
	rec := &FileReceipt{store: s, id: id, name: fmt.Sprintf(".delivery-%x", sha256.Sum256([]byte(handle))), Digest: digest}
	file, _, err := openRegularFile(ctx, root, rec.name, 4096)
	if errors.Is(err, fs.ErrNotExist) {
		return rec, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	if err := json.NewDecoder(file).Decode(rec); err != nil || rec.InteractionAt.IsZero() || rec.DeliveryID == "" {
		return nil, errors.New("invalid file delivery receipt")
	}
	if rec.Digest != digest {
		return nil, domain.ErrClientMessageConflict
	}
	return rec, nil
}

// Save writes the initial reservation exclusively. Later transitions replace
// it atomically, retaining the previous phase if a write fails.
func (rec *FileReceipt) Save(ctx context.Context, initial bool) error {
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	root, err := rec.store.openCanonicalSession(ctx, rec.id, false)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	return writeReaderAtomicRoot(ctx, root, ".", rec.name, bytes.NewReader(data), !initial, 4096)
}

// Cancel releases a reservation only when the guard refused the paste.
func (rec *FileReceipt) Cancel(ctx context.Context) error {
	root, err := rec.store.openCanonicalSession(ctx, rec.id, false)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	return root.Remove(rec.name)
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
	sweepUploads(ctx, root, time.Now())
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

// LockDelivery serializes staging through lease settlement for retries of the
// same request. The separate projection lock is held only during a file write.
func (s *Store) LockDelivery(ctx context.Context, id domain.SessionID, handle string) (func(), error) {
	key := [2]string{string(id), handle}
	done := make(chan struct{})
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		active, busy := s.deliveryLocks.LoadOrStore(key, done)
		if !busy {
			return func() {
				s.deliveryLocks.Delete(key)
				close(done)
			}, nil
		}
		wait, ok := active.(chan struct{})
		if !ok {
			return nil, errors.New("invalid attachment delivery lock")
		}
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}
