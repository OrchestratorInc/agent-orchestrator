package verify

import (
	"context"
	"os"
	"path/filepath"
)

// A throwaway copy is the only thing in its folder, beside these notes.
const (
	// copyNote names the repository that the copy is a worktree of. It is empty
	// for a copy at a fixed place, which the next run there replaces.
	copyNote = ".ao-verify-copy"
	// keptNote is there while the copy's app may still run: its stop command
	// needs the copy.
	keptNote = ".ao-verify-kept"
)

// noteCopy says that dir, which is not there yet, becomes a copy of repository.
func noteCopy(dir, repository string) error {
	return os.WriteFile(filepath.Join(filepath.Dir(dir), copyNote), []byte(repository), 0o600)
}

// keepCopy makes the end of this run leave dir. A folder that is no copy stays anyway.
func keepCopy(dir string) {
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), copyNote)); err == nil {
		_ = os.WriteFile(filepath.Join(filepath.Dir(dir), keptNote), nil, 0o600)
	}
}

// kept is whether the copy at dir is still needed to stop its app.
func kept(dir string) bool {
	_, err := os.Stat(filepath.Join(filepath.Dir(dir), keptNote))
	return err == nil
}

// removeCopy deletes the copy at dir, and no other folder.
func removeCopy(ctx context.Context, dir string) {
	repository, err := os.ReadFile(filepath.Join(filepath.Dir(dir), copyNote))
	if err != nil || len(repository) == 0 {
		return
	}
	cleanup := context.WithoutCancel(ctx)
	_, _ = Git(cleanup, string(repository), "worktree", "remove", "--force", dir)
	_ = os.RemoveAll(filepath.Dir(dir))
	_, _ = Git(cleanup, string(repository), "worktree", "prune")
}

// changedFiles lists what is not committed in root. The person's settings can
// hide new files from `git status`.
func changedFiles(ctx context.Context, root string) (string, error) {
	return Git(ctx, root, "status", "--porcelain", "--untracked-files=normal")
}
