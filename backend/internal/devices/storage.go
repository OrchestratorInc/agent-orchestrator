package devices

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// The storage sweep deletes what an app build leaves behind in AO's
// worktrees once nobody needs it: Xcode's DerivedData for a worktree that is
// gone, and the build outputs of sessions untouched for a few days. Each is
// rebuilt on the next build. Shared caches (Gradle, CocoaPods, Xcode's module
// cache) stay, because they keep every rebuild fast, and nothing outside AO's
// worktrees is touched: not the user's own projects, not their DerivedData.

// WorkspaceInfo is what the storage sweep and the Storage page need to know
// about a session's worktree.
type WorkspaceInfo struct {
	Path string
	// LastActive is when the session's agent last did something. Zero is
	// unknown, and an unknown session's worktree is left alone.
	LastActive time.Time
	// Busy is an agent at work in it now.
	Busy    bool
	Session domain.SessionID
	Title   string
	Project string
	Ended   bool
}

// WorkspaceLister lists the sessions' worktrees, ended sessions included.
type WorkspaceLister func(ctx context.Context) ([]WorkspaceInfo, error)

var (
	// sweepDelay is how long after the daemon starts the first sweep runs, so
	// it stays out of the way of start-up.
	sweepDelay = 10 * time.Minute
	// sweepEvery is how often the sweep runs after that.
	sweepEvery = 24 * time.Hour
)

// staleBuildsAfter is how long a session goes untouched before its build
// outputs are deleted.
const staleBuildsAfter = 72 * time.Hour

// plutilTimeout bounds reading one DerivedData folder's info.plist.
const plutilTimeout = 10 * time.Second

// gitTimeout bounds asking git whether a build folder holds tracked files.
const gitTimeout = 30 * time.Second

// readWorkspacePath reads the workspace a DerivedData folder was built for
// from its info.plist. plutil reads both plist formats Xcode writes.
var readWorkspacePath = func(ctx context.Context, plist string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, plutilTimeout)
	defer cancel()
	out, err := process.CommandContext(ctx, "/usr/bin/plutil", "-extract", "WorkspacePath", "raw", "-o", "-", plist).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// holdsWork reports whether dir in the worktree holds anything git does not
// ignore: tracked files, or untracked ones nobody ignored (work not committed
// yet). Only a folder of ignored files is build output to delete. A worktree
// git cannot read counts as holding work, so nothing in it is deleted.
var holdsWork = func(ctx context.Context, worktree, dir string) bool {
	ctx, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	rel, err := filepath.Rel(worktree, dir)
	if err != nil {
		return true
	}
	out, err := process.CommandContext(ctx, "git", "-C", worktree, "ls-files", "--cached", "--others", "--exclude-standard", "--", rel).Output()
	return err != nil || strings.TrimSpace(string(out)) != ""
}

// StorageSweep is what one sweep freed.
type StorageSweep struct {
	// BuildOutputs and DerivedData are the bytes deleted from each.
	BuildOutputs int64
	DerivedData  int64
	// Removed lists the folders deleted.
	Removed []string
}

// sweepStorageLoop runs the sweep, and those of made devices (made.go) and saved builds (builds.go), once after sweepDelay and then every
// sweepEvery until ctx ends.
func (s *Service) sweepStorageLoop(ctx context.Context) {
	defer s.background.Done()
	timer := time.NewTimer(sweepDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		s.sweepStorage(ctx)
		s.sweepMade(ctx)
		s.sweepBuilds(ctx)
		timer.Reset(sweepEvery)
	}
}

