package preview

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	reloadSettle  = 100 * time.Millisecond
	rebuildWait   = 10 * time.Minute
	writeAttempts = 10
	maxPageFiles  = 4096
)

type previewSessions interface {
	GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error)
	SetPreview(ctx context.Context, id domain.SessionID, previewURL string) (domain.Session, error)
}

// Reloader reloads a session's open file preview once a file its page loaded changes. The reload starts the next watch.
type Reloader struct {
	ctx         context.Context
	sessions    previewSessions
	logger      *slog.Logger
	rebuildWait time.Duration

	mu    sync.Mutex
	pages map[domain.SessionID]*previewPage
	group sync.WaitGroup
}

type previewPage struct {
	url      string
	file     string
	revision int64
	files    map[string]struct{}
	watcher  *fsnotify.Watcher
}

// NewReloader returns a Reloader. Bind its sessions before the first page loads.
func NewReloader(ctx context.Context, logger *slog.Logger) *Reloader {
	return &Reloader{ctx: ctx, logger: logger, rebuildWait: rebuildWait, pages: map[domain.SessionID]*previewPage{}}
}

// Bind sets the service that stores previews.
func (r *Reloader) Bind(sessions previewSessions) { r.sessions = sessions }

// Loaded records a workspace file the session's preview requested, found or not. A document starts a new page.
func (r *Reloader) Loaded(rec domain.SessionRecord, previewURL, asset string, document bool) {
	clean, ok := CleanWorkspacePath(asset)
	if !ok {
		return
	}
	id, root := rec.ID, rec.Metadata.WorkspacePath
	file := filepath.Join(root, filepath.FromSlash(clean))
	workspace, err := os.OpenRoot(root)
	if err != nil {
		return
	}
	defer func() { _ = workspace.Close() }()
	r.mu.Lock()
	defer r.mu.Unlock()
	page := r.pages[id]
	if document {
		if info, err := workspace.Stat(filepath.FromSlash(clean)); err != nil || !info.Mode().IsRegular() {
			return
		}
		watcher, err := fsnotify.NewWatcher()
		if err != nil {
			r.logger.Warn("preview reload: cannot watch page", "session", id, "err", err)
			return
		}
		if page != nil {
			_ = page.watcher.Close()
		}
		page = &previewPage{url: previewURL, file: file, revision: rec.Metadata.PreviewRevision, files: map[string]struct{}{}, watcher: watcher}
		r.pages[id] = page
		r.group.Go(func() { r.reloadAfterChange(id, page) })
	}
	if page == nil || len(page.files) >= maxPageFiles {
		return
	}
	watched := []string{file}
	if target, linked := linkTarget(root, file); linked {
		watched = append(watched, target)
	}
	for _, name := range watched {
		page.files[name] = struct{}{}
		dir := filepath.Dir(name)
		for dir != root && !isDirectory(workspace, root, dir) {
			dir = filepath.Dir(dir)
		}
		if err := page.watcher.Add(dir); err != nil && !errors.Is(err, fsnotify.ErrClosed) {
			r.logger.Warn("preview reload: cannot watch folder", "session", id, "folder", dir, "err", err)
		}
	}
}

// StopSession ends the watch on a session's page.
func (r *Reloader) StopSession(id domain.SessionID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if page := r.pages[id]; page != nil {
		_ = page.watcher.Close()
		delete(r.pages, id)
	}
}

// Wait returns once every watch has ended after ctx is cancelled.
func (r *Reloader) Wait() { r.group.Wait() }

