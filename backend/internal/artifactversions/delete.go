package artifactversions

import (
	"cmp"
	"context"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// trashDir holds artifact directories moved aside by DeleteSession, relative
// to the data directory. It sits outside "artifacts" so nothing reads an entry
// there as a session.
const trashDir = "artifacts-trash"

// pendingSuffix marks a trash entry whose delete has not finished. emptyTrash
// leaves it, so files a delete could not put back are never removed by a
// later delete.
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

// DeleteFiles deletes the artifact files the archive dialog counted, with their
// version history, and keeps every other file. ids maps each counted file's
// path to its artifact ID; a file inside a bundle goes with its bundle
// directory, so ids names every file of the bundle. It deletes nothing when a
// counted file is no longer at its path with that ID, because it was removed,
// renamed or replaced since, or when a counted bundle holds a file ids does not
// name: the person confirmed the files the dialog listed, not what the folder
// holds now.
//
// Another writer can still change the folder after that check, so the counted
// entries are moved into the trash and checked again there: each file must be
// the one its artifact row saw, by file identity, and a bundle must hold no
// other file List would show, however many it holds. Where the file system
// reports no file identity, nothing is deleted.
//
// A writer that holds a moved directory open can change it even there. So
// once the rows are deleted, each entry the check saw is deleted only after it
// is moved to a name of its own and found there to be that same entry, a
// directory only once it is empty, and whatever else is left goes back where
// it was.
//
// It holds the capture and track locks, so no capture or read sees a folder
// half deleted. Whenever it puts files back, after a failed check, move or
// database write or after the delete, it never puts one over a file written at
// its path since; a file it cannot put back stays in the trash under a
// .pending entry, which no later delete removes.
func (c *Capturer) DeleteFiles(ctx context.Context, sess domain.SessionRecord, ids map[string]string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sessionartifacts.Dir(c.dataDir, sess.ID) == "" {
		return errors.New("delete artifacts: no data directory")
	}
	files, err := c.scan(ctx, sess)
	if err != nil {
		return err
	}
	c.trackMu.Lock()
	defer c.trackMu.Unlock()
	rows, err := c.store.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		return err
	}
	entries, identities, err := countedEntries(files, rows, ids)
	if err != nil {
		return errors.Errorf("delete artifacts %s: %w", sess.ID, err)
	}
	dir := cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID))
	trash := filepath.Join(c.dataDir, trashDir)
	c.emptyTrash(trash)
	staged := filepath.Join(trash, fmt.Sprintf("%s-%d%s", sess.ID, c.now().UnixNano(), pendingSuffix))
	movedEntries, err := moveEntries(dir, staged, entries)
	if err != nil {
		return errors.Errorf("delete artifacts %s: %w", sess.ID, err)
	}
	checked, err := checkMoved(ctx, staged, identities)
	if err != nil {
		return errors.Join(errors.Errorf("delete artifacts %s: %w", sess.ID, err), putBack(dir, staged, movedEntries))
	}
	sums, err := c.forgetEntries(ctx, sess.ID, entries)
	if err != nil {
		return errors.Join(err, putBack(dir, staged, movedEntries))
	}
	if err := c.removeBlobs(ctx, sess.ID, dir, sums); err != nil {
		c.logger.Warn("delete artifacts: unused versions not removed", "session", sess.ID, "err", err)
	}
	if err := removeChecked(dir, staged, movedEntries, checked); err != nil {
		c.logger.Warn("delete artifacts: some moved files were not deleted; what could not go back stays in the trash", "session", sess.ID, "path", staged, "err", err)
	}
	return nil
}

// countedEntries returns the entries, files and bundle directories, that hold
// the counted files ids names and no other of the listed files, with the
// identity each counted file's artifact row saw, or why it cannot.
func countedEntries(files []domain.SessionArtifactFile, rows []domain.SessionArtifactRecord, ids map[string]string) ([]string, map[string]domain.FileIdentity, error) {
	entryOf := func(path string) string { return cmp.Or(sessionartifacts.BundleOf(path), path) }
	entries := make(map[string]bool, len(ids))
	for path := range ids {
		entries[entryOf(path)] = true
	}
	for _, file := range files {
		if _, counted := ids[file.Path]; !counted && entries[entryOf(file.Path)] {
			return nil, nil, errors.Errorf("%q was not counted", file.Path)
		}
	}
	identities := make(map[string]domain.FileIdentity, len(ids))
	for _, row := range rows {
		if id, counted := ids[row.Path]; counted && id == row.ID && row.File.SameFile(row.File) {
			identities[row.Path] = row.File
		}
	}
	if len(identities) < len(ids) {
		return nil, nil, errors.New("a counted file is gone, or not the file that was counted")
	}
	return slices.Sorted(maps.Keys(entries)), identities, nil
}

