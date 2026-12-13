// Package workspacewatch turns operating-system filesystem notifications for a
// session worktree into a small invalidation stream. The actual Git status and
// diff remain owned by the session service; consumers only use these events to
// know when to read that model again.
package workspacewatch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// maxWatchedDirectories bounds how many directories one workspace stream has
// concurrently registered. fsnotify consumes one descriptor per watched
// directory (a kqueue descriptor on macOS, an inotify watch slot on Linux), so
// watching every directory of an unbounded tree eventually exhausts
// RLIMIT_NOFILE or max_user_watches and every subsequent Add fails.
// Directories beyond the cap stay unwatched; the model refresh they guard
// remains reachable through the other invalidation paths instead of the whole
// SSE subscription failing.
var maxWatchedDirectories = 4096

// dirWatchLimiter keeps the number of concurrently registered directory
// watches at or below maxWatchedDirectories for the lifetime of one workspace
// stream: both the initial walk and directories created later go through add,
// while directories that disappear reclaim their budget through release, so a
// session with directory churn (build outputs, node_modules, branch switches)
// keeps reusing freed budget instead of exhausting it. Failed Adds are
// counted as skipped and surfaced by warn as a single aggregated log line
// instead of one WARN per directory.
type dirWatchLimiter struct {
	watcher   *fsnotify.Watcher
	limit     int
	mu        sync.Mutex
	watched   map[string]struct{}
	used      int
	skipped   int
	lastError error

	// Only the watch loop uses parked: it remembers which directories lost
	// a watch to an ignore rule, even if they go empty before unignoring.
	// The map is bounded by limit independently of the active watch budget.
	parked map[string]fs.FileInfo
}

func newDirWatchLimiter(watcher *fsnotify.Watcher, limit int) *dirWatchLimiter {
	return &dirWatchLimiter{watcher: watcher, limit: limit, watched: make(map[string]struct{})}
}