// sweepStorage deletes stale build outputs and DerivedData while device
// support is on. What an earlier delete left goes either way.
func (s *Service) sweepStorage(ctx context.Context) StorageSweep {
	var swept StorageSweep
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	s.emptySweptDirs()
	if s.cfg.Workspaces == nil || !Enabled(s.cfg.DataDir) {
		return swept
	}
	roots := managedRoots(filepath.Join(s.cfg.DataDir, "worktrees"))
	if len(roots) == 0 {
		return swept
	}
	targets, err := s.sweepTargets(ctx, roots)
	if err != nil {
		s.log.Warn("device storage sweep: list sessions", "err", err)
		return swept
	}
	// A folder written lately is in use, whatever its session says: a build
	// running now, or someone building by hand in a quiet session's worktree.
	recent := s.cfg.Now().Add(-staleBuildsAfter)
	for _, worktree := range targets.trees {
		for _, dir := range buildOutputDirs(ctx, worktree) {
			if ctx.Err() != nil {
				return swept
			}
			if !deletable(ctx, worktree, dir) || writtenSince(ctx, dir, recent) {
				continue
			}
			if !s.stillSweepable(ctx, roots, func(t sweepTargets) bool { return slices.Contains(t.trees, worktree) }) {
				continue
			}
			if freed, ok := s.removeDir(dir); ok {
				swept.BuildOutputs += freed
				swept.Removed = append(swept.Removed, dir)
			}
		}
	}
	if derived := s.derivedDataDir(); derived != "" {
		entries, _ := os.ReadDir(derived)
		for _, entry := range entries {
			if ctx.Err() != nil {
				return swept
			}
			dir := filepath.Join(derived, entry.Name())
			if !derivedDataGone(ctx, dir, roots, targets.stale, targets.live) || writtenSince(ctx, dir, recent) {
				continue
			}
			if !s.stillSweepable(ctx, roots, func(t sweepTargets) bool { return derivedDataGone(ctx, dir, roots, t.stale, t.live) }) {
				continue
			}
			if freed, ok := s.removeDir(dir); ok {
				swept.DerivedData += freed
				swept.Removed = append(swept.Removed, dir)
			}
		}
	}
	if len(swept.Removed) > 0 {
		s.log.Info("device storage sweep", "build_outputs_bytes", swept.BuildOutputs, "derived_data_bytes", swept.DerivedData, "folders", len(swept.Removed))
	}
	return swept
}

// sweepTargets is what one look at the sessions allows the sweep to delete.
type sweepTargets struct {
	// trees are the worktrees of sessions untouched for staleBuildsAfter.
	trees []string
	// stale and live hold each worktree as written and as resolved, so a
	// DerivedData folder recorded either way matches it.
	stale, live []string
}

// sweepTargets sorts the sessions' worktrees into stale and live.
func (s *Service) sweepTargets(ctx context.Context, roots []string) (sweepTargets, error) {
	var targets sweepTargets
	workspaces, err := s.cfg.Workspaces(ctx)
	if err != nil {
		return targets, err
	}
	now := s.cfg.Now()
	for _, ws := range workspaces {
		if ws.Path == "" || !inside(roots, ws.Path) {
			continue
		}
		if ws.Busy || ws.LastActive.IsZero() || now.Sub(ws.LastActive) < staleBuildsAfter {
			targets.live = append(targets.live, identities(ws.Path)...)
			continue
		}
		if info, err := os.Stat(ws.Path); err != nil || !info.IsDir() {
			continue
		}
		targets.stale = append(targets.stale, identities(ws.Path)...)
		targets.trees = append(targets.trees, filepath.Clean(ws.Path))
	}
	// Two sessions can share a worktree (an ended orchestrator and the one
	// that replaced it): one still in use keeps its build outputs.
	targets.trees = slices.DeleteFunc(targets.trees, func(tree string) bool {
		ids := identities(tree)
		return insideAny(targets.live, ids) || insideAny(ids, targets.live)
	})
	return targets, nil
}

// stillSweepable asks the sessions again right before a folder is deleted:
// the sweep spends a while on git and plist reads, and a session that came
// back to work in the meantime may be building into it. When the sessions
// cannot be read, nothing is deleted.
func (s *Service) stillSweepable(ctx context.Context, roots []string, allowed func(sweepTargets) bool) bool {
	targets, err := s.sweepTargets(ctx, roots)
	return err == nil && allowed(targets)
}

// derivedDataGone reports whether a DerivedData folder was built for a
// workspace in a stale worktree, or in an AO worktree that no longer exists.
// One in a session still in use stays even when its workspace file moved, and
// a folder for any other workspace is the user's own and stays.
func derivedDataGone(ctx context.Context, dir string, roots, stale, live []string) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	workspace, err := readWorkspacePath(ctx, filepath.Join(dir, "info.plist"))
	if err != nil || workspace == "" || !filepath.IsAbs(workspace) || !inside(roots, workspace) {
		return false
	}
	ids := identities(workspace)
	switch {
	case insideAny(live, ids):
		return false
	case insideAny(stale, ids):
		return true
	}
	return !worktreeExists(roots, workspace)
}

