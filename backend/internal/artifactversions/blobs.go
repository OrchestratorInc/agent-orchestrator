package artifactversions

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// incomingPrefix names a blob being written. A file with this prefix left in
// the blobs directory is the remainder of an interrupted write.
const incomingPrefix = "incoming-"

// ErrTooLarge reports a file over the version size limit.
var ErrTooLarge = errors.New("artifact file exceeds the version size limit")

// blobsDir is the blob store's directory, relative to the artifact directory.
var blobsDir = filepath.Join(sessionartifacts.VersionsDir, "blobs")

// blobStore holds a session's snapshots as immutable files named by the
// sha256 of their content, at .versions/blobs/<sha[0:2]>/<sha> inside the
// artifact directory. Every operation goes through an os.Root at the artifact
// directory, so ".." and symlinks cannot redirect it outside.
type blobStore struct {
	root *os.Root
}

// stagedBlob is content written to a temporary file and hashed, not yet
// placed in the store.
type stagedBlob struct {
	tmp  string
	sum  string
	size int64
}

func blobPath(sum string) string {
	return filepath.Join(blobsDir, sum[:2], sum)
}

// stage copies src into a temporary file in the store while hashing it, so
// the stored bytes are exactly the hashed ones. Content larger than limit is
// discarded and reported as ErrTooLarge.
func (b blobStore) stage(src io.Reader, limit int64) (stagedBlob, error) {
	if err := b.root.MkdirAll(blobsDir, 0o755); err != nil {
		return stagedBlob{}, err
	}
	tmp, f, err := b.createIncoming()
	if err != nil {
		return stagedBlob{}, err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(h, f), io.LimitReader(src, limit+1))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil && n > limit {
		err = ErrTooLarge
	}
	if err != nil {
		_ = b.root.Remove(tmp)
		return stagedBlob{}, err
	}
	return stagedBlob{tmp: tmp, sum: hex.EncodeToString(h.Sum(nil)), size: n}, nil
}

func (b blobStore) createIncoming() (string, *os.File, error) {
	for range 3 {
		var suffix [8]byte
		if _, err := rand.Read(suffix[:]); err != nil {
			return "", nil, err
		}
		name := filepath.Join(blobsDir, incomingPrefix+hex.EncodeToString(suffix[:]))
		f, err := b.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		return name, f, err
	}
	return "", nil, fs.ErrExist
}

// commit moves a staged blob into place. When the store already holds that
// content the staged copy is dropped instead.
func (b blobStore) commit(s stagedBlob) error {
	target := blobPath(s.sum)
	if info, err := b.root.Stat(target); err == nil && info.Size() == s.size {
		b.discard(s)
		return nil
	}
	if err := b.root.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		_ = b.root.Remove(s.tmp)
		return err
	}
	if err := b.root.Rename(s.tmp, target); err != nil {
		_ = b.root.Remove(s.tmp)
		return err
	}
	return nil
}

func (b blobStore) discard(s stagedBlob) {
	_ = b.root.Remove(s.tmp)
}

// stillHolds reports whether the blob named by sum is whole and the file at
// relPath, of the same size, has its content. It writes nothing. A file that
// cannot be read counts as ifUnreadable.
func (b blobStore) stillHolds(relPath, sum string, size int64, ifUnreadable bool) bool {
	// b.root would open the blob on Windows, which is slow the first time.
	if info, err := os.Lstat(filepath.Join(b.root.Name(), blobPath(sum))); errors.Is(err, fs.ErrNotExist) || err == nil && info.Size() != size {
		return false
	}
	f, _, _, err := previewutil.OpenWorkspaceFile(b.root.Name(), relPath)
	if err != nil {
		return ifUnreadable
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, size+1)); err != nil {
		return ifUnreadable
	}
	return hex.EncodeToString(h.Sum(nil)) == sum
}

// listed describes the file at relPath from its folder's listing, without
// opening the file.
func (b blobStore) listed(relPath string) (fs.FileInfo, error) {
	entries, err := fs.ReadDir(b.root.FS(), path.Dir(relPath))
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.Name() == path.Base(relPath) {
			return e.Info()
		}
	}
	return nil, fs.ErrNotExist
}

// remove deletes the blob named by sum. A blob that is already gone is not an
// error.
func (b blobStore) remove(sum string) error {
	if err := b.root.Remove(blobPath(sum)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// sweep removes temporary files left by interrupted writes.
func (b blobStore) sweep() error {
	dir, err := b.root.Open(blobsDir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	entries, err := dir.ReadDir(-1)
	_ = dir.Close()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasPrefix(entry.Name(), incomingPrefix) {
			if err := b.root.Remove(filepath.Join(blobsDir, entry.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
	}
	return nil
}

// read returns the blob named by sum, refusing one larger than limit.
func (b blobStore) read(sum string, limit int64) ([]byte, error) {
	if len(sum) != sha256.Size*2 {
		return nil, fs.ErrNotExist
	}
	f, err := b.root.Open(blobPath(sum))
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, ErrTooLarge
	}
	return data, nil
}
