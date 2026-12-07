package bot

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// deleteRetries are the waits before each attempt of a background bot delete.
// Delete ends every session and waits for each one's teardown, so an attempt
// can take minutes; a failed one is tried again after a while.
var deleteRetries = []time.Duration{0, 10 * time.Second, time.Minute, 5 * time.Minute}

// deleteAttemptTimeout bounds one attempt, so a hung session teardown fails
// the attempt (and is retried, or shows the bot again) instead of keeping the
// bot hidden until the daemon restarts.
const deleteAttemptTimeout = 10 * time.Minute

// Deletes serves the bot API with deletes that return at once. Delete marks
// the bot as deleting and runs Service.Delete in the background: the bot drops
// out of List straight away and can no longer be read or edited, while its
// sessions are ended and its folder removed. The mark is kept as a file, so a
// delete the daemon was running when it stopped carries on when it starts
// again. If every attempt fails the mark is dropped and the bot shows again,
// so the user can retry.
//
// A deleting bot gives up its name at once: it is renamed to a tombstone
// name and its own name is kept in the mark, so a new bot can take the name
// straight away. A bot that shows again gets its name back, or the name with
// a number when a new bot has taken it.
type Deletes struct {
	svc            *Service
	dir            string
	ctx            context.Context
	logger         *slog.Logger
	retries        []time.Duration
	attemptTimeout time.Duration

	mu       sync.Mutex
	deleting map[domain.BotID]bool
	// resumable are the deletes left from an earlier run, with each bot's own
	// name, until Resume starts them.
	resumable map[domain.BotID]string
	running   sync.WaitGroup
	// creating is held (shared) by every create in flight. A bot with no home
	// session yet may be one of them; a delete of such a bot waits for them,
	// so it never lands between the bot's row and its home session.
	creating sync.RWMutex
}

// NewDeletes wraps svc. dir holds one file per bot being deleted, holding
// the bot's own name; ctx is the daemon's, and its end pauses deletes until
// the next start. Bots whose delete was left from an earlier run stay hidden
// from here on; Resume carries their deletes on.
func NewDeletes(ctx context.Context, svc *Service, dir string, logger *slog.Logger) (*Deletes, error) {
	if logger == nil {
		logger = slog.Default()
	}
	d := &Deletes{svc: svc, dir: dir, ctx: ctx, logger: logger, retries: deleteRetries, attemptTimeout: deleteAttemptTimeout,
		deleting: map[domain.BotID]bool{}, resumable: map[domain.BotID]string{}}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("read bot deletes: %w", err)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		id := domain.BotID(entry.Name())
		if _, err := d.markerPath(id); err != nil || !d.claim(id) {
			continue
		}
		name, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			d.logger.Warn("bot delete: read its name", "bot", id, "error", err)
		}
		d.resumable[id] = string(name)
	}
	return d, nil
}

// Resume carries on the deletes left from an earlier run. The daemon calls it
// once the session manager has reconciled the sessions it found at startup,
// so a delete never races that reconcile for the same sessions.
func (d *Deletes) Resume() {
	d.mu.Lock()
	left := d.resumable
	d.resumable = map[domain.BotID]string{}
	d.mu.Unlock()
	for id, name := range left {
		d.logger.Info("bot delete: resuming", "bot", id)
		d.start(id, name)
	}
}

// Delete marks the bot as deleting, frees its name, and ends its sessions
// and removes its folder in the background. Deleting a bot that is already
// being deleted does nothing.
func (d *Deletes) Delete(ctx context.Context, id domain.BotID) error {
	path, err := d.markerPath(id)
	if err != nil {
		return err
	}
	if !d.claim(id) {
		return nil
	}
	bot, err := d.svc.Get(ctx, id)
	if err == nil && bot.HomeSessionID == "" {
		// Possibly a create still in flight: let it finish, then look again.
		// A bot still without a home session is one whose create failed.
		d.waitForCreates()
		bot, err = d.svc.Get(ctx, id)
	}
	if err != nil {
		d.unclaim(id)
		return err
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		d.unclaim(id)
		return errors.Errorf("record bot delete: %w", err)
	}
	if err := os.WriteFile(path, []byte(bot.Name), 0o600); err != nil {
		d.unclaim(id)
		return errors.Errorf("record bot delete: %w", err)
	}
	tombstone := deletingBotName(id)
	if _, err := d.svc.Update(ctx, id, UpdateInput{Name: &tombstone}); err != nil {
		_ = os.Remove(path)
		d.unclaim(id)
		return errors.Errorf("free bot name: %w", err)
	}
	d.start(id, bot.Name)
	return nil
}

