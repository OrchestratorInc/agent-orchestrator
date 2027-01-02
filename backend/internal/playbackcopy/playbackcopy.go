// Package playbackcopy keeps, beside a session's artifacts, a copy of each
// video that plays better than the file the agent saved.
package playbackcopy

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"

	previewutil "github.com/OrchestratorInc/agent-orchestrator/backend/internal/preview"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/videocopy"
)

const (
	edgeBytes = 64 << 10
	maxStarts = 3
)

// Name is where a video's copy belongs in its artifact directory. Another
// video, or the same file changed, gets another name.
func Name(file *os.File) (string, error) {
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	sum := sha256.New()
	_, _ = fmt.Fprintln(sum, info.Size(), info.ModTime().UnixNano())
	for _, from := range []int64{0, max(0, info.Size()-edgeBytes)} {
		if _, err := io.Copy(sum, io.NewSectionReader(file, from, edgeBytes)); err != nil {
			return "", err
		}
	}
	return filepath.Join(sessionartifacts.VersionsDir, "playback", fmt.Sprintf("%x.mp4", sum.Sum(nil)[:16])), nil
}

// Maker makes copies in the background, one at a time.
type Maker struct {
	ctx     context.Context
	dataDir string
	logger  *slog.Logger
	slot    sync.Mutex

	mu      sync.Mutex
	enabled func(context.Context) bool
	working string
	cancel  context.CancelFunc
	stopped chan struct{}
}

// New returns a Maker whose work ends with ctx. It makes no copies until Start.
func New(ctx context.Context, dataDir string, logger *slog.Logger) *Maker {
	return &Maker{ctx: ctx, dataDir: dataDir, logger: logger}
}

// Start supplies the Artifacts v2 switch and, while that is on, continues what
// an earlier daemon left unfinished.
func (m *Maker) Start(enabled func(context.Context) bool) {
	m.mu.Lock()
	m.enabled = enabled
	m.mu.Unlock()
	if !m.Enabled(m.ctx) {
		return
	}
	left, _ := filepath.Glob(filepath.Join(sessionartifacts.Dir(m.dataDir, "*"), sessionartifacts.VersionsDir, "playback", "*.todo"))
	for _, todo := range left {
		go m.work(filepath.Dir(filepath.Dir(filepath.Dir(todo))), todo)
	}
}

// Enabled is whether videos get copies and play from them.
func (m *Maker) Enabled(ctx context.Context) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	enabled := m.enabled
	m.mu.Unlock()
	return enabled != nil && enabled(ctx)
}

// Cancel ends the copy being made, for when the switch goes off. Those queued
// behind it then find it off.
func (m *Maker) Cancel() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
	}
}

// Add queues the videos among paths, which are relative to the artifact
// directory dir. Without ffmpeg there is nothing to do: the videos play as they are.
func (m *Maker) Add(dir string, paths []string) {
	if m == nil || !m.Enabled(m.ctx) {
		return
	}
	if _, ok := videocopy.Find(); !ok {
		return
	}
	for _, path := range paths {
		if !videocopy.IsVideo(path) {
			continue
		}
		if err := m.add(dir, path); err != nil {
			m.logger.Warn("video copy not queued", "err", err)
		}
	}
}

func (m *Maker) add(dir, path string) error {
	name, err := nameAt(dir, path)
	if err != nil {
		return err
	}
	copied := filepath.Join(dir, name)
	if _, err := os.Stat(copied); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(copied), 0o700); err != nil {
		return err
	}
	todo := strings.TrimSuffix(copied, ".mp4") + ".todo"
	if err := os.WriteFile(todo, []byte(path+"\n"), 0o600); err != nil {
		return err
	}
	go m.work(dir, todo)
	return nil
}

func nameAt(dir, path string) (string, error) {
	file, _, _, err := previewutil.OpenWorkspaceFile(dir, path)
	if err != nil {
		return "", err
	}
	defer func() { _ = file.Close() }()
	return Name(file)
}

// work makes the copy todo asks for: the video's path, then a mark for each
// time a daemon started on it, so one that brings the daemon down is given up.
func (m *Maker) work(dir, todo string) {
	m.slot.Lock()
	defer m.slot.Unlock()
	ctx, done := m.begin(dir)
	defer done()
	asked, err := os.ReadFile(todo)
	if err != nil || ctx.Err() != nil {
		return
	}
	path, starts, _ := strings.Cut(string(asked), "\n")
	copied := strings.TrimSuffix(todo, ".todo") + ".mp4"
	if name, err := nameAt(dir, path); m.Enabled(ctx) && err == nil && len(starts) < maxStarts && filepath.Join(dir, name) == copied {
		if tools, ok := videocopy.Find(); ok && os.WriteFile(todo, append(asked, '.'), 0o600) == nil {
			if _, err := tools.Make(ctx, filepath.Join(dir, filepath.FromSlash(path)), copied); err != nil {
				m.logger.Warn("video copy failed; the original plays", "err", err)
			}
		}
	}
	if m.ctx.Err() == nil {
		_ = os.Remove(todo)
	}
}

func (m *Maker) begin(dir string) (context.Context, func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ctx, cancel := context.WithCancel(m.ctx)
	stopped := make(chan struct{})
	m.working, m.cancel, m.stopped = dir, cancel, stopped
	return ctx, func() {
		cancel()
		close(stopped)
	}
}

// Stop ends the work in an artifact directory about to be deleted: Windows
// can't delete a file ffmpeg has open.
func (m *Maker) Stop(dir string) {
	if m == nil {
		return
	}
	if root, err := os.OpenRoot(dir); err == nil {
		left, _ := fs.Glob(root.FS(), sessionartifacts.VersionsDir+"/playback/*.todo")
		for _, todo := range left {
			_ = root.Remove(filepath.FromSlash(todo))
		}
		_ = root.Close()
	}
	m.mu.Lock()
	working, cancel, stopped := m.working, m.cancel, m.stopped
	m.mu.Unlock()
	if working == dir && cancel != nil {
		cancel()
		<-stopped
	}
}

// Delete removes the copy of a video about to be deleted.
func (m *Maker) Delete(dir, path string) {
	if m == nil || !videocopy.IsVideo(path) {
		return
	}
	name, err := nameAt(dir, path)
	if err != nil {
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	if root.Remove(strings.TrimSuffix(name, ".mp4")+".todo") == nil {
		m.Stop(dir)
	}
	_ = root.Remove(name)
}
