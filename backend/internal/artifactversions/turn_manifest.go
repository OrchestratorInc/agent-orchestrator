package artifactversions

import (
	"cmp"
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// MaxKeptTurns is how many of a session's latest turns keep their artifact
// list and its content. A fork of an older turn falls back to the version
// store.
const MaxKeptTurns = 50

// SnapshotTurn keeps every artifact file of sess as it is now, like
// SnapshotSession, and records the list under each of turnIDs: the turns
// about to start, whose artifacts these are before they run. Registered
// deliverables are kept first, including those past the listing cap. Another
// file too large to version, or not reached in time, is left out of the list;
// a registered file, or a registered bundle with more files than List
// reaches, that can't be kept leaves no list at all, so a fork goes by the
// version store rather than silently dropping it.
func (c *Capturer) SnapshotTurn(ctx context.Context, sess domain.SessionRecord, turnIDs []string) error {
	dir := cmp.Or(sess.Metadata.ArtifactDir, sessionartifacts.Dir(c.dataDir, sess.ID))
	rows, err := c.store.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		return err
	}
	registered := sessionartifacts.RegisteredPaths(rows)
	for _, rel := range registered {
		if !sessionartifacts.IsBundleDir(filepath.Base(rel)) {
			continue
		}
		complete, err := sessionartifacts.BundleComplete(ctx, dir, rel)
		if err != nil {
			return errors.Errorf("list registered %s: %w", rel, err)
		}
		if !complete {
			return errors.Errorf("registered bundle %s has more files than can be kept", rel)
		}
	}
	files, err := sessionartifacts.ListRegistered(ctx, dir, registered)
	if err != nil {
		return err
	}
	slices.SortStableFunc(files, func(a, b domain.SessionArtifactFile) int {
		switch {
		case a.Registered == b.Registered:
			return 0
		case a.Registered:
			return -1
		}
		return 1
	})
	latest := map[string]string{}
	if versions, err := c.store.ListLatestSessionArtifactVersions(ctx, sess.ID); err == nil {
		for _, v := range versions {
			latest[v.Path] = v.SHA256
		}
	}
	manifest := map[string]string{}
	var errs []error
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			if f.Registered {
				return errors.Errorf("%s: %w", f.Path, err)
			}
			errs = append(errs, err)
			break
		}
		sum, err := c.Snapshot(ctx, sess, f.Path)
		switch {
		case err == nil && sum != "":
			manifest[f.Path] = sum
		case errors.Is(err, ErrUnsettled) && latest[f.Path] != "":
			// Being written right now: the turn starts with its last version.
			manifest[f.Path] = latest[f.Path]
		case f.Registered:
			return errors.Errorf("keep registered %s: %w", f.Path, cmp.Or(err, ErrUnsettled))
		case err != nil && !errors.Is(err, ErrTooLarge) && !errors.Is(err, ErrUnsettled):
			errs = append(errs, errors.Errorf("%s: %w", f.Path, err))
		}
	}
	// Under mu, so no blob is freed while its kept copy is made, and no kept
	// copy is pruned while another turn's list is being written to name it.
	c.mu.Lock()
	defer c.mu.Unlock()
	for path, sum := range manifest {
		if err := keepBlob(dir, sum); err != nil {
			delete(manifest, path)
			if !errors.Is(err, fs.ErrNotExist) {
				errs = append(errs, errors.Errorf("keep %s: %w", path, err))
			}
		}
	}
	keptAt := c.now()
	for _, turnID := range turnIDs {
		if err := sessionartifacts.WriteTurnArtifacts(dir, turnID, manifest, keptAt); err != nil {
			errs = append(errs, err)
		}
	}
	if err := sessionartifacts.PruneTurnArtifacts(dir, MaxKeptTurns); err != nil {
		errs = append(errs, errors.Errorf("prune kept turns: %w", err))
	}
	return errors.Join(errs...)
}

// keepBlob links the blob with sum into keptDir, copying it where links
// aren't supported. Blobs are never changed once written, so sharing one is
// safe.
func keepBlob(dir, sum string) error {
	if len(sum) < 2 {
		return errors.Errorf("bad content hash %q", sum)
	}
	target := sessionartifacts.KeptBlobPath(dir, sum)
	if _, err := os.Lstat(target); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	source := filepath.Join(dir, blobPath(sum))
	if err := os.Link(source, target); err == nil || errors.Is(err, fs.ErrExist) {
		return nil
	} else if errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return copyKept(source, target)
}

func copyKept(source, target string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	tmp, err := os.CreateTemp(filepath.Dir(target), ".kept-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), target)
}
