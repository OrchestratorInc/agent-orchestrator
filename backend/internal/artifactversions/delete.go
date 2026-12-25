package artifactversions

import (
	"cmp"
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// trashDir holds artifact directories moved aside by DeleteSession, relative
// to the data directory. It sits outside "artifacts" so nothing reads an entry
// there as a session.
const trashDir = "artifacts-trash"

// pendingSuffix marks a trash entry whose delete has not finished. emptyTrash
// leaves it, so the files of a delete that failed and could not be put back
// are never removed by a later delete.
const pendingSuffix = ".pending"

// DeleteSession deletes a session's artifact files, version history included,
// and its artifact rows, and leaves an empty artifact directory behind so a
// restored session starts with one.
//
// It holds the capture lock, so a capture in flight finishes before the delete
// and a later one finds no files: neither can write a snapshot or a version row
// for files that are gone.
//
// The directory is first renamed into the trash, which either moves all of it
// or none of it. A file held open (on Windows, open handles block the rename)
// fails the delete with every file still in place, rather than partway
// through. Removing the trash afterwards is best effort; whatever stays is
// retried on the next delete.
func (c *Capturer) DeleteSession(ctx context.Context, id domain.SessionID) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir := sessionartifacts.Dir(c.dataDir, id)
	if dir == "" {
		return errors.New("delete artifacts: no data directory")
	}
	trash := filepath.Join(c.dataDir, trashDir)
	c.emptyTrash(trash)
	if err := os.MkdirAll(trash, 0o700); err != nil {
		return errors.Errorf("delete artifacts %s: %w", id, err)
	}
	moved := filepath.Join(trash, fmt.Sprintf("%s-%d", id, c.now().UnixNano()))
	if err := os.Rename(dir, moved); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return errors.Errorf("delete artifacts %s: %w", id, err)
		}
		moved = ""
	}
	delete(c.observed, id)
	delete(c.swept, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.Errorf("delete artifacts %s: recreate dir: %w", id, err)
	}
	if err := c.store.ClearSessionArtifacts(ctx, id); err != nil {
		return err
	}
	if moved != "" {
		if err := os.RemoveAll(moved); err != nil {
			c.logger.Warn("delete artifacts: trash cleanup failed; retried on the next delete", "session", id, "path", moved, "err", err)
		}
	}
	return nil
}

// DeleteEntries deletes the artifact entries at paths, the files and bundle
// directories the archive dialog counted, with their version history, and keeps
// every other file. A path the lists do not show as an entry is skipped, so a
// file already gone or a repeated request never widens the delete. It holds the
// capture and track locks, so no capture or read sees a folder half deleted,
// and a failed move or database write puts the files back: it deletes all or
// none.
func (c *Capturer) DeleteEntries(ctx context.Context, sess domain.SessionRecord, paths []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sessionartifacts.Dir(c.dataDir, sess.ID) == "" {
		return errors.New("delete artifacts: no data directory")
	}
	files, err := c.scan(ctx, sess)
	if err != nil {
		return err
	}
	listed := make(map[string]bool, len(files))
	for _, file := range files {
		listed[cmp.Or(sessionartifacts.BundleOf(file.Path), file.Path)] = true
	}
	var entries []string
	for _, entry := range paths {
		if listed[entry] {
			delete(listed, entry)
			entries = append(entries, entry)
		}
	}
	if len(entries) == 0 {
		return nil
	}
	c.trackMu.Lock()
	defer c.trackMu.Unlock()
	dir := cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID))
	trash := filepath.Join(c.dataDir, trashDir)
	c.emptyTrash(trash)
	moved := filepath.Join(trash, fmt.Sprintf("%s-%d", sess.ID, c.now().UnixNano()))
	staged := moved + pendingSuffix
	movedEntries, err := moveEntries(dir, staged, entries)
	if err != nil {
		return errors.Errorf("delete artifacts %s: %w", sess.ID, err)
	}
	sums, err := c.forgetEntries(ctx, sess.ID, entries)
	if err != nil {
		return errors.Join(err, putBack(dir, staged, movedEntries))
	}
	if err := c.removeBlobs(ctx, sess.ID, dir, sums); err != nil {
		c.logger.Warn("delete artifacts: unused versions not removed", "session", sess.ID, "err", err)
	}
	if err := os.RemoveAll(staged); err != nil {
		_ = os.Rename(staged, moved)
		c.logger.Warn("delete artifacts: trash cleanup failed; retried on the next delete", "session", sess.ID, "path", moved, "err", err)
	}
	return nil
}