// worktreeExists reports whether the git worktree holding path is still
// there: path or some folder between it and the managed root holds a .git
// entry (Xcode records the worktree itself for a Swift package).
// The workspace file itself may be gone (renamed) while its worktree stays.
func worktreeExists(roots []string, path string) bool {
	for dir := filepath.Clean(path); inside(roots, dir); dir = filepath.Dir(dir) {
		if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
			return true
		} else if !errors.Is(err, fs.ErrNotExist) {
			return true // cannot tell: keep it
		}
	}
	return false
}

// identities is a path as written and, when it exists, as resolved.
func identities(path string) []string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != clean {
		return []string{clean, resolved}
	}
	return []string{clean}
}

// insideAny reports whether any of paths is inside one of roots, or is one.
func insideAny(roots, paths []string) bool {
	for _, p := range paths {
		for _, root := range roots {
			if p == root || strictlyInside(root, p) {
				return true
			}
		}
	}
	return false
}

// renameDir moves a folder. A variable for tests.
var renameDir = os.Rename

// sweptDir is where the sweep moves a folder before deleting it.
func (s *Service) sweptDir() string { return filepath.Join(s.cfg.DataDir, "devices", "swept") }

// sweptDirs are sweptDir and one beside the worktrees, for when those are on
// another volume.
func (s *Service) sweptDirs() []string {
	dirs := []string{s.sweptDir()}
	if root, err := filepath.EvalSymlinks(filepath.Join(s.cfg.DataDir, "worktrees")); err == nil {
		dirs = append(dirs, filepath.Join(root, ".swept"))
	}
	return dirs
}

// emptySweptDirs deletes what was moved aside earlier but not deleted.
func (s *Service) emptySweptDirs() {
	for _, dir := range s.sweptDirs() {
		if err := os.RemoveAll(dir); err != nil {
			s.log.Warn("device storage sweep: empty swept folder", "err", err)
		}
	}
}

// removeDir deletes a folder and returns the bytes it held. It moves the
// folder out of its place in one step first, so a build that starts while a
// large folder is being deleted makes a new one rather than writing into one
// half gone. A folder on another volume than AO's data is deleted in place.
func (s *Service) removeDir(dir string) (int64, bool) {
	size := dirSize(dir)
	target := dir
	if err := os.MkdirAll(s.sweptDir(), 0o700); err == nil {
		if aside, err := os.MkdirTemp(s.sweptDir(), "folder-"); err == nil {
			if err := renameDir(dir, filepath.Join(aside, "x")); err == nil {
				target = aside
			} else {
				_ = os.Remove(aside)
			}
		}
	}
	if err := os.RemoveAll(target); err != nil {
		s.log.Warn("device storage sweep: delete", "dir", dir, "err", err)
		// Moved aside, it is out of the build's way; the next sweep deletes it.
		if target == dir {
			return 0, false
		}
	}
	return size, true
}

// buildOutputNames are the folders an app build writes inside a React Native
// or native project, by the platform folder they sit in.
var buildOutputNames = map[string][]string{
	"android": {filepath.Join("app", "build"), filepath.Join("app", ".cxx"), "build"},
	"ios":     {"build"},
}

// buildOutputSearchDepth is how deep under a worktree a project's android or
// ios folder may sit (packages/mobile/android is three levels down).
const buildOutputSearchDepth = 4

// buildOutputDirs finds the build output folders of the Android and iOS
// projects in a worktree. A platform folder counts only when it holds a
// project: Gradle settings for Android, a Podfile or an Xcode project for iOS.
func buildOutputDirs(ctx context.Context, worktree string) []string {
	var dirs []string
	_ = filepath.WalkDir(worktree, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return nil //nolint:nilerr // an unreadable folder holds nothing this sweep can delete
		}
		if !d.IsDir() {
			return nil
		}
		rel, relErr := filepath.Rel(worktree, path)
		if relErr != nil {
			return filepath.SkipDir
		}
		depth := 0
		if rel != "." {
			depth = len(strings.Split(rel, string(filepath.Separator)))
		}
		name := d.Name()
		if path != worktree && (strings.HasPrefix(name, ".") || name == "node_modules" || name == "Pods" || name == "build") {
			return filepath.SkipDir
		}
		if names, ok := buildOutputNames[name]; ok && isPlatformProject(path, name) {
			for _, n := range names {
				if info, err := os.Lstat(filepath.Join(path, n)); err == nil && info.IsDir() {
					dirs = append(dirs, filepath.Join(path, n))
				}
			}
			return filepath.SkipDir
		}
		if depth >= buildOutputSearchDepth {
			return filepath.SkipDir
		}
		return nil
	})
	return dirs
}

