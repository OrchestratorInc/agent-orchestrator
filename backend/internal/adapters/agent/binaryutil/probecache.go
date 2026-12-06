package binaryutil

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// probeCacheMaxAge bounds how long a remembered probe result is reused even
// when the file looks unchanged, so a launcher whose target changed without
// touching the launcher itself is still probed again.
var probeCacheMaxAge = time.Hour

// probeCacheNow is the clock for probeCacheMaxAge; tests replace it.
var probeCacheNow = time.Now

type probeCacheKey struct {
	probe string
	path  string
}

type probeCacheEntry struct {
	info    os.FileInfo
	value   any
	checked time.Time
}

var probeCache = struct {
	sync.Mutex
	entries map[probeCacheKey]probeCacheEntry
}{entries: make(map[probeCacheKey]probeCacheEntry)}

// RememberProbe runs probe for the executable at path and keeps a successful
// result while that file stays the same: same file (device and inode), size,
// mode and modification time, for at most probeCacheMaxAge. Readiness builds
// fresh adapters for every check, so without this every check re-runs the
// `--version` probe of a binary that has not changed.
//
// os.Stat follows symlinks, so an install, update or removal that replaces the
// file behind a symlink is probed again. Errors are never remembered, so a
// timeout or a failed probe is retried on the next call. name keeps different
// probes of one file apart.
//
// A ctx from WithFreshProbes runs the probe again and replaces the kept result:
// readiness passes one for an explicit re-check, so "Check again" is never
// answered from this cache.
//
// Callers opt in per probe. Use it only where updating the CLI replaces this
// file; a launcher that stays the same while the code it runs changes (Hermes'
// source checkout, for example) needs its own key.
func RememberProbe[T any](ctx context.Context, name, path string, probe func() (T, error)) (T, error) {
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	key := probeCacheKey{probe: name, path: path}
	before, statErr := os.Stat(path)
	if statErr == nil && !freshProbes(ctx) {
		probeCache.Lock()
		entry, ok := probeCache.entries[key]
		probeCache.Unlock()
		if ok && sameProbedFile(entry.info, before) && probeCacheNow().Sub(entry.checked) < probeCacheMaxAge {
			if value, typed := entry.value.(T); typed {
				return value, nil
			}
		}
	}
	checked := probeCacheNow()
	value, err := probe()
	probeCache.Lock()
	defer probeCache.Unlock()
	if err != nil || statErr != nil {
		delete(probeCache.entries, key)
		return value, err
	}
	// Remember the result only if the file did not change while it ran.
	if after, err := os.Stat(path); err == nil && sameProbedFile(before, after) {
		probeCache.entries[key] = probeCacheEntry{info: after, value: value, checked: checked}
	} else {
		delete(probeCache.entries, key)
	}
	return value, nil
}

type freshProbesKey struct{}

// WithFreshProbes returns a ctx under which RememberProbe runs its probe even
// when it kept a result for the unchanged file, and keeps the new result.
func WithFreshProbes(ctx context.Context) context.Context {
	return context.WithValue(ctx, freshProbesKey{}, true)
}

func freshProbes(ctx context.Context) bool {
	fresh, _ := ctx.Value(freshProbesKey{}).(bool)
	return fresh
}

func sameProbedFile(a, b os.FileInfo) bool {
	return a != nil && b != nil && os.SameFile(a, b) &&
		a.Size() == b.Size() && a.Mode() == b.Mode() && a.ModTime().Equal(b.ModTime())
}
