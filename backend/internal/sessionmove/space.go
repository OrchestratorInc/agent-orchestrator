package sessionmove

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// commitOverhead covers what a capture and its push write besides the files themselves.
const commitOverhead = 1 << 20

// fileOverhead rounds each stored file up to a whole disk block.
const fileOverhead = 4 << 10

// indexEntry is what git's index keeps for a file besides its path.
const indexEntry = 72

var noSpaceText = regexp.MustCompile(`(?i)no space left on device|not enough space on the disk|disk quota exceeded`)

// NoSpace reports a move that failed because a disk it writes to is full.
func NoSpace(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || (err != nil && noSpaceText.MatchString(err.Error()))
}

// Space is the room a capture needs, on the volumes that hold these folders.
type Space struct {
	// Repo is where git keeps the worktree's objects.
	Repo      string
	RepoBytes uint64
	// Temp holds the copy of the index.
	Temp      string
	TempBytes uint64
}

// CaptureSpace says how much room CaptureWorktree and the push need at most: every changed file stored whole.
func CaptureSpace(ctx context.Context, opts CaptureOptions) (Space, error) {
	wt := opts.Worktree
	common, err := gitLine(ctx, wt, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return Space{}, err
	}
	index, err := gitLine(ctx, wt, "rev-parse", "--path-format=absolute", "--git-path", "index")
	if err != nil {
		return Space{}, err
	}
	files, err := changedFiles(ctx, opts)
	if err != nil {
		return Space{}, err
	}
	s := Space{Repo: common, RepoBytes: commitOverhead, Temp: os.TempDir()}
	var indexBytes uint64
	if info, err := os.Stat(index); err == nil {
		indexBytes = uint64(info.Size()) //nolint:gosec // a file size is never negative.
	}
	for _, file := range files {
		s.RepoBytes += uint64(file.Size) + fileOverhead //nolint:gosec // as above.
		indexBytes += uint64(len(file.Path)) + indexEntry
	}
	// git writes the new index beside the old one before it replaces it.
	s.TempBytes = 2 * indexBytes
	s.RepoBytes += indexBytes
	return s, nil
}

// changedFiles lists the regular files whose content a capture would store.
func changedFiles(ctx context.Context, opts CaptureOptions) ([]Blob, error) {
	out, err := runGit(ctx, opts.Worktree, nil, nil, "ls-files", "-z", "--modified", "--others", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	var files []Blob
	seen := map[string]bool{}
	for path := range strings.SplitSeq(out, "\x00") {
		if path == "" || seen[path] || slices.Contains(opts.Exclude, path) {
			continue
		}
		seen[path] = true
		if info, err := os.Lstat(filepath.Join(opts.Worktree, path)); err == nil && info.Mode().IsRegular() {
			files = append(files, Blob{Path: path, Size: info.Size()})
		}
	}
	return files, nil
}

// StoredPaths lists the changed files whose content the repository already has. It reads each of them.
func StoredPaths(ctx context.Context, opts CaptureOptions) ([]string, error) {
	files, err := changedFiles(ctx, opts)
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, file := range files {
		// git takes one path a line, and one that starts with a quote as quoted.
		if !strings.Contains(file.Path, "\n") && !strings.HasPrefix(file.Path, `"`) {
			paths = append(paths, file.Path)
		}
	}
	if len(paths) == 0 {
		return nil, nil
	}
	out, err := runGit(ctx, opts.Worktree, nil, strings.NewReader(strings.Join(paths, "\n")+"\n"), "hash-object", "--stdin-paths")
	if err != nil {
		return nil, err
	}
	ids := strings.Fields(out)
	if len(ids) != len(paths) {
		return nil, errors.Errorf("hash-object returned %d lines for %d files", len(ids), len(paths))
	}
	sizes, err := objectSizes(ctx, opts.Worktree, nil, ids)
	if err != nil {
		return nil, err
	}
	var stored []string
	for i, path := range paths {
		if sizes[i] >= 0 {
			stored = append(stored, path)
		}
	}
	return stored, nil
}
