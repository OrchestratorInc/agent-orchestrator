package devices

import (
	"context"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/aoagents/agent-orchestrator/backend/internal/diskusage"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	codeStorageInUse    = "STORAGE_ITEM_IN_USE"
	codeStorageNotFound = "STORAGE_ITEM_NOT_FOUND"
	codeStorageFailed   = "STORAGE_DELETE_FAILED"
)

const (
	// measureEvery is how long the sizes of session folders are kept.
	measureEvery = 10 * time.Minute
	// measureAtOnce is how many session folders are measured at a time.
	measureAtOnce = 2
	// writingFor is how long after a folder last changed an install or a build
	// may still be writing into it.
	writingFor = 2 * time.Minute
	psTimeout  = 10 * time.Second
)

var errFilesInUse = apierr.Conflict(codeStorageInUse, "Something is running from this session's packages, or they are being installed.", nil)

// SessionFiles is what a session's folder holds that an install or a build
// makes again: node_modules, Pods and app build outputs.
type SessionFiles struct {
	Session domain.SessionID
	Title   string
	Project string
	// Bytes is -1 until measured.
	Bytes      int64
	LastActive time.Time
	Ended      bool
	InUse      bool
}

// folderSize is what one session folder had to delete when last measured. One
// with nothing to delete has no dirs.
type folderSize struct {
	dirs  []string
	bytes int64
	at    time.Time
}

// folderSizes keeps the sizes of session folders, by folder.
type folderSizes struct {
	mu        sync.Mutex
	byTree    map[string]folderSize
	measuring bool
}

// sessionFolder is one folder on disk and the session last active in it. Two
// sessions can share one, as an ended orchestrator and its replacement do.
type sessionFolder struct {
	WorkspaceInfo
	sessions   []domain.SessionID
	nativeOnly bool
	// paths are all its names, links to it included: a process may show any.
	paths []string
}

// runningCommands is the command line of every process, one per line. A
// variable for tests.
var runningCommands = func(ctx context.Context) (string, error) {
	if runtime.GOOS == "windows" {
		// There a folder in use cannot be moved, which stops the delete.
		return "", nil
	}
	ctx, cancel := context.WithTimeout(ctx, psTimeout)
	defer cancel()
	out, err := process.CommandContext(ctx, "ps", "-axww", "-o", "pid=,args=").Output()
	return string(out), err
}

func sweepCommands(ctx context.Context) (string, error) {
	commands, err := runningCommands(ctx)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, psTimeout)
	defer cancel()
	// macOS WorkingDir runs lsof. Collect all cwd records in one call per
	// snapshot instead of spawning a subprocess for every PID.
	var dirs map[string]string
	if runtime.GOOS == "darwin" {
		out, err := process.CommandContext(ctx, "lsof", "-nP", "-d", "cwd", "-Fpn").Output()
		if err != nil {
			return "", err
		}
		dirs = make(map[string]string)
		var pid string
		for line := range strings.SplitSeq(string(out), "\n") {
			if id, ok := strings.CutPrefix(line, "p"); ok {
				pid = id
			} else if dir, ok := strings.CutPrefix(line, "n"); ok && filepath.IsAbs(dir) {
				dirs[pid] = dir
			}
		}
	}
	var paths strings.Builder
	paths.WriteString(commands)
	for line := range strings.SplitSeq(commands, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		pid, _ := strconv.Atoi(fields[0])
		cwd := dirs[fields[0]]
		if runtime.GOOS == "linux" && pid > 0 {
			// Exited processes and other users' processes may have no readable cwd.
			cwd, _ = process.WorkingDir(ctx, pid)
		}
		if cwd != "" {
			paths.WriteString("\n" + cwd)
		}
		for _, arg := range fields[1:] {
			output := strings.Contains(arg, "node_modules/") || strings.Contains(arg, "Pods/") ||
				strings.Contains(arg, "build/") || strings.Contains(arg, ".cxx/")
			if !output || filepath.IsAbs(arg) {
				continue
			}
			if cwd == "" {
				if pid > 0 && processExited(pid) {
					break
				}
				return "", errors.New("cannot resolve a relative package or build path")
			}
			paths.WriteString("\n" + filepath.Join(cwd, arg))
		}
	}
	return paths.String(), nil
}

