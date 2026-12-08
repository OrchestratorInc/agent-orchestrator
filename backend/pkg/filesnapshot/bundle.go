package filesnapshot

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/gitbundle"
)

// ErrChainBroken means a snapshot bundle needs commits the store doesn't
// hold: an earlier link of its chain is missing, or was fetched out of order.
var ErrChainBroken = errors.New("snapshot bundle chain is broken")

// BundleLink identifies the exact snapshot carried by a bundle and the commits
// the receiving store must already hold before fetching it.
type BundleLink struct {
	Tip           string
	Prerequisites []string
}

// BundleChain writes ref to out. An empty parentCommit creates a self-contained
// base, including repository history. Otherwise parentCommit must be the full
// immutable Tip returned for the preceding link, never a mutable snapshot ref.
// Redundant links exclude their own parents, retaining the destination ref
// without shipping repository history again. Tip is read from the written
// bundle, so recapturing ref afterwards cannot change the next link's base.
func BundleChain(ctx context.Context, gitDir, ref, parentCommit, out string) (BundleLink, error) {
	if !strings.HasPrefix(ref, snapshotsPrefix) {
		return BundleLink{}, fmt.Errorf("snapshot ref %q is outside %s", ref, snapshotsPrefix)
	}
	if parentCommit != "" && ((len(parentCommit) != 40 && len(parentCommit) != 64) || strings.Trim(parentCommit, "0123456789abcdef") != "") {
		return BundleLink{}, fmt.Errorf("snapshot parent %q must be a full commit ID", parentCommit)
	}
	gitDir, err := filepath.Abs(gitDir)
	if err != nil {
		return BundleLink{}, fmt.Errorf("resolve git directory: %w", err)
	}
	if out, err = filepath.Abs(out); err != nil {
		return BundleLink{}, fmt.Errorf("resolve bundle path: %w", err)
	}
	args := []string{"bundle", "create", "--quiet", out, ref}
	if parentCommit != "" {
		_, err := inGitDir(ctx, gitDir, nil, "merge-base", "--is-ancestor", ref, parentCommit)
		if err == nil {
			args = append(args, "--not", ref+"^@")
		} else {
			var command *commandError
			if !errors.As(err, &command) || command.code != 1 {
				return BundleLink{}, gitbundle.Failure(ctx, err)
			}
			args = append(args, "--not", parentCommit)
		}
	}
	if _, err := inGitDir(ctx, gitDir, nil, args...); err != nil {
		return BundleLink{}, err
	}
	heads, err := inGitDir(ctx, gitDir, nil, "bundle", "list-heads", out, ref)
	if err != nil {
		return BundleLink{}, err
	}
	fields := strings.Fields(heads)
	if len(fields) != 2 || fields[1] != ref {
		return BundleLink{}, fmt.Errorf("bundle does not name snapshot %q", ref)
	}
	prerequisites, err := gitbundle.Prerequisites(out)
	if err != nil {
		return BundleLink{}, err
	}
	return BundleLink{Tip: fields[0], Prerequisites: prerequisites}, nil
}

// FetchChain fetches every snapshot in bundles, oldest first, into the git
// directory gitDir under the refs they were bundled from. It stops at the
// first bundle whose required commits the store lacks, with ErrChainBroken,
// having fetched nothing from that bundle.
func FetchChain(ctx context.Context, gitDir string, bundles []string) error {
	gitDir, err := filepath.Abs(gitDir)
	if err != nil {
		return fmt.Errorf("resolve git directory: %w", err)
	}
	for _, bundle := range bundles {
		if bundle, err = filepath.Abs(bundle); err != nil {
			return fmt.Errorf("resolve bundle path: %w", err)
		}
		prerequisites, err := gitbundle.Prerequisites(bundle)
		if err != nil {
			return fmt.Errorf("read snapshot bundle: %w", err)
		}
		missing, err := missingCommits(ctx, gitDir, prerequisites)
		if err != nil {
			return gitbundle.Failure(ctx, err)
		}
		if len(missing) > 0 {
			return fmt.Errorf("%w: %s needs %s", ErrChainBroken, bundle, strings.Join(missing, ", "))
		}
		if _, err := inGitDir(ctx, gitDir, nil, "bundle", "verify", "--quiet", bundle); err != nil {
			return gitbundle.Failure(ctx, err)
		}
		// Capture may replace a turn's snapshot with a non-fast-forward ref.
		if _, err := inGitDir(ctx, gitDir, nil, "fetch", "--quiet", "--no-write-fetch-head", "--no-prune", bundle, "+"+snapshotsPrefix+"*:"+snapshotsPrefix+"*"); err != nil {
			return gitbundle.Failure(ctx, err)
		}
	}
	return nil
}

func missingCommits(ctx context.Context, gitDir string, commits []string) ([]string, error) {
	return gitbundle.MissingCommits(ctx, commits, func(ctx context.Context, stdin io.Reader, args ...string) (string, error) {
		return inGitDir(ctx, gitDir, stdin, args...)
	})
}

// inGitDir runs git against the git directory gitDir from an empty folder.
// Run from inside a git directory, a ref's name is also the path of its loose
// ref file there, so git can't tell the revision from the file.
func inGitDir(ctx context.Context, gitDir string, stdin io.Reader, args ...string) (string, error) {
	cwd, err := os.MkdirTemp("", "ao-file-snapshot-*")
	if err != nil {
		return "", fmt.Errorf("create a folder to run git in: %w", err)
	}
	defer func() { _ = os.RemoveAll(cwd) }()
	return git(ctx, cwd, []string{"GIT_DIR=" + gitDir}, stdin, args...)
}
