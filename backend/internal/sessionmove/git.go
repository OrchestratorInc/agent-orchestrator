// Package sessionmove moves a session's code between this machine and AO
// Cloud through origin: it captures uncommitted work as one commit on top of
// the branch and pushes it, and places a branch Cloud pushed.
package sessionmove

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"fmt"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/gitrun"
)

type gitError struct {
	args   []string
	stderr string
	err    error
}

func (e *gitError) Error() string {
	return fmt.Sprintf("git %s: %v: %s", strings.Join(e.args, " "), e.err, e.stderr)
}

func (e *gitError) Unwrap() error { return e.err }

// gitArgs keeps a move from running project code or rewriting the real index.
func gitArgs(dir string, args []string) []string {
	return append([]string{
		"--no-pager", "--no-optional-locks",
		"-c", "core.hooksPath=" + os.DevNull,
		"-c", "core.fsmonitor=false",
		"-C", dir,
	}, args...)
}

// runGit is for commands that stay on this machine; runRemoteGit is for the others.
func runGit(ctx context.Context, dir string, env []string, stdin io.Reader, args ...string) (string, error) {
	stdout, stderr, err := gitrun.Run(ctx, gitrun.Command{Args: gitArgs(dir, args), Env: env, Stdin: stdin})
	if err != nil {
		return stdout, &gitError{args: args, stderr: strings.TrimSpace(stderr), err: err}
	}
	return stdout, nil
}

func runRemoteGit(ctx context.Context, dir string, args ...string) (string, error) {
	report, _ := ctx.Value(progressKey{}).(func(gitrun.Progress))
	stdout, stderr, err := gitrun.Run(ctx, gitrun.Command{Args: gitArgs(dir, args), EndSilent: true, OnProgress: report, Sizes: true})
	if err != nil {
		return stdout, remoteError(&gitError{args: args, stderr: strings.TrimSpace(stderr), err: err}, stdout)
	}
	return stdout, nil
}

type progressKey struct{}

// WithProgress has the fetches and pushes under ctx report how far they are.
func WithProgress(ctx context.Context, report func(gitrun.Progress)) context.Context {
	return context.WithValue(ctx, progressKey{}, report)
}

func gitLine(ctx context.Context, dir string, args ...string) (string, error) {
	out, err := runGit(ctx, dir, nil, nil, args...)
	return strings.TrimSpace(out), err
}

// Blob is a file as it travels: its path and size in bytes.
type Blob struct {
	Path string
	Size int64
}

// unpushedBlobs lists, among the files in commits reachable from tip that
// origin does not have, those over limit, largest first, and the Git LFS
// pointers, whose objects a push without the LFS hook would leave behind.
func unpushedBlobs(ctx context.Context, dir, tip string, limit int64) ([]Blob, []string, error) {
	out, err := runGit(ctx, dir, nil, nil, "rev-list", "--objects", tip, "--not", "--remotes=origin")
	if err != nil {
		return nil, nil, err
	}
	paths := map[string]string{}
	var ids []string
	for _, line := range strings.Split(out, "\n") {
		id, path, ok := strings.Cut(line, " ")
		if !ok || path == "" {
			continue
		}
		if _, seen := paths[id]; !seen {
			paths[id] = path
			ids = append(ids, id)
		}
	}
	sizes, err := objectSizes(ctx, dir, ids)
	if err != nil {
		return nil, nil, err
	}
	var blobs []Blob
	var small []string
	for i, id := range ids {
		if sizes[i] > 0 && sizes[i] < 1024 {
			small = append(small, id)
		}
		if sizes[i] <= limit {
			continue
		}
		blobs = append(blobs, Blob{Path: paths[id], Size: sizes[i]})
	}
	slices.SortFunc(blobs, func(a, b Blob) int { return cmp.Compare(b.Size, a.Size) })
	contents, err := blobContents(ctx, dir, small)
	if err != nil {
		return nil, nil, err
	}
	var lfs []string
	for _, id := range small {
		if bytes.HasPrefix(contents[id], []byte(lfsPointerPrefix)) {
			lfs = append(lfs, paths[id])
		}
	}
	slices.Sort(lfs)
	return blobs, lfs, nil
}

