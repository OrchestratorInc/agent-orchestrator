package bot

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// deleteRetries are the waits before each attempt of a background bot delete.
// Delete ends every session and waits for each one's teardown, so an attempt
// can take minutes; a failed one is tried again after a while.
var deleteRetries = []time.Duration{0, 10 * time.Second, time.Minute, 5 * time.Minute}

// Deletes serves the bot API with deletes that return at once. Delete marks
// the bot as deleting and runs Service.Delete in the background: the bot drops
// out of List straight away and can no longer be read or edited, while its
// sessions are ended and its folder removed. The mark is kept as a file, so a
// delete the daemon was running when it stopped carries on when it starts
// again. If every attempt fails the mark is dropped and the bot shows again,
// so the user can retry.
type Deletes struct {
	svc     *Service
	dir     string
	ctx     context.Context
	logger  *slog.Logger
	retries []time.Duration

	mu       sync.Mutex
	deleting map[domain.BotID]bool
	running  sync.WaitGroup
}

// NewDeletes wraps svc. dir holds one empty file per bot being deleted; ctx
// is the daemon's, and its end pauses deletes until the next start. Deletes
// left from an earlier run start again here.
func NewDeletes(ctx context.Context, svc *Service, dir string, logger *slog.Logger) (*Deletes, error) {
	if logger == nil {
		logger = slog.Default()
	}
	d := &Deletes{svc: svc, dir: dir, ctx: ctx, logger: logger, retries: deleteRetries, deleting: map[domain.BotID]bool{}}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read bot deletes: %w", err)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		id := domain.BotID(entry.Name())
		d.logger.Info("bot delete: resuming", "bot", id)
		d.start(id)
	}
	return d, nil
}

// Delete marks the bot as deleting and ends its sessions and removes its
// folder in the background. Deleting a bot that is already being deleted
// does nothing.
func (d *Deletes) Delete(ctx context.Context, id domain.BotID) error {
	if d.isDeleting(id) {
		return nil
	}
	if _, err := d.svc.Get(ctx, id); err != nil {
		return err
	}
	path, err := d.markerPath(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return fmt.Errorf("record bot delete: %w", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		return fmt.Errorf("record bot delete: %w", err)
	}
	d.start(id)
	return nil
}

func (d *Deletes) start(id domain.BotID) {
	d.mu.Lock()
	if d.deleting[id] {
		d.mu.Unlock()
		return
	}
	d.deleting[id] = true
	d.mu.Unlock()
	d.running.Add(1)
	go func() {
		defer d.running.Done()
		d.run(id)
	}()
}

func (d *Deletes) run(id domain.BotID) {
	for attempt, wait := range d.retries {
		if wait > 0 {
			select {
			case <-d.ctx.Done():
				// The mark stays; the next start carries on.
				return
			case <-time.After(wait):
			}
		}
		started := time.Now()
		err := d.svc.Delete(d.ctx, id)
		if err == nil || errors.Is(err, domain.ErrBotNotFound) {
			d.logger.Info("bot delete: done", "bot", id, "took", time.Since(started))
			d.finish(id)
			return
		}
		if d.ctx.Err() != nil {
			return
		}
		d.logger.Warn("bot delete: attempt failed", "bot", id, "attempt", attempt+1, "error", err)
	}
	d.logger.Error("bot delete: gave up; the bot shows again so the delete can be retried", "bot", id)
	d.finish(id)
}

// finish drops the mark, whether the bot is gone or shows again.
func (d *Deletes) finish(id domain.BotID) {
	if path, err := d.markerPath(id); err == nil {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			d.logger.Warn("bot delete: clear mark", "bot", id, "error", err)
		}
	}
	d.mu.Lock()
	delete(d.deleting, id)
	d.mu.Unlock()
}

func (d *Deletes) markerPath(id domain.BotID) (string, error) {
	name := string(id)
	if name == "" || name != filepath.Base(name) || name == "." || name == ".." {
		return "", fmt.Errorf("%w: %q", domain.ErrBotNotFound, id)
	}
	return filepath.Join(d.dir, name), nil
}

func (d *Deletes) isDeleting(id domain.BotID) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.deleting[id]
}

// wait blocks until no delete is running. Tests use it.
func (d *Deletes) wait() { d.running.Wait() }

// List returns the bots that are not being deleted.
func (d *Deletes) List(ctx context.Context) ([]domain.Bot, error) {
	bots, err := d.svc.List(ctx)
	if err != nil {
		return nil, err
	}
	out := bots[:0]
	for _, bot := range bots {
		if !d.isDeleting(bot.ID) {
			out = append(out, bot)
		}
	}
	return out, nil
}

// Get returns a bot that is not being deleted.
func (d *Deletes) Get(ctx context.Context, id domain.BotID) (domain.Bot, error) {
	if d.isDeleting(id) {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	return d.svc.Get(ctx, id)
}

// Repos returns the repos of a bot that is not being deleted.
func (d *Deletes) Repos(ctx context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	if d.isDeleting(id) {
		return nil, domain.ErrBotNotFound
	}
	return d.svc.Repos(ctx, id)
}

// Create adds a bot.
func (d *Deletes) Create(ctx context.Context, in CreateInput) (domain.Bot, error) {
	return d.svc.Create(ctx, in)
}

// Update edits a bot that is not being deleted.
func (d *Deletes) Update(ctx context.Context, id domain.BotID, in UpdateInput) (domain.Bot, error) {
	if d.isDeleting(id) {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	return d.svc.Update(ctx, id, in)
}

// ReplaceRepos sets the repos of a bot that is not being deleted.
func (d *Deletes) ReplaceRepos(ctx context.Context, id domain.BotID, in []RepoInput) ([]domain.BotRepo, error) {
	if d.isDeleting(id) {
		return nil, domain.ErrBotNotFound
	}
	return d.svc.ReplaceRepos(ctx, id, in)
}

// Invoke hands a request to a bot that is not being deleted.
func (d *Deletes) Invoke(ctx context.Context, id domain.BotID, in InvokeInput) error {
	if d.isDeleting(id) {
		return domain.ErrBotNotFound
	}
	return d.svc.Invoke(ctx, id, in)
}