// add registers dir if budget remains. It returns ctx.Err() when the context
// was cancelled; every other failure is counted as skipped and does not abort
// the caller.
func (l *dirWatchLimiter) add(ctx context.Context, dir string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.watched[dir]; ok {
		// Already watched: fsnotify.Add is a no-op for an existing watch, so
		// do not consume budget or re-count the slot.
		return nil
	}
	if l.used >= l.limit {
		l.skipped++
		return nil
	}
	if err := l.watcher.Add(dir); err != nil {
		l.skipped++
		l.lastError = err
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	l.watched[dir] = struct{}{}
	l.used++
	return nil
}

// release drops the watch on dir and returns its budget so it can be reused.
// It is a no-op for paths this limiter never watched (regular files, ignored
// directories, already-released paths) and safe to call on a nil limiter.
// Best-effort: fsnotify may have already dropped the watch implicitly (for
// example on Rename); reclaiming the accounting slot is what matters.
func (l *dirWatchLimiter) release(dir string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.watched[dir]; !ok {
		return
	}
	delete(l.watched, dir)
	_ = l.watcher.Remove(dir)
	l.used--
}

// warn emits at most one aggregated WARN per call describing how many
// directories could not be watched and why.
func (l *dirWatchLimiter) warn(ctx context.Context, stage string) {
	l.mu.Lock()
	skipped, lastError, limit := l.skipped, l.lastError, l.limit
	l.mu.Unlock()
	if skipped == 0 {
		return
	}
	slog.WarnContext(ctx, "workspace watch skipped directories", "stage", stage, "skipped", skipped, "watch_limit", limit, "last_error", lastError)
}

// Watch subscribes to relevant changes below the workspace roots until ctx is cancelled. The
// returned channel is intentionally edge-triggered and buffered by one: a burst
// of editor writes only needs to tell the caller that its Git read model is
// stale, not reproduce every low-level filesystem operation.
func Watch(ctx context.Context, roots ...string) (<-chan struct{}, error) {
	if len(roots) == 0 {
		return nil, fmt.Errorf("at least one workspace path is required")
	}

	unique := make(map[string]struct{}, len(roots))
	uniqueRoots := make([]string, 0, len(roots))
	for _, root := range roots {
		cleanRoot, err := filepath.Abs(root)
		if err != nil {
			return nil, fmt.Errorf("resolve workspace path: %w", err)
		}
		if _, seen := unique[cleanRoot]; seen {
			continue
		}
		unique[cleanRoot] = struct{}{}
		uniqueRoots = append(uniqueRoots, cleanRoot)
	}
	if len(uniqueRoots) == 1 {
		return watchRoot(ctx, uniqueRoots[0], nil)
	}

	watchCtx, cancel := context.WithCancel(ctx)
	sources := make([]<-chan struct{}, 0, len(uniqueRoots))
	for _, cleanRoot := range uniqueRoots {
		source, err := watchRoot(watchCtx, cleanRoot, nil)
		if err != nil {
			cancel()
			return nil, err
		}
		sources = append(sources, source)
	}
	changes := make(chan struct{}, 1)
	var group sync.WaitGroup
	group.Add(len(sources))
	for _, source := range sources {
		go func() {
			defer group.Done()
			for range source {
				select {
				case changes <- struct{}{}:
				default:
				}
			}
		}()
	}
	go func() {
		group.Wait()
		cancel()
		close(changes)
	}()
	return changes, nil
}

// WatchSkipping is Watch for one root, leaving out the entries skip names:
// their directories are not watched and their changes are not reported. skip
// gets a slash-separated path relative to root, and must also match everything
// below a skipped directory. The kqueue backend keeps a descriptor for every
// file in a watched directory and maxWatchedDirectories counts directories, so
// a directory of generated files must be skipped, not merely ignored.
func WatchSkipping(ctx context.Context, root string, skip func(rel string) bool) (<-chan struct{}, error) {
	return watchRoot(ctx, root, skip)
}

func watchRoot(ctx context.Context, root string, skip func(rel string) bool) (<-chan struct{}, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("resolve workspace path: %w", err)
	}
	info, err := os.Stat(root)
	if err != nil {
		return nil, fmt.Errorf("stat workspace path: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("workspace path is not a directory")
	}

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, fmt.Errorf("create workspace watcher: %w", err)
	}

	git := discoverGitWorkspace(ctx, root)
	git.skip = skip
	limiter := newDirWatchLimiter(watcher, maxWatchedDirectories)
	if err := addInitialDirectories(ctx, limiter, root, git); err != nil {
		_ = watcher.Close()
		return nil, err
	}
	limiter.warn(ctx, "initial")

	changes := make(chan struct{}, 1)
	go run(ctx, watcher, root, git, limiter, changes)
	return changes, nil
}

type gitWorkspace struct {
	available     bool
	files         []string
	metadataFiles map[string]struct{}
	// skip names the entries a WatchSkipping caller leaves out. Nil skips none.
	skip func(rel string) bool
}

// skips reports whether target, inside root, is left out of this watch.
func (g gitWorkspace) skips(root, target string) bool {
	if g.skip == nil {
		return false
	}
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != "." && g.skip(filepath.ToSlash(rel))
}