// A process may disappear between ps and the working directory lookup.
// A permission error is not evidence that the process exited.
func processExited(pid int) bool {
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	defer func() { _ = p.Release() }()
	err = p.Signal(syscall.Signal(0))
	return errors.Is(err, os.ErrProcessDone) || errors.Is(err, syscall.ESRCH)
}

func mentionsWorkspace(commands, path string) bool {
	for {
		_, rest, found := strings.Cut(commands, path)
		if !found {
			return false
		}
		if rest == "" || strings.IndexByte("/ \t\n\r'\"", rest[0]) >= 0 {
			return true
		}
		commands = rest
	}
}

// sessionFiles lists the session folders with something to delete, and whether
// they are still being measured, which it starts when the sizes are missing or
// old.
func (s *Service) sessionFiles(ctx context.Context) (files []SessionFiles, measuring bool, err error) {
	folders, err := s.sessionFolders(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	measuring = s.measureFolders(folders)
	commands, commandsErr := runningCommands(ctx)
	s.sizes.mu.Lock()
	defer s.sizes.mu.Unlock()
	for _, folder := range folders {
		size := s.sizes.byTree[folder.Path]
		if len(size.dirs) == 0 {
			continue
		}
		files = append(files, SessionFiles{
			Session: folder.Session, Title: folder.Title, Project: folder.Project, Bytes: size.bytes,
			LastActive: folder.LastActive, Ended: folder.Ended,
			InUse: folder.Busy || commandsErr != nil || s.usedByProcess(commands, folder, size.dirs),
		})
	}
	return files, measuring, nil
}

// sessionFolders lists the sessions' folders inside AO's worktrees. One is busy
// when any session in it, above it or below it is.
func (s *Service) sessionFolders(ctx context.Context, state *sweepState) ([]sessionFolder, error) {
	list := s.cfg.Workspaces
	if state != nil && s.cfg.SweepWorkspaces != nil {
		list = s.cfg.SweepWorkspaces
	}
	if list == nil {
		return nil, nil
	}
	roots := managedRoots(filepath.Join(s.cfg.DataDir, "worktrees"))
	var err error
	var commands string
	if state != nil {
		commands, err = sweepCommands(ctx)
		if err != nil {
			return nil, err
		}
	}
	workspaces, err := list(ctx)
	if err != nil {
		return nil, err
	}
	var folders []sessionFolder
	var busy, keepPackages []string
	devicesOn := state != nil && Enabled(s.cfg.DataDir)
	byPath := make(map[string]int)
	undated := make(map[domain.SessionID]archiveObservation)
	now := s.cfg.Now().UTC()
	for _, ws := range workspaces {
		if ws.Path == "" || !inside(roots, ws.Path) {
			continue
		}
		ids := identities(ws.Path)
		ws.Path = ids[len(ids)-1]
		if !inside(roots, ws.Path) {
			// A link to a folder elsewhere, which is not Orchestrator's.
			continue
		}
		if state != nil {
			if ws.Ended && ws.EndedAt.IsZero() {
				seen := state.Undated[ws.Session]
				if seen.Generation != ws.Generation || seen.Since.IsZero() {
					seen = archiveObservation{Generation: ws.Generation, Since: now}
				}
				undated[ws.Session] = seen
				ws.EndedAt = seen.Since
			}
			if !ws.eligibleForPackages(now) {
				if devicesOn && !ws.Ended && !ws.LastActive.IsZero() && now.Sub(ws.LastActive) >= staleBuildsAfter {
					keepPackages = append(keepPackages, ids...)
				} else {
					ws.Busy = true
				}
			}
			ws.Busy = ws.Busy || (s.cfg.Mutating != nil && s.cfg.Mutating(ws.Session)) ||
				slices.ContainsFunc(ids, func(path string) bool { return mentionsWorkspace(commands, path) })
		}
		if ws.Busy {
			busy = append(busy, ids...)
		}
		i, found := byPath[ws.Path]
		if !found {
			byPath[ws.Path] = len(folders)
			folders = append(folders, sessionFolder{WorkspaceInfo: ws, sessions: []domain.SessionID{ws.Session}, paths: ids})
			continue
		}
		folders[i].sessions = append(folders[i].sessions, ws.Session)
		folders[i].paths = append(folders[i].paths, ids...)
		if ws.LastActive.After(folders[i].LastActive) {
			folders[i].WorkspaceInfo = ws
		}
	}
	if state != nil {
		state.Undated = undated
	}
	key := func(path string) string {
		if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
			path = strings.ToLower(path)
		}
		return path + string(filepath.Separator)
	}
	for i := range busy {
		busy[i] = key(busy[i])
	}
	for i := range keepPackages {
		keepPackages[i] = key(keepPackages[i])
	}
	overlaps := func(paths, protected []string) bool {
		return slices.ContainsFunc(paths, func(path string) bool {
			path = key(path)
			return slices.ContainsFunc(protected, func(other string) bool {
				return strings.HasPrefix(path, other) || strings.HasPrefix(other, path)
			})
		})
	}
	for i := range folders {
		folders[i].Busy = overlaps(folders[i].paths, busy)
		folders[i].nativeOnly = overlaps(folders[i].paths, keepPackages)
	}
	return folders, nil
}

