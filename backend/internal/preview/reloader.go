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
	rebuildWait   = time.Minute
	maxPageFiles  = 256
	changesOfNote = fsnotify.Create | fsnotify.Write | fsnotify.Remove | fsnotify.Rename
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
	url     string
	file    string
	files   map[string]struct{}
	watcher *fsnotify.Watcher
}

// NewReloader returns a Reloader. Bind its sessions before the first page loads.
func NewReloader(ctx context.Context, logger *slog.Logger) *Reloader {
	return &Reloader{ctx: ctx, logger: logger, rebuildWait: rebuildWait, pages: map[domain.SessionID]*previewPage{}}
}

// Bind sets the service that stores previews.
func (r *Reloader) Bind(sessions previewSessions) { r.sessions = sessions }

// Loaded records a workspace file the session's preview requested, found or not. A document starts a new page.
func (r *Reloader) Loaded(id domain.SessionID, previewURL, root, asset string, document bool) {
	clean, ok := CleanWorkspacePath(asset)
	if !ok {
		return
	}
	file := filepath.Join(root, filepath.FromSlash(clean))
	r.mu.Lock()
	defer r.mu.Unlock()
	page := r.pages[id]
	if document {
		if _, err := os.Stat(file); err != nil {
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
		page = &previewPage{url: previewURL, file: file, files: map[string]struct{}{}, watcher: watcher}
		r.pages[id] = page
		r.group.Go(func() { r.reloadAfterChange(id, page) })
	}
	if page == nil || len(page.files) >= maxPageFiles {
		return
	}
	page.files[file] = struct{}{}
	dir := filepath.Dir(file)
	for dir != root && !isDirectory(dir) {
		dir = filepath.Dir(dir)
	}
	if err := page.watcher.Add(dir); err != nil && !errors.Is(err, fsnotify.ErrClosed) {
		r.logger.Warn("preview reload: cannot watch folder", "session", id, "folder", dir, "err", err)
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
func (r *Reloader) Restore(baseURL string, sessions []domain.SessionRecord) {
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
			r.setPreview(rec.ID, target)
		}
	}
}

func (r *Reloader) reloadAfterChange(id domain.SessionID, page *previewPage) {
	changed := r.waitForChange(page)
	_ = page.watcher.Close()
	if !changed {
		return
	}
	target := page.url
	for started := time.Now(); ; {
		select {
		case <-r.ctx.Done():
			return
		case <-time.After(reloadSettle):
		}
		if _, err := os.Stat(page.file); err == nil {
			break
		}
		if time.Since(started) > r.rebuildWait {
			target = ""
			break
		}
	}
	r.mu.Lock()
	current := r.pages[id] == page
	if current {
		delete(r.pages, id)
	}
	r.mu.Unlock()
	if !current {
		return
	}
	rec, err := r.sessions.GetRecord(r.ctx, id)
	if err != nil || rec.IsTerminated {
		return
	}
	if _, ok := StoredWorkspaceEntry(rec.Metadata.PreviewURL, id); ok {
		r.setPreview(id, target)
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
			if event.Op&changesOfNote != 0 && r.pageLoaded(page, event.Name) {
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

func (r *Reloader) pageLoaded(page *previewPage, changed string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for file := range page.files {
		if file == changed || strings.HasPrefix(file, changed+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func (r *Reloader) setPreview(id domain.SessionID, target string) {
	if _, err := r.sessions.SetPreview(r.ctx, id, target); err != nil {
		r.logger.Error("preview reload: set preview", "session", id, "err", err)
	}
}

func isDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