// checkMoved reads everything moved into trash, past List's limits, and
// returns the identity of each entry that is not a directory, or why the move
// must not be deleted: a counted file that is not the file its artifact row
// saw or is no longer there, or another file List would show.
func checkMoved(ctx context.Context, trash string, identities map[string]domain.FileIdentity) (map[string]domain.FileIdentity, error) {
	checked := make(map[string]domain.FileIdentity)
	err := filepath.WalkDir(trash, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(trash, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		identity, counted := identities[rel]
		found := sessionartifacts.Identity(path)
		if counted && !found.SameFile(identity) {
			return errors.Errorf("%q is not the file that was counted", rel)
		}
		if !counted && entry.Type().IsRegular() && !sessionartifacts.Skips(rel) {
			return errors.Errorf("%q was not counted", rel)
		}
		checked[rel] = found
		return nil
	})
	if err != nil {
		return nil, err
	}
	for rel := range identities {
		if _, there := checked[rel]; !there {
			return nil, errors.New("a counted file is no longer there")
		}
	}
	return checked, nil
}

// removeChecked deletes each entry checked names from trash, and then each
// directory left empty there, and puts back whatever else is left.
func removeChecked(dir, trash string, moved []string, checked map[string]domain.FileIdentity) error {
	held, err := os.MkdirTemp(trash, ".delete-")
	if err != nil {
		return errors.Join(err, putBack(dir, trash, moved))
	}
	for rel, identity := range checked {
		deleteIfSame(filepath.Join(trash, filepath.FromSlash(rel)), filepath.Join(held, filepath.FromSlash(rel)), identity)
	}
	removeEmptyDirs(trash)
	return putBack(dir, trash, moved)
}

// deleteIfSame moves the entry at path to held, a path nothing else writes,
// and deletes it there if it is the entry identity names, or else moves it
// back.
func deleteIfSame(path, held string, identity domain.FileIdentity) {
	if os.MkdirAll(filepath.Dir(held), 0o700) != nil || fspath.RenameNoReplace(path, held) != nil {
		return
	}
	if sessionartifacts.Identity(held).SameFile(identity) {
		_ = os.Remove(held)
		return
	}
	_ = fspath.RenameNoReplace(held, path)
}

// removeEmptyDirs removes each directory under root, root included, that is
// empty once the ones inside it are gone, and nothing else.
func removeEmptyDirs(root string) {
	var dirs []string
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() {
			dirs = append(dirs, path)
		}
		return nil
	})
	for _, dir := range slices.Backward(dirs) {
		_ = syscall.Rmdir(dir) // os.Remove would unlink a file put where the directory was.
	}
}

// moveEntries moves each entry, a path inside dir, to the same path inside
// trash, and returns those it moved. If a move fails, for an entry gone since
// it was listed too, the moved ones go back.
func moveEntries(dir, trash string, entries []string) ([]string, error) {
	var moved []string
	for _, entry := range entries {
		to := filepath.Join(trash, filepath.FromSlash(entry))
		err := os.MkdirAll(filepath.Dir(to), 0o700)
		if err == nil {
			err = os.Rename(filepath.Join(dir, filepath.FromSlash(entry)), to)
		}
		if err != nil {
			return nil, errors.Join(err, putBack(dir, trash, moved))
		}
		moved = append(moved, entry)
	}
	return moved, nil
}

// putBack moves the moved entries still in trash back into dir, never over a
// file written at their path since, and removes trash once it is empty. It
// reports what stays there.
func putBack(dir, trash string, moved []string) error {
	var errs []error
	for _, entry := range moved {
		from := filepath.Join(trash, filepath.FromSlash(entry))
		if _, err := os.Lstat(from); errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err := fspath.RenameNoReplace(from, filepath.Join(dir, filepath.FromSlash(entry))); err != nil {
			errs = append(errs, err)
		}
	}
	removeEmptyDirs(trash)
	if _, err := os.Lstat(trash); err == nil && len(errs) == 0 {
		errs = append(errs, errors.New("files are left in the trash"))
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
