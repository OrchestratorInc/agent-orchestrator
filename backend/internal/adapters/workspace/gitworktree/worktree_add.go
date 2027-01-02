package gitworktree

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	checkoutPollInterval = 50 * time.Millisecond
	maxWorktreeAddOutput = 1 << 20
)

// runWorktreeAdd runs `git worktree add` and returns its combined output. When
// ctx ends, git is killed but its checkout child is not: the call still waits
// for that child, so a retry never finds a half-filled worktree. It does not
// wait for a hook, which git runs only once every file is written and which can
// hold the output pipe for as long as it likes. Nor does it wait for a process a
// finished hook left behind. Whoever still holds the pipe is drained, not cut
// off, so a later write does not kill it.
func runWorktreeAdd(ctx context.Context, cmd *exec.Cmd, path string) ([]byte, error) {
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdout, cmd.Stderr = writer, writer
	err = cmd.Start()
	_ = writer.Close()
	if err != nil {
		_ = reader.Close()
		return nil, err
	}
	output := make(chan []byte, 1)
	go func() {
		out, _ := io.ReadAll(io.LimitReader(reader, maxWorktreeAddOutput))
		_, _ = io.Copy(io.Discard, reader)
		_ = reader.Close()
		output <- out
	}()
	err = cmd.Wait()

	var leftBehind <-chan time.Time
	if err == nil {
		leftBehind = time.After(gitPipeDrainDelay)
	}
	select {
	case out := <-output:
		return out, err
	case <-leftBehind:
		return nil, nil
	case <-ctx.Done():
	}
	for wait := checkoutPollInterval; ; {
		written := checkoutWritten(path)
		if written {
			wait = gitPipeDrainDelay
		}
		select {
		case out := <-output:
			return out, err
		case <-time.After(wait):
			if written {
				return nil, err
			}
		}
	}
}

// checkoutWritten reports whether git has filled the new worktree at path. A
// new worktree has no index until its checkout has written every file. A lock on
// that index says nothing here: a hook that stages files takes one too.
func checkoutWritten(path string) bool {
	link, err := os.ReadFile(filepath.Join(path, ".git"))
	if err != nil {
		return false
	}
	gitDir, ok := strings.CutPrefix(strings.TrimSpace(string(link)), "gitdir: ")
	if !ok {
		return false
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(path, gitDir)
	}
	_, err = os.Stat(filepath.Join(gitDir, "index"))
	return err == nil
}