// waitForCreates returns once every create in flight has returned: taking
// the write lock waits for them, and nothing needs to hold it after that.
func (d *Deletes) waitForCreates() {
	d.creating.Lock()
	d.creating.Unlock() //nolint:gocritic,staticcheck // an empty critical section is the wait
}

// deletingBotName is the name a bot holds while it is being deleted. Bot ids
// are unique, so it never takes a name a user could want.
func deletingBotName(id domain.BotID) string {
	return truncateBotName("deleting "+string(id), domain.MaxBotNameLength)
}

func (d *Deletes) claim(id domain.BotID) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.deleting[id] {
		return false
	}
	d.deleting[id] = true
	return true
}

func (d *Deletes) unclaim(id domain.BotID) {
	d.mu.Lock()
	delete(d.deleting, id)
	d.mu.Unlock()
}

// start runs the delete of a claimed bot. name is the bot's own name, given
// back if the delete gives up; "" leaves the name as it is.
func (d *Deletes) start(id domain.BotID, name string) {
	d.running.Add(1)
	go func() {
		defer d.running.Done()
		d.run(id, name)
	}()
}

func (d *Deletes) run(id domain.BotID, name string) {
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
		attemptCtx, cancel := context.WithTimeout(d.ctx, d.attemptTimeout)
		err := d.svc.Delete(attemptCtx, id)
		cancel()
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
	d.restoreName(id, name)
	d.finish(id)
}

// restoreName gives a bot that shows again its own name, or, when a new bot
// has taken it meanwhile, the name with the first free number.
func (d *Deletes) restoreName(id domain.BotID, name string) {
	if name == "" {
		return
	}
	for n := 1; n <= 100; n++ {
		candidate := name
		if n > 1 {
			suffix := fmt.Sprintf(" (%d)", n)
			candidate = truncateBotName(name, domain.MaxBotNameLength-len(suffix)) + suffix
		}
		_, err := d.svc.Update(d.ctx, id, UpdateInput{Name: &candidate})
		if err == nil {
			return
		}
		if !errors.Is(err, domain.ErrBotNameExists) {
			d.logger.Warn("bot delete: give the bot its name back", "bot", id, "name", candidate, "error", err)
			return
		}
	}
	d.logger.Warn("bot delete: no free name to give the bot back", "bot", id, "name", name)
}

// truncateBotName cuts name to at most limit bytes on a character boundary,
// without trailing spaces.
func truncateBotName(name string, limit int) string {
	if len(name) <= limit {
		return name
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(name[cut]) {
		cut--
	}
	return strings.TrimRight(name[:cut], " ")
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
		return "", errors.Errorf("%w: %q", domain.ErrBotNotFound, id)
	}
	return filepath.Join(d.dir, name), nil
}

// IsDeleting reports whether a delete of the bot is running.
func (d *Deletes) IsDeleting(id domain.BotID) bool { return d.isDeleting(id) }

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

// Get returns a bot that is not being deleted. One that is gives
// ErrBotDeleting, so a client can wait for the delete to end: not found once
// it is gone, the bot again if the delete gave up.
func (d *Deletes) Get(ctx context.Context, id domain.BotID) (domain.Bot, error) {
	if d.isDeleting(id) {
		return domain.Bot{}, domain.ErrBotDeleting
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

// Create adds a bot. A delete of the bot waits until Create has returned.
func (d *Deletes) Create(ctx context.Context, in CreateInput) (domain.Bot, error) {
	d.creating.RLock()
	defer d.creating.RUnlock()
	return d.svc.Create(ctx, in)
}

// Update edits a bot that is not being deleted.
func (d *Deletes) Update(ctx context.Context, id domain.BotID, in UpdateInput) (domain.Bot, error) {
	if d.isDeleting(id) {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	return d.svc.Update(ctx, id, in)
}

// SetObjective sets the objective of a bot that is not being deleted.
func (d *Deletes) SetObjective(ctx context.Context, id domain.BotID, objective string, byAgent bool) (domain.Bot, error) {
	if d.isDeleting(id) {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	return d.svc.SetObjective(ctx, id, objective, byAgent)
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