func isPlatformProject(dir, platform string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		name := e.Name()
		switch platform {
		case "android":
			if name == "settings.gradle" || name == "settings.gradle.kts" {
				return true
			}
		case "ios":
			if name == "Podfile" || strings.HasSuffix(name, ".xcodeproj") || strings.HasSuffix(name, ".xcworkspace") {
				return true
			}
		}
	}
	return false
}

// removable reports whether a build folder is a real folder of the worktree's
// own repository: no symlink on the way to it (one may point anywhere, even
// at tracked files elsewhere in the worktree that git would not see through
// the alias), and not in or itself a nested repository or submodule, whose
// files the worktree's git does not list.
func removable(worktree, dir string) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
		return false
	}
	rel, err := filepath.Rel(worktree, dir)
	if err != nil || !strictlyInside(worktree, dir) {
		return false
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	root, err := filepath.EvalSymlinks(worktree)
	if err != nil || resolved != filepath.Join(root, rel) {
		return false
	}
	for d := dir; strictlyInside(worktree, d); d = filepath.Dir(d) {
		if _, err := os.Lstat(filepath.Join(d, ".git")); !errors.Is(err, fs.ErrNotExist) {
			return false
		}
	}
	return true
}

// deletable reports whether a folder in the worktree holds only what an
// install or a build makes again.
func deletable(ctx context.Context, worktree, dir string) bool {
	return removable(worktree, dir) && !holdsWork(ctx, worktree, dir) && !holdsRepository(ctx, dir)
}

// holdsRepository reports whether a git repository, bare or not, sits anywhere
// below dir: an ignored one may hold commits that exist nowhere else. Those
// Xcode clones into an iOS build for Swift packages do not count. What cannot
// be read may hide one.
func holdsRepository(ctx context.Context, dir string) bool {
	cloned := ""
	if filepath.Base(dir) == "build" && filepath.Base(filepath.Dir(dir)) == "ios" {
		cloned = filepath.Join(dir, "SourcePackages")
	}
	found := false
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || ctx.Err() != nil || d.Name() == ".git" || (d.Name() == "HEAD" && isGitDir(filepath.Dir(path))) {
			found = true
			return fs.SkipAll
		}
		if path == cloned && d.IsDir() {
			return fs.SkipDir
		}
		return nil
	})
	return found
}

// isGitDir reports whether a folder holding a HEAD is a repository's own
// folder, which a bare repository has under any name.
func isGitDir(dir string) bool {
	for _, name := range []string{"objects", "refs"} {
		if info, err := os.Stat(filepath.Join(dir, name)); err != nil || !info.IsDir() {
			return false
		}
	}
	return true
}

// managedRoots is the worktree root as written and as resolved, so a path
// recorded either way is recognised. None when it does not exist.
func managedRoots(root string) []string {
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil
	}
	roots := []string{filepath.Clean(root)}
	if resolved != roots[0] {
		roots = append(roots, resolved)
	}
	return roots
}

// inside reports whether path is strictly inside one of roots.
func inside(roots []string, path string) bool {
	for _, root := range roots {
		if strictlyInside(root, path) {
			return true
		}
	}
	return false
}

func strictlyInside(root, path string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(path))
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// writtenSince reports whether anything in dir, the folder itself included,
// was written after t. It stops at the first such entry. An entry it cannot
// read, or did not reach before ctx ended, may hide a recent write, so it
// counts as one.
func writtenSince(ctx context.Context, dir string, t time.Time) bool {
	found := false
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && ctx.Err() == nil {
			var info fs.FileInfo
			if info, err = d.Info(); err == nil && !info.ModTime().After(t) {
				return nil
			}
		}
		found = true
		return fs.SkipAll
	})
	return found
}

func dirSize(dir string) int64 {
	var size int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // an unreadable entry is left out of the size
		}
		if d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil && info.Mode().IsRegular() {
			size += info.Size()
		}
		return nil
	})
	return size
}

func (s *Service) derivedDataDir() string {
	if s.cfg.DerivedDataDir != "" {
		return s.cfg.DerivedDataDir
	}
	return defaultDerivedDataDir()
}

// defaultDerivedDataDir is Xcode's default build folder, on macOS only.
func defaultDerivedDataDir() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, "Library", "Developer", "Xcode", "DerivedData")
}
