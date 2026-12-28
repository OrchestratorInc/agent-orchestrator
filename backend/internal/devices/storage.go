package devices

import (
	"cmp"
	"context"
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// WorkspaceInfo is what the storage sweep and the Storage page need to know
// about a session's worktree.
type WorkspaceInfo struct {
	Path string
	// LastActive is when the session's agent last did something. Zero is
	// unknown, and an unknown session's worktree is left alone.
	LastActive time.Time
	// Busy is an agent at work in it now.
	Busy       bool
	Session    domain.SessionID
	Title      string
	Project    string
	Ended      bool
	EndedAt    time.Time
	Generation int64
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

const (
	archiveGrace          = 72 * time.Hour
	staleBuildsAfter      = 72 * time.Hour
	openSessionInactivity = 21 * 24 * time.Hour
	sweepBatchSize        = 4
)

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
	out, err := process.CommandContext(ctx, "git", "-C", worktree, "--literal-pathspecs", "ls-files", "--cached", "--others", "--exclude-standard", "--", rel).Output()
	return err != nil || strings.TrimSpace(string(out)) != ""
}

// StorageSweep is what one sweep freed.
type StorageSweep struct {
	SessionFiles int64
	DerivedData  int64
	Removed      []string
	more         bool
}

type archiveObservation struct {
	Generation int64
	Since      time.Time
}

type sweepState struct {
	After   string
	Undated map[domain.SessionID]archiveObservation
}

func (ws WorkspaceInfo) eligibleForPackages(now time.Time) bool {
	if ws.Ended {
		return !ws.EndedAt.IsZero() && now.Sub(ws.EndedAt) >= archiveGrace && now.Sub(ws.LastActive) >= archiveGrace
	}
	return !ws.LastActive.IsZero() && now.Sub(ws.LastActive) > openSessionInactivity
}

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
		if s.sweepStorage(ctx).more {
			timer.Reset(time.Minute)
			continue
		}
		s.sweepMade(ctx)
		s.sweepBuilds(ctx)
		timer.Reset(sweepEvery)
	}
}

func (s *Service) sweepStorage(ctx context.Context) StorageSweep {
	var swept StorageSweep
	s.filesMu.Lock()
	s.emptySweptDirs()
	s.filesMu.Unlock()
	if s.cfg.Workspaces == nil && s.cfg.SweepWorkspaces == nil {
		return swept
	}
	path := filepath.Join(s.cfg.DataDir, "devices", "storage-sweep.json")
	var state sweepState
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &state); err != nil {
			state = sweepState{}
		}
	}
	previous := state
	folders, err := s.sessionFolders(ctx, &state)
	if err != nil {
		s.log.Warn("storage sweep: list sessions", "err", err)
		return swept
	}
	slices.SortFunc(folders, func(a, b sessionFolder) int { return cmp.Compare(a.Path, b.Path) })
	count := 0
	for _, folder := range folders {
		if ctx.Err() != nil {
			break
		}
		if folder.Busy || folder.Path <= state.After {
			continue
		}
		if info, err := os.Stat(folder.Path); err != nil || !info.IsDir() {
			continue
		}
		if count == sweepBatchSize {
			swept.more = true
			break
		}
		count++
		state.After = folder.Path
		if err := s.deleteFolderFiles(ctx, folder, &state, &swept); err != nil {
			s.log.Debug("storage sweep: skipped session", "session", folder.Session, "err", err)
		}
	}
	if !swept.more {
		state.After = ""
	}
	if state.After != previous.After || !maps.Equal(state.Undated, previous.Undated) {
		if err := writeFileAtomic(path, state); err != nil {
			s.log.Warn("storage sweep: save progress", "err", err)
			swept.more = false
		}
	}
	if !swept.more && Enabled(s.cfg.DataDir) && s.derivedDataDir() != "" {
		s.sweepDerivedData(ctx, folders, &state, &swept)
	}
	if len(swept.Removed) > 0 {
		s.log.Info("storage sweep", "session_files_bytes", swept.SessionFiles, "derived_data_bytes", swept.DerivedData, "folders", len(swept.Removed))
	}
	return swept
}

func (s *Service) sweepDerivedData(ctx context.Context, folders []sessionFolder, state *sweepState, swept *StorageSweep) {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	roots := managedRoots(filepath.Join(s.cfg.DataDir, "worktrees"))
	derived := s.derivedDataDir()
	entries, _ := os.ReadDir(derived)
	recent := s.cfg.Now().Add(-staleBuildsAfter)
	for _, entry := range entries {
		if ctx.Err() != nil {
			return
		}
		dir := filepath.Join(derived, entry.Name())
		if !derivedDataGone(ctx, dir, roots, folders) || writtenSince(ctx, dir, recent) {
			continue
		}
		current, err := s.sessionFolders(ctx, state)
		if err != nil || !derivedDataGone(ctx, dir, roots, current) {
			continue
		}
		if freed, ok := s.removeDir(dir); ok {
			swept.DerivedData += freed
			swept.Removed = append(swept.Removed, dir)
		}
	}
}

// derivedDataGone reports whether a DerivedData folder was built for a
// workspace in a stale worktree, or in an AO worktree that no longer exists.
// One in a session still in use stays even when its workspace file moved, and
// a folder for any other workspace is the user's own and stays.
func derivedDataGone(ctx context.Context, dir string, roots []string, folders []sessionFolder) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	workspace, err := readWorkspacePath(ctx, filepath.Join(dir, "info.plist"))
	if err != nil || workspace == "" || !filepath.IsAbs(workspace) || !inside(roots, workspace) {
		return false
	}
	ids := identities(workspace)
	stale := false
	for _, folder := range folders {
		if insideAny(folder.paths, ids) {
			if folder.Busy {
				return false
			}
			stale = true
		}
	}
	return stale || !worktreeExists(roots, workspace)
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