func discoverGitWorkspace(ctx context.Context, root string) gitWorkspace {
	// Git searches upward for a repository, so rev-parse can resolve a parent
	// repo (or a stray .git above the workspace) instead of one that belongs
	// to this workspace. Trusting that answer watches almost nothing: the git
	// file list is empty for the workspace, so only the root directory is
	// registered and the non-recursive fsnotify backends never see changes in
	// subdirectories. Only use the git-derived watch set when the repository
	// actually has this workspace as its toplevel.
	topRaw, err := aoprocess.CommandContext(ctx, "git", "-C", root, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return gitWorkspace{}
	}
	// Git prints forward slashes on Windows and canonicalizes the toplevel
	// through symlinks, so the reported path may differ textually from root
	// while naming the same directory. Compare the strings first (folding
	// case on Windows, where the filesystem is case-insensitive), then fall
	// back to filesystem identity for symlinked roots.
	// Trim only git's one "\n": a folder name may end in whitespace.
	toplevel := filepath.Clean(filepath.FromSlash(strings.TrimSuffix(string(topRaw), "\n")))
	samePath := toplevel == root || (runtime.GOOS == "windows" && strings.EqualFold(toplevel, root))
	if !samePath {
		topInfo, topErr := os.Stat(toplevel)
		rootInfo, rootErr := os.Stat(root)
		if topErr != nil || rootErr != nil || !os.SameFile(topInfo, rootInfo) {
			return gitWorkspace{}
		}
	}
	gitDirRaw, err := aoprocess.CommandContext(ctx, "git", "-C", root, "rev-parse", "--absolute-git-dir").Output()
	if err != nil {
		return gitWorkspace{}
	}
	files, err := listWorkspaceFiles(ctx, root)
	if err != nil {
		return gitWorkspace{}
	}
	gitDir := strings.TrimSpace(string(gitDirRaw))
	metadataFiles := map[string]struct{}{
		filepath.Join(gitDir, "HEAD"): {},
	}
	commonDir := gitDir
	if raw, commonErr := aoprocess.CommandContext(ctx, "git", "-C", root, "rev-parse", "--git-common-dir").Output(); commonErr == nil {
		commonDir = strings.TrimSpace(string(raw))
		if !filepath.IsAbs(commonDir) {
			commonDir = filepath.Join(root, commonDir)
		}
	}
	metadataFiles[filepath.Join(commonDir, "packed-refs")] = struct{}{}
	// config changes when a first push sets the upstream; the origin
	// remote-tracking ref changes on every later push.
	metadataFiles[filepath.Join(commonDir, "config")] = struct{}{}
	if raw, refErr := aoprocess.CommandContext(ctx, "git", "-C", root, "symbolic-ref", "-q", "HEAD").Output(); refErr == nil {
		ref := strings.TrimSpace(string(raw))
		if ref != "" {
			metadataFiles[filepath.Join(commonDir, filepath.FromSlash(ref))] = struct{}{}
			if branch, ok := strings.CutPrefix(ref, "refs/heads/"); ok {
				metadataFiles[filepath.Join(commonDir, "refs", "remotes", "origin", filepath.FromSlash(branch))] = struct{}{}
			}
		}
	}
	return gitWorkspace{available: true, files: files, metadataFiles: metadataFiles}
}

func listWorkspaceFiles(ctx context.Context, root string) ([]string, error) {
	filesRaw, err := aoprocess.CommandContext(ctx, "git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").Output()
	if err != nil {
		return nil, err
	}
	files := make([]string, 0)
	for _, raw := range bytes.Split(filesRaw, []byte{0}) {
		if len(raw) == 0 {
			continue
		}
		files = append(files, filepath.FromSlash(string(raw)))
	}
	return files, nil
}

func gitWatchDirectories(root string, files []string, metadataFiles map[string]struct{}) map[string]struct{} {
	dirs := map[string]struct{}{root: {}}
	for _, rel := range files {
		dir := filepath.Dir(filepath.Join(root, rel))
		for isWithin(root, dir) {
			dirs[dir] = struct{}{}
			if dir == root {
				break
			}
			dir = filepath.Dir(dir)
		}
	}
	for metadataFile := range metadataFiles {
		dir := filepath.Dir(metadataFile)
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			dirs[dir] = struct{}{}
		}
	}
	return dirs
}

func addInitialDirectories(ctx context.Context, limiter *dirWatchLimiter, root string, git gitWorkspace) error {
	dirs := map[string]struct{}{root: {}}
	if git.available {
		dirs = gitWatchDirectories(root, git.files, git.metadataFiles)
	} else if err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !entry.IsDir() {
			return nil
		}
		if path != root && (entry.Name() == ".git" || git.skips(root, path)) {
			return filepath.SkipDir
		}
		dirs[path] = struct{}{}
		return nil
	}); err != nil {
		return fmt.Errorf("walk workspace directories: %w", err)
	}
	return addDirectories(ctx, limiter, root, git, dirs)
}