// moveEntries moves each entry, a path inside dir, to the same path inside
// trash, and returns those it moved. An entry already gone is skipped; after a
// failed move the moved ones go back.
func moveEntries(dir, trash string, entries []string) ([]string, error) {
	var moved []string
	for _, entry := range entries {
		to := filepath.Join(trash, filepath.FromSlash(entry))
		err := os.MkdirAll(filepath.Dir(to), 0o700)
		if err == nil {
			err = os.Rename(filepath.Join(dir, filepath.FromSlash(entry)), to)
		}
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, errors.Join(err, putBack(dir, trash, moved))
		}
		moved = append(moved, entry)
	}
	return moved, nil
}

// putBack moves the moved entries from trash back into dir, and removes trash
// once all of them are back.
func putBack(dir, trash string, moved []string) error {
	var errs []error
	for _, entry := range moved {
		if err := os.Rename(filepath.Join(trash, filepath.FromSlash(entry)), filepath.Join(dir, filepath.FromSlash(entry))); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) == 0 {
		_ = os.RemoveAll(trash)
	}
	return errors.Join(errs...)
}

// forgetEntries deletes the rows and versions at the entries and inside them,
// in one transaction, and returns the hashes of the deleted versions.
func (c *Capturer) forgetEntries(ctx context.Context, id domain.SessionID, entries []string) ([]string, error) {
	inEntries := func(path string) bool {
		return slices.ContainsFunc(entries, func(entry string) bool { return path == entry || strings.HasPrefix(path, entry+"/") })
	}
	rows, err := c.store.ListSessionArtifacts(ctx, id)
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, row := range rows {
		if inEntries(row.Path) {
			paths = append(paths, row.Path)
		}
	}
	sums, err := c.store.DeleteSessionArtifactsWithVersions(ctx, id, paths)
	if err != nil {
		return nil, err
	}
	for path := range c.observed[id] {
		if inEntries(path) {
			delete(c.observed[id], path)
		}
	}
	return sums, nil
}

// removeBlobs removes each blob in sums that no version of the session still
// refers to, from the version store in dir.
func (c *Capturer) removeBlobs(ctx context.Context, id domain.SessionID, dir string, sums []string) error {
	if len(sums) == 0 {
		return nil
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	blobs := blobStore{root: root}
	slices.Sort(sums)
	for _, sum := range slices.Compact(sums) {
		c.removeUnreferenced(ctx, id, blobs, sum)
	}
	return nil
}

// DeleteArtifact deletes the artifact at one path and its version rows, and
// each of their blobs that no other version of the session still refers to,
// after the user deleted that file. Deleting the row alone would drop its
// versions and leave their blobs, so the two go together, under the lock.
//
// It holds the capture lock, so a capture that read the file before it was
// removed records its version first and that version is deleted here; a later
// capture finds no file.
func (c *Capturer) DeleteArtifact(ctx context.Context, sess domain.SessionRecord, relPath string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.observed[sess.ID], relPath)
	sums, err := c.store.DeleteSessionArtifactWithVersions(ctx, sess.ID, relPath)
	if err != nil || len(sums) == 0 {
		return err
	}
	if err := c.removeBlobs(ctx, sess.ID, cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID)), sums); err != nil {
		return errors.Errorf("delete artifact versions %s %q: %w", sess.ID, relPath, err)
	}
	return nil
}

// emptyTrash removes what earlier deletes could not.
func (c *Capturer) emptyTrash(trash string) {
	entries, err := os.ReadDir(trash)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), pendingSuffix) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(trash, entry.Name())); err != nil {
			c.logger.Debug("delete artifacts: trash entry still locked", "path", entry.Name(), "err", err)
		}
	}
}
