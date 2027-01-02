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
	"syscall"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/fspath"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

// trashDir holds artifact directories moved aside by DeleteSession, relative
// to the data directory. It sits outside "artifacts" so nothing reads an entry
// there as a session.
const trashDir = "artifacts-trash"

// pendingDir holds the entries DeleteFiles moved aside, relative to the data
// directory, until it deletes them or puts them back. No daemon version
// empties it, so a file it could not put back is never removed by a later
// delete.
const pendingDir = sessionartifacts.PendingDir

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
// Another writer can still change the folder after that check, even inside a
// moved directory it holds open. So the counted entries are moved aside, into
// pendingDir, and before any row is deleted every file in them is moved again,
// to a directory there that nothing else writes, and checked there: each counted
// file must be the one its artifact row saw, by file identity, and a bundle
// must hold no other file List would show, however many it holds. When a file
// cannot be moved or fails the check, or the file system reports no file
// identity, nothing is deleted. Once the rows are deleted, the files moved
// aside are deleted, then each directory left empty, and whatever a writer
// added since goes back where it was, as does a bundle's tool directory, such
// as .git, which the dialog does not count.
//
// It holds the capture and track locks, so no capture or read sees a folder
// half deleted. Whenever it puts files back, after a failed check, move or
// database write or after the delete, it never puts one over a file written at
// its path since; a file it cannot put back stays in pendingDir.
//
// It returns the IDs of counted artifacts it kept, with their history, because
// another file was registered at their path during the delete.
func (c *Capturer) DeleteFiles(ctx context.Context, sess domain.SessionRecord, ids map[string]domain.CountedArtifact) ([]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sessionartifacts.Dir(c.dataDir, sess.ID) == "" {
		return nil, errors.New("delete artifacts: no data directory")
	}
	files, err := c.scan(ctx, sess)
	if err != nil {
		return nil, err
	}
	c.trackMu.Lock()
	defer c.trackMu.Unlock()
	rows, err := c.store.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		return nil, err
	}
	entries, identities, err := countedEntries(files, rows, ids)
	if err != nil {
		return nil, errors.Errorf("delete artifacts %s: %w", sess.ID, err)
	}
	dir := cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID))
	staged := filepath.Join(c.dataDir, pendingDir, fmt.Sprintf("%s-%d", sess.ID, c.now().UnixNano()))
	movedEntries, err := moveEntries(dir, staged, entries)
	if err != nil {
		return nil, errors.Errorf("delete artifacts %s: %w", sess.ID, err)
	}
	held, claimed, err := claimMoved(ctx, staged, identities)
	if err != nil {
		return nil, errors.Join(errors.Errorf("delete artifacts %s: %w", sess.ID, err), putBack(dir, staged, movedEntries))
	}
	sums, kept, err := c.forgetFiles(ctx, sess.ID, dir, rows, identities)
	if err != nil {
		return nil, errors.Join(err, unclaim(staged, held, claimed), putBack(dir, staged, movedEntries))
	}
	if err := c.removeBlobs(ctx, sess.ID, dir, sums); err != nil {
		c.logger.Warn("delete artifacts: unused versions not removed", "session", sess.ID, "err", err)
	}
	if err := removeClaimed(dir, staged, held, movedEntries, claimed); err != nil {
		c.logger.Warn("delete artifacts: files the delete could not remove or put back stay set aside", "session", sess.ID, "path", staged, "err", err)
	}
	return kept, nil
}

// countedEntries returns the entries, files and bundle directories, that hold
// the counted files ids names and no other of the listed files, with the
// identity each counted file's artifact row saw, or why it cannot.
func countedEntries(files []domain.SessionArtifactFile, rows []domain.SessionArtifactRecord, ids map[string]domain.CountedArtifact) ([]string, map[string]domain.FileIdentity, error) {
	entryOf := func(path string) string { return cmp.Or(sessionartifacts.BundleOf(path), path) }
	entries := make(map[string]bool, len(ids))
	for path := range ids {
		entries[entryOf(path)] = true
	}
	listed := make(map[string]bool, len(files))
	for _, file := range files {
		listed[file.Path] = true
		if _, counted := ids[file.Path]; !counted && entries[entryOf(file.Path)] {
			return nil, nil, errors.Errorf("%q was not counted", file.Path)
		}
	}
	identities := make(map[string]domain.FileIdentity, len(ids))
	for _, row := range rows {
		if ref, counted := ids[row.Path]; counted && listed[row.Path] && ref.DeleteToken != "" && ref == sessionartifacts.Counted(row) {
			identities[row.Path] = row.File
		}
	}
	if len(identities) < len(ids) {
		return nil, nil, errors.New("a counted file is gone, or not the file that was counted")
	}
	return slices.Sorted(maps.Keys(entries)), identities, nil
}