func addDirectories(ctx context.Context, limiter *dirWatchLimiter, root string, git gitWorkspace, dirs map[string]struct{}) error {
	// A repository can list a skipped directory's files.
	for dir := range dirs {
		if git.skips(root, dir) {
			delete(dirs, dir)
		}
	}

	// Register watches shallowest-first so that when the platform refuses
	// further watches (fd or inotify limits) the remaining coverage degrades
	// toward the leaves, which matter least for workspace-level invalidation.
	ordered := make([]string, 0, len(dirs))
	for dir := range dirs {
		ordered = append(ordered, dir)
	}
	sort.Slice(ordered, func(i, j int) bool {
		iDepth := directoryDepth(root, ordered[i])
		jDepth := directoryDepth(root, ordered[j])
		if iDepth != jDepth {
			return iDepth < jDepth
		}
		return ordered[i] < ordered[j]
	})
	if len(ordered) > limiter.limit {
		ordered = ordered[:limiter.limit]
	}

	for _, dir := range ordered {
		if err := limiter.add(ctx, dir); err != nil {
			return err
		}
	}
	return nil
}

// refreshGitDirectories reconciles worktree watches without replacing the watcher
// or touching Git metadata watches. The Git file list does not include empty
// directories; reconsider previously watched ones that were parked on ignore.
func refreshGitDirectories(ctx context.Context, limiter *dirWatchLimiter, root string, git gitWorkspace) {
	files, err := listWorkspaceFiles(ctx, root)
	if err != nil {
		return // Keep existing coverage if Git cannot list files.
	}
	dirs := gitWatchDirectories(root, files, git.metadataFiles)
	var candidates strings.Builder
	queue := func(dir string) {
		if _, keep := dirs[dir]; keep {
			return
		}
		if rel, err := filepath.Rel(root, dir); err == nil {
			candidates.WriteString(filepath.ToSlash(rel))
			candidates.WriteByte(0)
		}
	}
	active := limiter.watcher.WatchList()
	for _, dir := range active {
		if isWithin(root, dir) && !hasGitMetadataComponent(root, dir) {
			queue(dir)
		}
	}
	for dir, before := range limiter.parked {
		if now, err := os.Lstat(dir); err != nil || !os.SameFile(before, now) || git.skips(root, dir) {
			delete(limiter.parked, dir)
			continue
		}
		queue(dir)
	}

	if candidates.Len() > 0 {
		cmd := aoprocess.CommandContext(ctx, "git", "-C", root, "check-ignore", "-z", "--stdin")
		cmd.Stdin = strings.NewReader(candidates.String())
		raw, err := cmd.Output()
		var exit *exec.ExitError
		// Exit 1 is a successful classification with no ignored paths.
		if err == nil || (errors.As(err, &exit) && exit.ExitCode() == 1) {
			ignored := make(map[string]struct{})
			for rel := range strings.SplitSeq(string(raw), "\x00") {
				if rel != "" {
					ignored[filepath.Join(root, filepath.FromSlash(rel))] = struct{}{}
				}
			}
			for dir := range limiter.parked {
				if _, skip := ignored[dir]; !skip {
					dirs[dir] = struct{}{}
				}
			}
			for _, dir := range active {
				if _, skip := ignored[dir]; !skip || len(limiter.parked) >= limiter.limit {
					continue
				}
				if info, err := os.Lstat(dir); err == nil && info.IsDir() {
					if limiter.parked == nil {
						limiter.parked = make(map[string]fs.FileInfo)
					}
					limiter.parked[dir] = info
					limiter.release(dir)
				}
			}
		}
	}
	_ = addDirectories(ctx, limiter, root, git, dirs)
	if len(limiter.parked) > 0 {
		for _, dir := range limiter.watcher.WatchList() {
			delete(limiter.parked, dir)
		}
	}
}

func directoryDepth(root, dir string) int {
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == "." {
		return 0
	}
	return strings.Count(rel, string(filepath.Separator)) + 1
}

