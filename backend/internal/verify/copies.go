package verify

import (
	"context"
	"os"
	"path/filepath"
)

// A throwaway copy is the only thing in its folder, beside these notes.
const (
	// copyNote names the repository that the copy is a worktree of.
	copyNote = ".ao-verify-copy"
	// keptNote is there from the start of the copy's app until it is stopped: the
	// stop command is a file of the copy.
	keptNote = ".ao-verify-kept"
)

// noteCopy says that dir, which is not there yet, becomes a copy of repository.
func noteCopy(dir, repository string) error {
	return os.WriteFile(filepath.Join(filepath.Dir(dir), copyNote), []byte(repository), 0o600)
}

func isCopy(dir string) bool {
	_, err := os.Stat(filepath.Join(filepath.Dir(dir), copyNote))
	return err == nil
}

// keepCopy makes endCopy leave dir, until the app in it is stopped.
func keepCopy(dir string) {
	if isCopy(dir) {
		_ = os.WriteFile(filepath.Join(filepath.Dir(dir), keptNote), nil, 0o600)
	}
}

func letCopyGo(dir string) { _ = os.Remove(filepath.Join(filepath.Dir(dir), keptNote)) }

// endCopy deletes the copy at dir, unless its app may still run.
func endCopy(ctx context.Context, dir string) {
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), keptNote)); err != nil {
		removeCopy(ctx, dir)
	}
}

// removeCopy deletes the copy at dir, and no other folder.
func removeCopy(ctx context.Context, dir string) {
	parent := filepath.Dir(dir)
	repository, err := os.ReadFile(filepath.Join(parent, copyNote))
	if err != nil {
		return
	}
	_ = os.RemoveAll(parent)
	_, _ = Git(context.WithoutCancel(ctx), string(repository), "worktree", "prune")
}

// ClearCopies deletes the copies in place that a run left when it was killed
// before it started an app.
func ClearCopies(ctx context.Context, place string) {
	notes, _ := filepath.Glob(filepath.Join(place, "*", copyNote))
	for _, note := range notes {
		endCopy(ctx, filepath.Join(filepath.Dir(note), "copy"))
	}
}

// changedFiles lists what is not committed in root. The person's settings can
// hide new files from `git status`.
func changedFiles(ctx context.Context, root string) (string, error) {
	return Git(ctx, root, "status", "--porcelain", "--untracked-files=normal")
}