// objectSizes returns each object's size, or -1 for anything that is not a blob.
func objectSizes(ctx context.Context, dir string, ids []string) ([]int64, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out, err := runGit(ctx, dir, nil, strings.NewReader(strings.Join(ids, "\n")+"\n"),
		"cat-file", "--batch-check=%(objecttype) %(objectsize)")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(lines) != len(ids) {
		return nil, errors.Errorf("cat-file returned %d lines for %d objects", len(lines), len(ids))
	}
	sizes := make([]int64, len(ids))
	for i, line := range lines {
		kind, size, _ := strings.Cut(line, " ")
		if kind != "blob" {
			sizes[i] = -1
			continue
		}
		if sizes[i], err = strconv.ParseInt(size, 10, 64); err != nil {
			return nil, errors.Errorf("cat-file size %q: %w", line, err)
		}
	}
	return sizes, nil
}

// blobContents reads small blobs in one cat-file call.
func blobContents(ctx context.Context, dir string, ids []string) (map[string][]byte, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out, err := runGit(ctx, dir, nil, strings.NewReader(strings.Join(ids, "\n")+"\n"), "cat-file", "--batch")
	if err != nil {
		return nil, err
	}
	r := bufio.NewReader(strings.NewReader(out))
	contents := map[string][]byte{}
	for range ids {
		header, err := r.ReadString('\n')
		if err != nil {
			return nil, errors.Errorf("cat-file header: %w", err)
		}
		fields := strings.Fields(header)
		if len(fields) != 3 {
			continue // "<id> missing"
		}
		size, err := strconv.Atoi(fields[2])
		if err != nil {
			return nil, errors.Errorf("cat-file header %q: %w", header, err)
		}
		body := make([]byte, size+1) // content plus the trailing newline
		if _, err := io.ReadFull(r, body); err != nil {
			return nil, errors.Errorf("cat-file body: %w", err)
		}
		contents[fields[0]] = body[:size]
	}
	return contents, nil
}

// Failures talking to origin, told apart so the app can say what to fix. Each
// wraps git's own error, which carries the raw output for the log.
var (
	ErrRemoteAuth        = errors.New("origin refused the credentials")
	ErrRemoteRejected    = errors.New("origin refused the push")
	ErrRemoteUnreachable = errors.New("origin could not be reached")
	ErrRemoteStalled     = errors.New("origin stopped answering")
)

// remoteError classifies a failed fetch, push or ls-remote; out is its stdout,
// where push --porcelain reports per-ref rejections. A non-fast-forward
// rejection is ErrRemoteAhead. Anything else is returned unchanged.
func remoteError(err error, out string) error {
	var ge *gitError
	if err == nil || !errors.As(err, &ge) {
		return err
	}
	switch {
	case errors.Is(err, gitrun.ErrStalled):
		return errors.Errorf("%w: %w", ErrRemoteStalled, err)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	}
	text := strings.ToLower(out + "\n" + ge.stderr)
	has := func(subs ...string) bool {
		for _, s := range subs {
			if strings.Contains(text, s) {
				return true
			}
		}
		return false
	}
	switch {
	case has("[remote rejected]", "protected branch", "gh006", "pre-receive hook declined"):
		return errors.Errorf("%w: %w", ErrRemoteRejected, err)
	case has("[rejected]", "non-fast-forward", "fetch first"):
		return errors.Errorf("%w: %w", ErrRemoteAhead, err)
	case has("authentication failed", "could not read username", "could not read password",
		"terminal prompts disabled", "permission denied", "permission to", "invalid username or password",
		"repository not found", "the requested url returned error: 403", "the requested url returned error: 401",
		"host key verification failed"):
		return errors.Errorf("%w: %w", ErrRemoteAuth, err)
	case has("could not resolve host", "could not resolve hostname", "connection timed out", "operation timed out",
		"connection refused", "failed to connect", "network is unreachable", "connection reset", "early eof",
		"unable to access", "could not read from remote repository", "the remote end hung up"):
		return errors.Errorf("%w: %w", ErrRemoteUnreachable, err)
	}
	return err
}