// Restore points saved file previews at this daemon's address and clears those whose file is gone.
func (r *Reloader) Restore(ctx context.Context, baseURL string, sessions []domain.SessionRecord) {
	for _, rec := range sessions {
		entry, ok := StoredWorkspaceEntry(rec.Metadata.PreviewURL, rec.ID)
		if rec.IsTerminated || !ok {
			continue
		}
		target := ""
		if _, exists := EntryAtPath(rec.Metadata.WorkspacePath, entry); exists {
			var err error
			if target, err = FileURL(baseURL, rec.ID, entry); err != nil {
				r.logger.Error("preview reload: cannot build preview URL", "session", rec.ID, "err", err)
				continue
			}
		}
		if target != rec.Metadata.PreviewURL {
			if _, err := r.sessions.SetPreview(ctx, rec.ID, target); err != nil {
				r.logger.Error("preview reload: restore preview", "session", rec.ID, "err", err)
			}
		}
	}
}

func (r *Reloader) reloadAfterChange(id domain.SessionID, page *previewPage) {
	defer r.forget(id, page)
	changed := r.waitForChange(page)
	_ = page.watcher.Close()
	if !changed {
		return
	}
	started, failures := time.Now(), 0
	for {
		select {
		case <-r.ctx.Done():
			return
		case <-time.After(reloadSettle):
		}
		if !r.current(id, page) {
			return
		}
		target := page.url
		if _, err := os.Stat(page.file); err != nil {
			if time.Since(started) < r.rebuildWait {
				continue
			}
			target = ""
		}
		err := r.reload(id, page, target)
		if err == nil {
			return
		}
		failures++
		if failures == writeAttempts {
			r.logger.Error("preview reload: set preview", "session", id, "err", err)
			return
		}
	}
}

// reload leaves a preview chosen since the page loaded alone.
func (r *Reloader) reload(id domain.SessionID, page *previewPage, target string) error {
	rec, err := r.sessions.GetRecord(r.ctx, id)
	if err != nil {
		return err
	}
	if rec.IsTerminated || rec.Metadata.PreviewRevision != page.revision {
		return nil
	}
	if _, ok := StoredWorkspaceEntry(rec.Metadata.PreviewURL, id); !ok {
		return nil
	}
	_, err = r.sessions.SetPreview(r.ctx, id, target)
	return err
}

func (r *Reloader) current(id domain.SessionID, page *previewPage) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pages[id] == page
}

func (r *Reloader) forget(id domain.SessionID, page *previewPage) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pages[id] == page {
		delete(r.pages, id)
	}
}

func (r *Reloader) waitForChange(page *previewPage) bool {
	for {
		select {
		case <-r.ctx.Done():
			return false
		case event, open := <-page.watcher.Events:
			if !open {
				return false
			}
			if r.changesPage(page, event) {
				return true
			}
		case err, open := <-page.watcher.Errors:
			if !open {
				return false
			}
			r.logger.Warn("preview reload: file watch", "err", err)
		}
	}
}

func (r *Reloader) changesPage(page *previewPage, event fsnotify.Event) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	moved := event.Has(fsnotify.Create) || event.Has(fsnotify.Remove) || event.Has(fsnotify.Rename)
	for file := range page.files {
		if file == event.Name && (moved || event.Has(fsnotify.Write)) {
			return true
		}
		// kqueue reports a write to a folder for any change inside it, even through a symlink.
		if moved && strings.HasPrefix(file, event.Name+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// linkTarget returns the file inside root that a symlinked file leads to.
func linkTarget(root, file string) (string, bool) {
	realRoot, rootErr := filepath.EvalSymlinks(root)
	realFile, fileErr := filepath.EvalSymlinks(file)
	if rootErr != nil || fileErr != nil {
		return "", false
	}
	rel, err := filepath.Rel(realRoot, realFile)
	if err != nil || !filepath.IsLocal(rel) {
		return "", false
	}
	target := filepath.Join(root, rel)
	return target, target != file
}

// isDirectory is false for a folder whose symlinks lead outside workspace.
func isDirectory(workspace *os.Root, root, dir string) bool {
	rel, err := filepath.Rel(root, dir)
	if err != nil {
		return false
	}
	info, err := workspace.Stat(rel)
	return err == nil && info.IsDir()
}
