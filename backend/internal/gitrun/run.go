// Package gitrun runs git so that it always ends, with the helpers it started.
package gitrun

import (
	"bytes"
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// ErrStalled reports a command ended because its remote stayed silent.
var ErrStalled = errors.New("the remote stopped answering")

// How long EndSilent allows silence. Tests shorten them.
var (
	StallLimit = time.Minute
	// SettleLimit applies before git's first progress, as it reads the whole ref list without a word, and once the
	// data has arrived: resolving a delta, checking commits or a remote hook can write nothing.
	SettleLimit = 5 * time.Minute
)

const stopGrace = 2 * time.Second

// Command is one git command.
type Command struct {
	Args  []string
	Env   []string
	Stdin io.Reader
	// EndSilent ends the command with ErrStalled when it goes quiet; pass --progress too.
	EndSilent bool
	// Folder is where the command writes: while it grows, the command is not silent.
	Folder string
	// OnProgress must return at once.
	OnProgress func(Progress)
	// Sizes has OnProgress hear of every new size too: the percent counts objects, so one large file leaves it still.
	Sizes bool
}

// Run runs c. The stderr it returns has no progress lines, but can hold a URL with credentials.
func Run(ctx context.Context, c Command) (stdout, stderr string, err error) {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	cmd := aoprocess.CommandContext(ctx, "git", c.Args...)
	cmd.Env = append(append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never", "LC_ALL=C"), c.Env...)
	cmd.Stdin = c.Stdin
	aoprocess.ConfigureTreeTermination(cmd, stopGrace)
	cmd.WaitDelay = time.Second

	watch := &watcher{last: time.Now(), size: -1, stall: StallLimit, settle: SettleLimit, patient: true}
	var out bytes.Buffer
	lines := progressWriter{sizes: c.Sizes, report: func(p Progress) {
		watch.patient = p.settled()
		if c.OnProgress != nil {
			c.OnProgress(p)
		}
	}}
	cmd.Stdout, cmd.Stderr = watch.writer(&out), watch.writer(&lines)
	if c.EndSilent {
		go watch.run(ctx, c.Folder, func() { stop(ErrStalled) })
	}
	err = cmd.Run()
	switch {
	case cmd.ProcessState != nil && cmd.ProcessState.Success():
		// Not even when a helper that outlives git still holds its output open.
		err = nil
	case ctx.Err() != nil:
		err = errors.Errorf("%w: %w", context.Cause(ctx), err)
	}
	watch.mu.Lock()
	defer watch.mu.Unlock()
	return out.String(), lines.String(), err
}

type watcher struct {
	stall, settle time.Duration

	mu      sync.Mutex
	last    time.Time
	patient bool  // settle applies, not stall
	size    int64 // of the folder while it is quiet, -1 until measured
}

func (w *watcher) writer(to io.Writer) io.Writer { return watchedWriter{w, to} }

type watchedWriter struct {
	watch *watcher
	to    io.Writer
}

func (w watchedWriter) Write(p []byte) (int, error) {
	w.watch.mu.Lock()
	defer w.watch.mu.Unlock()
	w.watch.last, w.watch.size = time.Now(), -1
	return w.to.Write(p)
}

func (w *watcher) run(ctx context.Context, folder string, stalled func()) {
	tick := time.NewTicker(w.stall / 4)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if w.stalled(folder) {
				stalled()
				return
			}
		}
	}
}

func (w *watcher) stalled(folder string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	quiet := time.Since(w.last)
	if folder != "" && quiet >= w.stall/4 {
		before := w.size
		w.size = folderSize(folder)
		if before >= 0 && w.size != before {
			w.last = time.Now()
			return false
		}
	}
	if w.patient {
		return quiet >= w.settle
	}
	return quiet >= w.stall
}

func folderSize(folder string) int64 {
	var size int64
	_ = filepath.WalkDir(folder, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // Git replaces files while it works; one that is gone counts as nothing.
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			size += info.Size()
		}
		return nil
	})
	return size
}
