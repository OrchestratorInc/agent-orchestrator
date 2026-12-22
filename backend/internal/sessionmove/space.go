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
	changed, err := runGit(ctx, wt, nil, nil, "ls-files", "-z", "--modified", "--others", "--exclude-standard")
	if err != nil {
		return Space{}, err
	}
	s := Space{Repo: common, RepoBytes: commitOverhead, Temp: os.TempDir()}
	if info, err := os.Stat(index); err == nil {
		// git writes the new index beside the old one before it replaces it.
		s.TempBytes = 2 * uint64(info.Size()) //nolint:gosec // a file size is never negative.
		s.RepoBytes += uint64(info.Size())    //nolint:gosec // as above.
	}
	seen := map[string]bool{}
	for path := range strings.SplitSeq(changed, "\x00") {
		if path == "" || seen[path] || slices.Contains(opts.Exclude, path) {
			continue
		}
		seen[path] = true
		if info, err := os.Lstat(filepath.Join(wt, path)); err == nil && info.Mode().IsRegular() {
			s.RepoBytes += uint64(info.Size()) + fileOverhead //nolint:gosec // as above.
		}
	}
	return s, nil
}