// measureFolders starts measuring the folders whose size is missing or old in
// the background, and reports whether that is under way.
func (s *Service) measureFolders(folders []sessionFolder) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sizes.mu.Lock()
	defer s.sizes.mu.Unlock()
	if s.sizes.measuring {
		return true
	}
	life := s.life
	if life == nil {
		life = context.Background()
	}
	maps.DeleteFunc(s.sizes.byTree, func(tree string, _ folderSize) bool {
		return !slices.ContainsFunc(folders, func(f sessionFolder) bool { return f.Path == tree })
	})
	var due []sessionFolder
	for _, folder := range folders {
		if size, ok := s.sizes.byTree[folder.Path]; !ok || s.cfg.Now().Sub(size.at) >= measureEvery {
			due = append(due, folder)
		}
	}
	if len(due) == 0 || life.Err() != nil {
		return false
	}
	s.sizes.measuring = true
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		s.measure(life, due)
	}()
	return true
}

// measure finds what each folder has to delete, so the rows can be listed,
// and then how much that is.
func (s *Service) measure(ctx context.Context, folders []sessionFolder) {
	defer func() {
		s.sizes.mu.Lock()
		s.sizes.measuring = false
		s.sizes.mu.Unlock()
	}()
	found := map[string][]string{}
	for _, folder := range folders {
		found[folder.Path] = installedDirs(ctx, folder.Path)
	}
	if ctx.Err() != nil {
		return
	}
	s.sizes.mu.Lock()
	if s.sizes.byTree == nil {
		s.sizes.byTree = map[string]folderSize{}
	}
	for tree, dirs := range found {
		size := s.sizes.byTree[tree]
		if len(size.dirs) == 0 {
			size.bytes = -1
		}
		s.sizes.byTree[tree] = folderSize{dirs: dirs, bytes: size.bytes}
	}
	s.sizes.mu.Unlock()
	var group errgroup.Group
	group.SetLimit(measureAtOnce)
	for tree, dirs := range found {
		group.Go(func() error {
			s.measureFolder(ctx, tree, dirs)
			return nil
		})
	}
	_ = group.Wait()
}

