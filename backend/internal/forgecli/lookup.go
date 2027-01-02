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
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

type lookupCacheKey struct{}

type lookupEntry struct {
	lock    chan struct{}
	path    string
	expires time.Time
}

// LookupCache bounds background login-shell probes across projects and polls.
type LookupCache struct {
	clock   func() time.Time
	entries map[string]*lookupEntry
}

// NewLookupCache creates an independent cache for a background worker.
func NewLookupCache(clock func() time.Time) *LookupCache {
	return &LookupCache{clock: clock, entries: map[string]*lookupEntry{
		"gh":   {lock: make(chan struct{}, 1)},
		"glab": {lock: make(chan struct{}, 1)},
	}}
}

// WithContext keeps an enclosing daemon cache when multiple workers share one.
func (c *LookupCache) WithContext(ctx context.Context) context.Context {
	if _, ok := ctx.Value(lookupCacheKey{}).(*LookupCache); ok {
		return ctx
	}
	return context.WithValue(ctx, lookupCacheKey{}, c)
}

// LookPath checks the daemon PATH first, then the current Unix login environment.
func LookPath(ctx context.Context, name string) (string, error) {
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
	cache, _ := ctx.Value(lookupCacheKey{}).(*LookupCache)
	if cache == nil {
		return shellLookup(ctx, shell, name, miss)
	}
	entry := cache.entries[name]
	select {
	case entry.lock <- struct{}{}:
		defer func() { <-entry.lock }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if cache.clock().Before(entry.expires) {
		if entry.path != "" {
			if path, err := exec.LookPath(entry.path); err == nil {
				return path, nil
			}
		}
		return "", miss
	}
	path, err := shellLookup(ctx, shell, name, miss)
	if ctx.Err() == nil {
		entry.path = path
		entry.expires = cache.clock().Add(10 * time.Minute)
	}
	return path, err
}

func shellLookup(ctx context.Context, shell, name string, miss error) (string, error) {
	probe, cancel := context.WithTimeout(ctx, 3*time.Second)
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
	err := cmd.Run()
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
	path := strings.TrimSuffix(string(out[marker+1:]), "\n")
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