func run(ctx context.Context, watcher *fsnotify.Watcher, root string, git gitWorkspace, limiter *dirWatchLimiter, changes chan struct{}) {
	defer close(changes)
	defer func() { _ = watcher.Close() }()
	defer limiter.warn(ctx, "runtime")
	notify := func() {
		select {
		case changes <- struct{}{}:
		default:
		}
	}

	// An editor save can emit several write/create/rename events. Group
	// them in a short, bounded window and refresh coverage before notifying
	// Files. Do not postpone indefinitely if writes keep arriving.
	const ignoreRefreshDelay = 50 * time.Millisecond
	ignorePath := filepath.Join(root, ".gitignore")
	var ignoreTimer *time.Timer
	var ignoreRefresh <-chan time.Time
	defer func() {
		if ignoreTimer != nil {
			ignoreTimer.Stop()
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ignoreRefresh:
			ignoreRefresh = nil
			refreshGitDirectories(ctx, limiter, root, git)
			notify()
		case _, ok := <-watcher.Errors:
			if !ok {
				return
			}
			// The precise event may have been dropped. Force one model refresh;
			// subsequent filesystem notifications can still keep the stream live.
			if ignoreRefresh == nil {
				notify()
			}
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			name := filepath.Clean(event.Name)
			isRootIgnore := name == ignorePath || (runtime.GOOS == "windows" && strings.EqualFold(name, ignorePath))
			if git.available && isRootIgnore && !git.skips(root, name) &&
				event.Op&(fsnotify.Write|fsnotify.Create|fsnotify.Remove|fsnotify.Rename) != 0 {
				if ignoreRefresh == nil {
					if ignoreTimer == nil {
						ignoreTimer = time.NewTimer(ignoreRefreshDelay)
					} else {
						ignoreTimer.Reset(ignoreRefreshDelay)
					}
					ignoreRefresh = ignoreTimer.C
				}
				continue
			}
			if handleEvent(ctx, limiter, root, git, event) && ignoreRefresh == nil {
				notify()
			}
		}
	}
}

func handleEvent(ctx context.Context, limiter *dirWatchLimiter, root string, git gitWorkspace, event fsnotify.Event) bool {
	// On macOS, kqueue can report CHMOD while Git is only reading files to
	// build the diff model. Treating those metadata-only notifications as
	// content changes creates a read -> event -> read feedback loop.
	if event.Op&(fsnotify.Write|fsnotify.Create|fsnotify.Remove|fsnotify.Rename) == 0 {
		return false
	}
	name, err := filepath.Abs(event.Name)
	if err != nil {
		return false
	}
	if _, ok := git.metadataFiles[name]; ok {
		return true
	}
	if !isWithin(root, name) || hasGitMetadataComponent(root, name) || git.skips(root, name) {
		return false
	}
	if git.available && gitIgnored(ctx, root, name) {
		return false
	}
	if event.Has(fsnotify.Remove) || event.Has(fsnotify.Rename) {
		// A watched directory that goes away frees its descriptor and its
		// budget slot, so later directory creation can still be watched even
		// in workspaces with heavy directory churn. Paths the limiter never
		// watched (regular files, ignored directories) are no-ops.
		limiter.release(name)
	}
	if event.Has(fsnotify.Create) {
		if info, statErr := os.Stat(name); statErr == nil && info.IsDir() {
			_ = addCreatedTree(ctx, limiter, root, git, name)
		}
	}
	return true
}

func addCreatedTree(ctx context.Context, limiter *dirWatchLimiter, root string, git gitWorkspace, created string) error {
	return filepath.WalkDir(created, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !entry.IsDir() {
			return nil
		}
		if hasGitMetadataComponent(root, path) || git.skips(root, path) || (git.available && gitIgnored(ctx, root, path)) {
			return filepath.SkipDir
		}
		// Created directories draw from the same budget as the initial
		// walk, so a workspace that grows during the session cannot push
		// concurrent watches past the cap and back into fd exhaustion.
		return limiter.add(ctx, path)
	})
}

func gitIgnored(ctx context.Context, root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return aoprocess.CommandContext(ctx, "git", "-C", root, "check-ignore", "-q", "--", filepath.ToSlash(rel)).Run() == nil
}

func isWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func hasGitMetadataComponent(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return true
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == ".git" {
			return true
		}
	}
	return false
}