// claimMoved moves every file in trash, past List's limits, to the same path
// in a new directory there that nothing else writes, so a writer holding a
// moved directory open cannot change what the delete removes, and checks each
// one there. It leaves tool files and directories, such as .git, in trash. It
// returns that directory and the files it moved. When a file cannot be moved, a
// counted file is not the one its artifact row saw, or another file List would
// show is there, it moves them back and returns why.
func claimMoved(ctx context.Context, trash string, identities map[string]domain.FileIdentity) (string, []string, error) {
	held, err := os.MkdirTemp(trash, ".delete-")
	if err != nil {
		return "", nil, err
	}
	var claimed []string
	refuse := func(err error) (string, []string, error) {
		return "", nil, errors.Join(err, unclaim(trash, held, claimed))
	}
	err = filepath.WalkDir(trash, func(path string, entry fs.DirEntry, err error) error {
		switch {
		case err != nil:
			return err
		case path == held:
			return fs.SkipDir
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(trash, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		metadata := sessionartifacts.IsOSMetadata(rel)
		switch skips := sessionartifacts.Skips(rel); {
		case entry.IsDir() && skips:
			return fs.SkipDir
		case entry.IsDir(), skips && !metadata:
			return nil
		}
		if _, counted := identities[rel]; counted {
			return nil
		}
		if entry.Type().IsRegular() && !metadata {
			return errors.Errorf("%q was not counted", rel)
		}
		if err := moveTo(trash, held, rel); err != nil {
			return errors.Errorf("%q cannot be deleted: %w", rel, err)
		}
		claimed = append(claimed, rel)
		info, err := os.Lstat(filepath.Join(held, filepath.FromSlash(rel)))
		if err != nil {
			return errors.Errorf("%q cannot be checked: %w", rel, err)
		}
		if info.IsDir() || info.Mode().IsRegular() && !metadata {
			return errors.Errorf("%q changed during the delete", rel)
		}
		return nil
	})
	if err != nil {
		return refuse(err)
	}
	for _, rel := range slices.Sorted(maps.Keys(identities)) {
		if err := moveTo(trash, held, rel); err != nil {
			return refuse(errors.Errorf("%q cannot be deleted: %w", rel, err))
		}
		claimed = append(claimed, rel)
		if !sessionartifacts.Identity(filepath.Join(held, filepath.FromSlash(rel))).SameFile(identities[rel]) {
			return refuse(errors.Errorf("%q is not the file that was counted", rel))
		}
	}
	return held, claimed, nil
}

// unclaim moves each claimed file back from held to its path in trash, never
// over a file written there since.
func unclaim(trash, held string, claimed []string) error {
	errs := make([]error, 0, len(claimed))
	for _, rel := range claimed {
		errs = append(errs, moveTo(held, trash, rel))
	}
	return errors.Join(errs...)
}

// removeClaimed deletes the claimed files in held, then each directory left
// empty in trash, and puts back whatever else is left there.
func removeClaimed(dir, trash, held string, moved, claimed []string) error {
	var errs []error
	for _, rel := range claimed {
		errs = append(errs, os.Remove(filepath.Join(held, filepath.FromSlash(rel))))
	}
	removeEmptyDirs(trash)
	return errors.Join(append(errs, putBack(dir, trash, moved))...)
}

// moveTo moves the entry at rel inside from to the same path inside to, never
// over an entry there.
func moveTo(from, to, rel string) error {
	path := filepath.FromSlash(rel)
	parent, name := filepath.Dir(path), filepath.Base(path)
	source, err := moveParent(from, parent, false)
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	target, err := moveParent(to, parent, true)
	if err != nil {
		return err
	}
	defer func() { _ = target.Close() }()
	return fspath.RenameNoReplaceAt(source, target, name)
}

func moveParent(dir, parent string, create bool) (*os.File, error) {
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return nil, errors.Errorf("artifact directory %q changed", dir)
	}
	if create {
		if err := root.MkdirAll(parent, 0o700); err != nil {
			return nil, err
		}
	}
	folder, err := root.OpenRoot(parent)
	if err != nil {
		return nil, err
	}
	defer func() { _ = folder.Close() }()
	return folder.Open(".")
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
	if err := os.MkdirAll(filepath.Dir(trash), 0o700); err != nil {
		return nil, err
	}
	if err := os.Mkdir(trash, 0o700); err != nil {
		return nil, err
	}
	var moved []string
	for _, entry := range entries {
		if err := moveTo(dir, trash, entry); err != nil {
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
		if err := moveTo(trash, dir, entry); err != nil {
			errs = append(errs, err)
		}
	}
	removeEmptyDirs(trash)
	if _, err := os.Lstat(trash); err == nil {
		errs = append(errs, errors.Errorf("files are left in %s", trash))
	}
	return errors.Join(errs...)
}

// forgetFiles deletes the row in rows of each file in files, with its versions,
// in one transaction, and returns the hashes of the deleted versions and the
// IDs of the rows kept for a file registered since. A bundle's other rows, for
// files gone before the delete, stay with their versions: nobody counted them.
func (c *Capturer) forgetFiles(ctx context.Context, id domain.SessionID, dir string, rows []domain.SessionArtifactRecord, files map[string]domain.FileIdentity) (sums, kept []string, err error) {
	expected := make(map[string]domain.SessionArtifactRecord, len(files))
	for _, row := range rows {
		if _, counted := files[row.Path]; counted {
			expected[row.Path] = row
		}
	}
	replaced := func(row domain.SessionArtifactRecord) bool {
		registration, err := sessionartifacts.Registrable(dir, row.Path)
		if err != nil || !registration.File.SameFile(row.File) {
			return false
		}
		kept = append(kept, row.ID)
		return true
	}
	sums, err = c.store.DeleteSessionArtifactsWithVersions(ctx, id, expected, replaced)
	if err != nil {
		return nil, nil, err
	}
	for path := range files {
		delete(c.observed[id], path)
	}
	return sums, kept, nil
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
		if err := os.RemoveAll(filepath.Join(trash, entry.Name())); err != nil {
			c.logger.Debug("delete artifacts: trash entry still locked", "path", entry.Name(), "err", err)
		}
	}
}
