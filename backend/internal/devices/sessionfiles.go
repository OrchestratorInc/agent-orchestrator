package devices

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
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

// folderSize is what one session folder had to delete when last measured.
type folderSize struct {
	dirs  []string
	bytes int64
}

// folderSizes keeps the sizes of session folders, by folder.
type folderSizes struct {
	mu        sync.Mutex
	byTree    map[string]folderSize
	at        time.Time
	measuring bool
}

// sessionFolder is one folder on disk and the session last active in it. Two
// sessions can share one, as an ended orchestrator and its replacement do.
type sessionFolder struct {
	WorkspaceInfo
	sessions []domain.SessionID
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
	out, err := process.CommandContext(ctx, "ps", "-axww", "-o", "args=").Output()
	return string(out), err
}

// sessionFiles lists the session folders with something to delete, and whether
// they are still being measured, which it starts when the sizes are missing or
// old.
func (s *Service) sessionFiles(ctx context.Context) (files []SessionFiles, measuring bool, err error) {
	folders, err := s.sessionFolders(ctx)
	if err != nil {
		return nil, false, err
	}
	measuring = s.measureFolders(folders)
	commands, commandsErr := runningCommands(ctx)
	s.sizes.mu.Lock()
	defer s.sizes.mu.Unlock()
	for _, folder := range folders {
		size, ok := s.sizes.byTree[folder.Path]
		if !ok {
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
func (s *Service) sessionFolders(ctx context.Context) ([]sessionFolder, error) {
	if s.cfg.Workspaces == nil {
		return nil, nil
	}
	roots := managedRoots(filepath.Join(s.cfg.DataDir, "worktrees"))
	workspaces, err := s.cfg.Workspaces(ctx)
	if err != nil {
		return nil, err
	}
	var folders []sessionFolder
	var busy []string
	for _, ws := range workspaces {
		if ws.Path == "" || !inside(roots, ws.Path) {
			continue
		}
		ids := identities(ws.Path)
		ws.Path = ids[len(ids)-1]
		if ws.Busy {
			busy = append(busy, ws.Path)
		}
		i := slices.IndexFunc(folders, func(f sessionFolder) bool { return f.Path == ws.Path })
		if i < 0 {
			folders = append(folders, sessionFolder{WorkspaceInfo: ws, sessions: []domain.SessionID{ws.Session}, paths: ids})
			continue
		}
		folders[i].sessions = append(folders[i].sessions, ws.Session)
		folders[i].paths = append(folders[i].paths, ids...)
		if ws.LastActive.After(folders[i].LastActive) {
			folders[i].WorkspaceInfo = ws
		}
	}
	for i := range folders {
		path := []string{folders[i].Path}
		folders[i].Busy = insideAny(busy, path) || insideAny(path, busy)
	}
	return folders, nil
}

// measureFolders starts measuring in the background when the sizes are missing
// or old, and reports whether that is under way.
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
	fresh := !s.sizes.at.IsZero() && s.cfg.Now().Sub(s.sizes.at) < measureEvery
	if fresh || len(folders) == 0 || life.Err() != nil {
		return false
	}
	s.sizes.measuring = true
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		s.measure(life, folders)
	}()
	return true
}

// measure finds what each folder has to delete, so the rows can be listed,
// and then how much that is.
func (s *Service) measure(ctx context.Context, folders []sessionFolder) {
	defer func() {
		s.sizes.mu.Lock()
		s.sizes.measuring, s.sizes.at = false, s.cfg.Now()
		s.sizes.mu.Unlock()
	}()
	found := map[string][]string{}
	for _, folder := range folders {
		if dirs := installedDirs(folder.Path); len(dirs) > 0 {
			found[folder.Path] = dirs
		}
	}
	s.sizes.mu.Lock()
	before := s.sizes.byTree
	s.sizes.byTree = map[string]folderSize{}
	for tree, dirs := range found {
		size, ok := before[tree]
		if !ok {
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
		if !removable(tree, dir) || holdsWork(ctx, tree, dir) {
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
		delete(s.sizes.byTree, tree)
		return
	}
	// One deleted while it was being measured stays gone.
	if _, listed := s.sizes.byTree[tree]; listed {
		s.sizes.byTree[tree] = size
	}
}

// installedDirs finds the packages and app build outputs in a worktree.
func installedDirs(worktree string) []string {
	dirs := buildOutputDirs(worktree)
	_ = filepath.WalkDir(worktree, func(path string, d fs.DirEntry, err error) error {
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
// that git ignores entirely. It moves each folder aside before deleting it, so
// none is left half deleted, and stops when one cannot be moved.
func (s *Service) deleteSessionFiles(ctx context.Context, id domain.SessionID) error {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	folder, err := s.freeFolder(ctx, id, nil)
	if err != nil {
		return err
	}
	dirs := slices.DeleteFunc(installedDirs(folder.Path), func(dir string) bool {
		return !removable(folder.Path, dir) || holdsWork(ctx, folder.Path, dir)
	})
	s.emptySweptDir()
	defer s.emptySweptDir()
	for _, dir := range dirs {
		if _, err := s.freeFolder(ctx, id, dirs); err != nil {
			return err
		}
		if err := s.moveAside(dir); err != nil {
			return apierr.Unavailable(codeStorageFailed, "Some packages or builds could not be deleted: "+err.Error())
		}
	}
	s.sizes.mu.Lock()
	delete(s.sizes.byTree, folder.Path)
	s.sizes.mu.Unlock()
	return nil
}

// freeFolder is the session's folder, once nothing works in it or runs from
// dirs. What cannot be told counts as in use.
func (s *Service) freeFolder(ctx context.Context, id domain.SessionID, dirs []string) (sessionFolder, error) {
	folders, err := s.sessionFolders(ctx)
	if err != nil {
		return sessionFolder{}, apierr.Unavailable(codeStorageFailed, "The sessions could not be read: "+err.Error())
	}
	i := slices.IndexFunc(folders, func(f sessionFolder) bool { return slices.Contains(f.sessions, id) })
	if i < 0 {
		return sessionFolder{}, apierr.NotFound(codeStorageNotFound, "This session has no folder to clean up.")
	}
	if folders[i].Busy {
		return sessionFolder{}, apierr.Conflict(codeStorageInUse, "An agent is working in this session.", nil)
	}
	commands, err := runningCommands(ctx)
	if err != nil {
		return sessionFolder{}, apierr.Conflict(codeStorageInUse, "Could not tell whether something is running from this session's packages.", nil)
	}
	if s.usedByProcess(commands, folders[i], dirs) {
		return sessionFolder{}, apierr.Conflict(codeStorageInUse, "Something is running from this session's packages, or they are being installed.", nil)
	}
	return folders[i], nil
}

// moveAside moves a folder into sweptDir in one step.
func (s *Service) moveAside(dir string) error {
	if err := os.MkdirAll(s.sweptDir(), 0o700); err != nil {
		return err
	}
	aside, err := os.MkdirTemp(s.sweptDir(), "folder-")
	if err != nil {
		return err
	}
	if err := renameDir(dir, filepath.Join(aside, "x")); err != nil {
		return errors.Errorf("move %s: %w", filepath.Base(dir), err)
	}
	return nil
}