func (s *Service) measureFolder(ctx context.Context, tree string, dirs []string) {
	var size folderSize
	for _, dir := range dirs {
		if !deletable(ctx, tree, dir) {
			continue
		}
		bytes, err := diskusage.Dir(ctx, dir)
		if err != nil {
			return
		}
		size.dirs = append(size.dirs, dir)
		size.bytes += bytes
	}
	s.sizes.mu.Lock()
	defer s.sizes.mu.Unlock()
	if size.bytes == 0 {
		size.dirs = nil
	}
	size.at = s.cfg.Now()
	// One deleted while it was being measured stays gone.
	if _, listed := s.sizes.byTree[tree]; listed {
		s.sizes.byTree[tree] = size
	}
}

// installedDirs finds the packages and app build outputs in a worktree.
func installedDirs(ctx context.Context, worktree string) []string {
	dirs := buildOutputDirs(ctx, worktree)
	_ = filepath.WalkDir(worktree, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil || !d.IsDir() || path == worktree {
			return nil //nolint:nilerr // an unreadable folder holds nothing to delete here
		}
		rel, err := filepath.Rel(worktree, path)
		if err != nil || strings.HasPrefix(d.Name(), ".") || slices.Contains(dirs, path) {
			return filepath.SkipDir
		}
		if d.Name() == "node_modules" || d.Name() == "Pods" {
			dirs = append(dirs, path)
			return filepath.SkipDir
		}
		if strings.Count(rel, string(filepath.Separator))+1 >= buildOutputSearchDepth {
			return filepath.SkipDir
		}
		return nil
	})
	return dirs
}

// usedByProcess reports whether a process runs from one of the folder's dirs,
// or an install or a build changed one just now.
func (s *Service) usedByProcess(commands string, folder sessionFolder, dirs []string) bool {
	return slices.ContainsFunc(dirs, func(dir string) bool {
		if slices.ContainsFunc(folder.paths, func(path string) bool {
			return strings.Contains(commands, path+strings.TrimPrefix(dir, folder.Path))
		}) {
			return true
		}
		info, err := os.Stat(dir)
		return err == nil && s.cfg.Now().Sub(info.ModTime()) < writingFor
	})
}

// deleteSessionFiles deletes the packages and builds in the session's folder
// that git ignores entirely and that hold no repository. It moves each folder
// aside before deleting it, so none is left half deleted, and stops when one
// cannot be moved.
func (s *Service) deleteSessionFiles(ctx context.Context, id domain.SessionID) error {
	return s.deleteFolderFiles(ctx, sessionFolder{WorkspaceInfo: WorkspaceInfo{Session: id}}, nil, nil)
}

