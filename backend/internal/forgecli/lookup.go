//go:build !windows

package forgecli

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type lookupCacheKey struct{}

// WithLookupCache shares login-shell lookup results across repositories in one poll.
func WithLookupCache(ctx context.Context) context.Context {
	return context.WithValue(ctx, lookupCacheKey{}, new(sync.Map))
}

// LookPath checks the daemon PATH first, then the current Unix login environment.
func LookPath(ctx context.Context, name string) (path string, err error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	path, miss := exec.LookPath(name)
	if !errors.Is(miss, exec.ErrNotFound) || (name != "gh" && name != "glab") {
		return path, miss
	}
	shell := os.Getenv("SHELL")
	if !filepath.IsAbs(shell) {
		return "", miss
	}
	if cache, ok := ctx.Value(lookupCacheKey{}).(*sync.Map); ok {
		if cached, found := cache.Load(name); found {
			if resolved, ok := cached.(string); ok && resolved != "" {
				return exec.LookPath(resolved)
			}
			return "", miss
		}
		defer func() {
			if err == nil || errors.Is(err, exec.ErrNotFound) {
				cache.Store(name, path)
			}
		}()
	}
	probe, cancel := context.WithTimeout(ctx, 1250*time.Millisecond)
	defer cancel()
	cmd := aoprocess.CommandContext(probe, shell, "-l", "-i", "-c", `exec /bin/sh -c 'printf "\000"; command -v `+name+`'`)
	aoprocess.ConfigureTreeCancellation(cmd)
	// Interactive login shells otherwise stop for job control under a terminal-launched daemon.
	cmd.SysProcAttr.Setpgid = false
	cmd.SysProcAttr.Setsid = true
	defer aoprocess.CleanupTree(cmd)
	cmd.WaitDelay = 250 * time.Millisecond
	var out probeOutput
	cmd.Stdout = &out
	err = cmd.Run()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if probe.Err() != nil || (err != nil && !errors.Is(err, exec.ErrWaitDelay)) {
		return "", miss
	}
	marker := bytes.LastIndexByte(out, 0)
	if marker < 0 {
		return "", miss
	}
	path = strings.TrimSuffix(string(out[marker+1:]), "\n")
	if !filepath.IsAbs(path) || filepath.Base(path) != name || strings.ContainsAny(path, "\r\n") {
		return "", miss
	}
	if _, err := exec.LookPath(path); err != nil {
		return "", miss
	}
	return path, nil
}

type probeOutput []byte

func (o *probeOutput) Write(p []byte) (int, error) {
	if len(*o)+len(p) > 64<<10 {
		return 0, io.ErrShortWrite
	}
	*o = append(*o, p...)
	return len(p), nil
}
