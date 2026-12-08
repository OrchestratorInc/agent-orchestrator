package forkseed

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/gitbundle"
)

// ErrPrerequisiteMissing means a seed bundle needs commits the receiving
// repository doesn't hold, such as history a shallow clone left out. Fetch
// them first; gitbundle.Prerequisites lists every one.
var ErrPrerequisiteMissing = errors.New("forkseed: bundle needs commits the repository lacks")

// Bundle writes the seed under ref to out. baseCommit is a full immutable
// commit ID that the caller has confirmed the receiver holds (for example its
// freshly fetched remote base), or empty for a self-contained bundle. Local
// remote-tracking refs are deliberately not trusted: they can be stale or name
// commits from a different remote. It returns the required receiver commits.
func Bundle(ctx context.Context, workspace, ref, baseCommit, out string) ([]string, error) {
	if !strings.HasPrefix(ref, RefPrefix) {
		return nil, fmt.Errorf("forkseed: ref %q is outside %s", ref, RefPrefix)
	}
	if baseCommit != "" && ((len(baseCommit) != 40 && len(baseCommit) != 64) || strings.Trim(baseCommit, "0123456789abcdef") != "") {
		return nil, fmt.Errorf("forkseed: base %q must be a full commit ID", baseCommit)
	}
	out, err := filepath.Abs(out)
	if err != nil {
		return nil, fmt.Errorf("forkseed: resolve bundle path: %w", err)
	}
	args := []string{"bundle", "create", "--quiet", out, ref}
	if baseCommit != "" {
		args = append(args, "--not", baseCommit)
	}
	if _, err := run(ctx, workspace, nil, args...); err != nil {
		return nil, fmt.Errorf("forkseed: create bundle: %w", err)
	}
	return gitbundle.Prerequisites(out)
}

// Unbundle fetches the seed under ref from the bundle file into the
// repository at worktree, under the same ref, for Apply. Every commit the
// bundle needs must already be there; ErrPrerequisiteMissing names those that
// aren't, and nothing is fetched.
func Unbundle(ctx context.Context, worktree, bundle, ref string) error {
	if !strings.HasPrefix(ref, RefPrefix) {
		return fmt.Errorf("forkseed: ref %q is outside %s", ref, RefPrefix)
	}
	bundle, err := filepath.Abs(bundle)
	if err != nil {
		return fmt.Errorf("forkseed: resolve bundle path: %w", err)
	}
	prerequisites, err := gitbundle.Prerequisites(bundle)
	if err != nil {
		return fmt.Errorf("forkseed: read bundle: %w", err)
	}
	missing, err := missingCommits(ctx, worktree, prerequisites)
	if err != nil {
		return gitbundle.Failure(ctx, fmt.Errorf("forkseed: check required commits: %w", err))
	}
	if len(missing) > 0 {
		return fmt.Errorf("%w: %s", ErrPrerequisiteMissing, strings.Join(missing, ", "))
	}
	if _, err := run(ctx, worktree, nil, "bundle", "verify", "--quiet", bundle); err != nil {
		return gitbundle.Failure(ctx, fmt.Errorf("forkseed: verify bundle: %w", err))
	}
	// Capture may replace a seed with a non-fast-forward ref.
	if _, err := run(ctx, worktree, nil, "fetch", "--quiet", "--no-write-fetch-head", "--no-prune", bundle, "+"+ref+":"+ref); err != nil {
		return gitbundle.Failure(ctx, fmt.Errorf("forkseed: fetch bundle: %w", err))
	}
	return nil
}

func missingCommits(ctx context.Context, worktree string, commits []string) ([]string, error) {
	return gitbundle.MissingCommits(ctx, commits, func(ctx context.Context, stdin io.Reader, args ...string) (string, error) {
		cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-C", worktree}, args...)...)
		cmd.Env = gitbundle.ProcessEnv()
		cmd.Stdin = stdin
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			return "", fmt.Errorf("git cat-file: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		return strings.TrimRight(stdout.String(), "\n"), nil
	})
}