func (s *Service) deleteFolderFiles(ctx context.Context, target sessionFolder, state *sweepState, swept *StorageSweep) error {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	folder := target
	var err error
	if state == nil {
		folder, err = s.freeFolder(ctx, target, nil, nil)
		if err != nil {
			return err
		}
	}
	candidates := installedDirs
	if folder.nativeOnly {
		candidates = buildOutputDirs
	}
	dirs := slices.DeleteFunc(candidates(ctx, folder.Path), func(dir string) bool { return !deletable(ctx, folder.Path, dir) })
	// An install or a build may write deep inside without its folder changing.
	recent := s.cfg.Now().Add(-writingFor)
	if state != nil {
		recent = s.cfg.Now().Add(-staleBuildsAfter)
	}
	quiet := func(dir string) error {
		if written := writtenSince(ctx, dir, recent); ctx.Err() != nil {
			return ctx.Err()
		} else if written {
			return errFilesInUse
		}
		return nil
	}
	for _, dir := range dirs {
		if err := quiet(dir); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if state == nil {
		s.emptySweptDirs()
	}
	type movedFolder struct{ dir, aside string }
	var moved []movedFolder
	for _, dir := range dirs {
		if _, err = s.freeFolder(ctx, folder, dirs, state); err != nil {
			break
		}
		// Git state and deep files can change during process and session inspection.
		if !deletable(ctx, folder.Path, dir) {
			if err = ctx.Err(); err != nil {
				break
			}
			continue
		}
		if err = quiet(dir); err != nil {
			break
		}
		if !removable(folder.Path, dir) || ctx.Err() != nil {
			err = errFilesInUse
			break
		}
		aside, moveErr := s.moveAside(dir)
		if moveErr != nil {
			err = apierr.Unavailable(codeStorageFailed, "Some packages or builds could not be deleted: "+moveErr.Error())
			break
		}
		moved = append(moved, movedFolder{dir, aside})
	}
	for _, move := range moved {
		var size int64
		if swept != nil {
			size, _ = diskusage.Dir(ctx, filepath.Join(move.aside, "x"))
		}
		if stays := os.RemoveAll(move.aside); stays != nil {
			if err == nil {
				err = apierr.Unavailable(codeStorageFailed, "Some packages or builds could not be deleted: "+stays.Error())
			}
		} else if swept != nil {
			swept.SessionFiles += size
			swept.Removed = append(swept.Removed, move.dir)
		}
	}
	for _, dir := range s.sweptDirs() {
		_ = os.Remove(dir)
	}
	s.sizes.mu.Lock()
	defer s.sizes.mu.Unlock()
	if err == nil {
		delete(s.sizes.byTree, folder.Path)
	} else if size, ok := s.sizes.byTree[folder.Path]; ok && len(moved) > 0 {
		// Part of it is gone: measure it again.
		size.at = time.Time{}
		s.sizes.byTree[folder.Path] = size
	}
	return err
}

// freeFolder is the session's folder, once nothing works in it or runs from
// dirs. What cannot be told counts as in use.
func (s *Service) freeFolder(ctx context.Context, target sessionFolder, dirs []string, state *sweepState) (sessionFolder, error) {
	commands, err := runningCommands(ctx)
	if err != nil {
		return sessionFolder{}, apierr.Conflict(codeStorageInUse, "Could not tell whether something is running from this session's packages.", nil)
	}
	folders, err := s.sessionFolders(ctx, state)
	if err != nil {
		return sessionFolder{}, apierr.Unavailable(codeStorageFailed, "The sessions could not be read: "+err.Error())
	}
	i := slices.IndexFunc(folders, func(f sessionFolder) bool { return slices.Contains(f.sessions, target.Session) })
	if i < 0 {
		return sessionFolder{}, apierr.NotFound(codeStorageNotFound, "This session has no folder to clean up.")
	}
	if target.Path != "" && folders[i].Path != target.Path {
		return sessionFolder{}, errFilesInUse
	}
	if state != nil && (folders[i].Session != target.Session || folders[i].Ended != target.Ended || folders[i].Generation != target.Generation || folders[i].nativeOnly != target.nativeOnly) {
		return sessionFolder{}, errFilesInUse
	}
	if folders[i].Busy {
		return sessionFolder{}, apierr.Conflict(codeStorageInUse, "An agent is working in this session.", nil)
	}
	if s.usedByProcess(commands, folders[i], dirs) {
		return sessionFolder{}, errFilesInUse
	}
	return folders[i], nil
}

// moveAside moves a folder into a new one in one of sweptDirs in one step, and
// returns that.
func (s *Service) moveAside(dir string) (aside string, err error) {
	for _, swept := range s.sweptDirs() {
		if aside, err = moveInto(swept, dir); err == nil {
			return aside, nil
		}
	}
	return "", errors.Errorf("move %s: %w", filepath.Base(dir), err)
}

func moveInto(swept, dir string) (string, error) {
	if err := os.MkdirAll(swept, 0o700); err != nil {
		return "", err
	}
	aside, err := os.MkdirTemp(swept, "folder-")
	if err != nil {
		return "", err
	}
	if err := renameDir(dir, filepath.Join(aside, "x")); err != nil {
		_ = os.Remove(aside)
		return "", err
	}
	return aside, nil
}
