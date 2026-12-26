package artifactversions

import (
	"cmp"
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// maxFinalSaves bounds how often saveFinal reads a file that keeps changing.
const maxFinalSaves = 3

// SaveForKeeping saves every artifact file of sess as it is now, just before
// the session is deleted with its artifacts kept.
func (c *Capturer) SaveForKeeping(ctx context.Context, sess domain.SessionRecord) (domain.KeptArtifactFiles, error) {
	saved := map[string]string{}
	// The second pass finds a file renamed before or while the first one saved it.
	for range 2 {
		files, err := c.scanAll(ctx, sess)
		if err != nil {
			return domain.KeptArtifactFiles{}, err
		}
		for _, f := range files {
			if saved[f.ID] == f.Path {
				continue
			}
			id, err := c.saveFinal(ctx, sess, f.Path)
			if err != nil {
				return domain.KeptArtifactFiles{}, errors.Errorf("save artifact %s of %s: %w", f.Path, sess.ID, err)
			}
			saved[id] = f.Path
		}
	}
	rows, err := c.store.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		return domain.KeptArtifactFiles{}, err
	}
	root, err := os.OpenRoot(cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID)))
	if err != nil {
		return domain.KeptArtifactFiles{}, errors.Errorf("%w for %s: %w", ErrScanFailed, sess.ID, err)
	}
	defer func() { _ = root.Close() }()
	var out domain.KeptArtifactFiles
	for _, row := range rows {
		if _, err := root.Lstat(filepath.FromSlash(row.Path)); errors.Is(err, fs.ErrNotExist) {
			out.Gone = append(out.Gone, row.ID)
		} else if saved[row.ID] != "" {
			out.Saved = append(out.Saved, row.ID)
		}
	}
	return out, nil
}

// saveFinal makes the content of the file at relPath the newest version of its
// artifact and returns the artifact's ID, or none when it could not. Only the
// database or the artifact folder can fail a save: a file that cannot be read,
// stored or caught between changes is kept without a version.
func (c *Capturer) saveFinal(ctx context.Context, sess domain.SessionRecord, relPath string) (string, error) {
	var (
		v   domain.SessionArtifactVersion
		err error
	)
	for range maxFinalSaves {
		if v, err = c.snapshotScanned(ctx, sess, relPath, true); !errors.Is(err, ErrUnsettled) {
			break
		}
	}
	if err == nil || errors.Is(err, errNotRecorded) || errors.Is(err, ErrScanFailed) || ctx.Err() != nil {
		return v.ArtifactID, err
	}
	c.logger.Warn("artifact versions: kept a file without its final version", "session", sess.ID, "path", relPath, "err", err)
	return "", nil
}

// FinishKeeping cleans up after a session was deleted with its artifacts kept.
// It drops the artifacts in gone whose file is still missing (one being written
// again was only missing for a moment), and the stored content that no version
// of the others refers to.
func (c *Capturer) FinishKeeping(ctx context.Context, id domain.SessionID, gone []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.observed, id)
	delete(c.swept, id)
	root, err := os.OpenRoot(sessionartifacts.Dir(c.dataDir, id))
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	rows, err := c.store.ListSessionArtifacts(ctx, id)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if !slices.Contains(gone, row.ID) {
			continue
		}
		if _, err := root.Lstat(filepath.FromSlash(row.Path)); errors.Is(err, fs.ErrNotExist) {
			if _, err := c.store.DeleteSessionArtifactWithVersions(ctx, id, row.Path); err != nil {
				return err
			}
		}
	}
	versions, err := c.store.ListLatestSessionArtifactVersions(ctx, id)
	if err != nil {
		return err
	}
	used := make(map[string]bool, len(versions))
	for _, v := range versions {
		used[blobPath(v.SHA256)] = true
	}
	if len(used) == 0 {
		return root.RemoveAll(sessionartifacts.VersionsDir)
	}
	var failed []error
	err = fs.WalkDir(root.FS(), sessionartifacts.VersionsDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if name := filepath.FromSlash(path); !d.IsDir() && !used[name] {
			failed = append(failed, root.Remove(name))
		}
		return nil
	})
	return errors.Join(append(failed, err)...)
}
