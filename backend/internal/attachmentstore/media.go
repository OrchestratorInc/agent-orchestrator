package attachmentstore

import (
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
)

// Media files are agent-posted inline photos and videos shown in a chat thread.
// They live in the session's canonical directory so RemoveSession deletes them
// with the session, while validateName rejects their "media-" prefix: they are
// never projected into a worktree, never imported from one, and never served by
// the workspace preview origin. Only the sandboxed media route serves them,
// through OpenMedia.
func mediaName(mediaID string) string { return "media-" + mediaID }

// ValidateMediaID checks that mediaID is "<id><ext>" where <id> is a safe
// identifier and <ext> is a canonical photo or video extension.
func ValidateMediaID(mediaID string) error {
	if mediaID == "" || len(mediaID) > 200 {
		return errors.Errorf("invalid media id %q", mediaID)
	}
	dot := strings.IndexByte(mediaID, '.')
	if dot <= 0 || dot == len(mediaID)-1 {
		return errors.Errorf("invalid media id %q", mediaID)
	}
	stem, ext := mediaID[:dot], mediaID[dot:]
	if !validNamePart(stem, false) {
		return errors.Errorf("invalid media id %q", mediaID)
	}
	if _, ok := mediadetect.FormatForExt(ext); !ok || ext != strings.ToLower(ext) {
		return errors.Errorf("invalid media id %q", mediaID)
	}
	return nil
}

// OpenUpload opens a pending upload for read-only inspection (for example, to
// verify magic bytes and size before linking it into a session's media store).
func (s *Store) OpenUpload(ctx context.Context, uploadID string) (*os.File, fs.FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if ValidateUploadID(uploadID) != nil || s.dataDir == "" {
		return nil, nil, ErrUploadNotFound
	}
	dataRoot, err := os.OpenRoot(s.dataDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil, ErrUploadNotFound
		}
		return nil, nil, err
	}
	defer func() { _ = dataRoot.Close() }()
	file, info, err := openRegularFile(ctx, dataRoot, filepath.Join(uploadsDir, uploadID), noLimit)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, ErrUploadNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	return file, info, nil
}

// PutMedia streams an agent media file into canonical storage, capped at
// maxBytes (0 means no cap). Unlike Put, it touches no worktree.
func (s *Store) PutMedia(ctx context.Context, id domain.SessionID, mediaID string, source io.Reader, maxBytes int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateSessionID(id); err != nil {
		return err
	}
	if err := ValidateMediaID(mediaID); err != nil {
		return err
	}
	return s.writeCanonicalReader(ctx, id, mediaName(mediaID), source, maxBytes)
}

// LinkMediaUpload hard-links a pending upload into the session's canonical
// media storage without copying bytes through memory (falling back to a
// streamed copy across filesystems).
func (s *Store) LinkMediaUpload(ctx context.Context, id domain.SessionID, mediaID, uploadID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateSessionID(id); err != nil {
		return err
	}
	if err := ValidateMediaID(mediaID); err != nil {
		return err
	}
	return s.linkUpload(ctx, id, mediaName(mediaID), uploadID)
}

// OpenMedia opens a stored agent media file for streaming (supporting Range
// requests via http.ServeContent).
func (s *Store) OpenMedia(ctx context.Context, id domain.SessionID, mediaID string) (*os.File, fs.FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if s.dataDir == "" || validateSessionID(id) != nil || ValidateMediaID(mediaID) != nil {
		return nil, nil, fs.ErrNotExist
	}
	sessionRoot, err := s.openCanonicalSession(ctx, id, false)
	if err != nil {
		return nil, nil, fs.ErrNotExist
	}
	defer func() { _ = sessionRoot.Close() }()
	return openRegularFile(ctx, sessionRoot, mediaName(mediaID), noLimit)
}

// RemoveMedia deletes a stored media file whose timeline row was never recorded.
func (s *Store) RemoveMedia(ctx context.Context, id domain.SessionID, mediaID string) error {
	if s.dataDir == "" || validateSessionID(id) != nil || ValidateMediaID(mediaID) != nil {
		return nil
	}
	sessionRoot, err := s.openCanonicalSession(ctx, id, false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = sessionRoot.Close() }()
	if err := sessionRoot.Remove(mediaName(mediaID)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
