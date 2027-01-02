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

const checkoutPollInterval = 50 * time.Millisecond

// runWorktreeAdd runs `git worktree add` and returns its combined output. When
// ctx ends, git is killed but its checkout child is not: the call still waits
// for that child, so a retry never finds a half-filled worktree. It does not
// wait for a hook, which git runs only once every file is written and which can
// hold the output pipe for as long as it likes.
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
		out, _ := io.ReadAll(reader)
		output <- out
	}()
	err = cmd.Wait()

	select {
	case out := <-output:
		_ = reader.Close()
		return out, err
	case <-ctx.Done():
	}
	for wait := checkoutPollInterval; ; {
		written := checkoutWritten(path)
		if written {
			wait = gitPipeDrainDelay
		}
		select {
		case out := <-output:
			_ = reader.Close()
			return out, err
		case <-time.After(wait):
			if written {
				go func() { _ = reader.Close() }()
				return nil, err
			}
		}
	}
}

// checkoutWritten reports whether git has filled the new worktree at path. A
// new worktree has no index until its checkout has written every file.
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
	if _, err := os.Stat(filepath.Join(gitDir, "index")); err != nil {
		return false
	}
	_, err = os.Stat(filepath.Join(gitDir, "index.lock"))
	return os.IsNotExist(err)
}
