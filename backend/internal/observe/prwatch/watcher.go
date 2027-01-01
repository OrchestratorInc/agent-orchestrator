// Package prwatch looks at the pull requests orchestrators watch and makes a watch due when what it waits for happened.
// It always gives way to the SCM observer, which serves workers: it looks only right after a worker poll has finished, one
// small request at a time, with its own limits, and a refusal it gets holds back only itself. A PR a live worker tracks is
// judged on what the SCM observer stored of it, without a request.
package prwatch

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	rules "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

const (
	// Interval is how often one watched PR is looked at while few are watched; lookEvery spaces more of them out.
	Interval = 5 * time.Minute
	// intervalPerPR keeps any number of watched PRs within budgetShare.
	intervalPerPR = 3 * time.Second
	// threadRecheck is how often review threads are read when the PR itself did not change: resolving one does not change it.
	threadRecheck = time.Hour
	// threadRecheckLooks spaces those reads out with the looks.
	threadRecheckLooks = 4
	// Backoff is how long watching stops after GitHub refused, or when little of the hourly allowance is left.
	Backoff = 15 * time.Minute
	// retryAfterError is how long watching stops after any other failed request.
	retryAfterError = 5 * time.Minute
	// passTimeout ends a pass well before the next worker poll starts.
	passTimeout = 15 * time.Second
	// budgetShare is the part of the account's hourly allowance watching may use, as 1/n.
	budgetShare = 10
)

// Provider reads watched pull requests.
type Provider interface {
	// FetchWatchedPRs tells spend the cost of each response and asks it before each further request.
	FetchWatchedPRs(ctx context.Context, refs []domain.PRWatchRef, spend func(ports.WatchAllowance) bool) (ports.WatchedPRs, error)
	FetchWatchedThreads(ctx context.Context, refs []domain.PRWatchRef, before string) (ports.WatchedPRThreads, ports.WatchAllowance, error)
}

// Store keeps PR watches.
type Store interface {
	ListTrackedPRs(ctx context.Context) (map[string]ports.TrackedPR, error)
	// SetWorkerPRWatches gives each open PR an orchestrator's worker is fixing its needs_user watch.
	SetWorkerPRWatches(ctx context.Context, now time.Time) error
	AttachNeedsUserWatch(ctx context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error)
	ListOpenPRWatches(ctx context.Context) ([]domain.OrchestratorFollowUp, error)
	SetPRWatchSeen(ctx context.Context, id, seen string) error
	MatchPRWatch(ctx context.Context, id, outcome, seen string, at time.Time) (bool, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
}

// Deps are what a Watcher works with.
type Deps struct {
	Provider Provider
	Store    Store
	// Enabled is false while nothing may be watched, such as in Orchestrator V1.
	Enabled func(context.Context) bool
	// WorkersLimited reports that GitHub is refusing the worker poller now.
	WorkersLimited func() bool
	// Matched is called after watches became due.
	Matched func()
	Now     func() time.Time
	Logger  *slog.Logger
}

// Watcher looks at watched PRs. Creation and polling share one request budget.
type Watcher struct {
	// passMu runs one pass at a time. budgetMu guards the request budget below and is never held during a request, so a
	// new watch's baseline neither waits for a pass nor holds a lock while GitHub answers.
	passMu      sync.Mutex
	budgetMu    sync.Mutex
	limit       int
	remaining   int
	d           Deps
	wake        chan struct{}
	lookedAt    map[string]time.Time
	pausedUntil time.Time
	// spent is what watching used of the allowance in the hour that started at spentSince.
	spent      int
	spentSince time.Time
}

type seen = rules.Seen

type target struct {
	ref     domain.PRWatchRef
	watches []watch
}

type watch struct {
	domain.OrchestratorFollowUp
	seen seen
}

func newWatch(f domain.OrchestratorFollowUp) watch {
	item := watch{OrchestratorFollowUp: f}
	if f.PRSeen != "" && json.Unmarshal([]byte(f.PRSeen), &item.seen) != nil {
		item.seen = seen{}
	}
	return item
}

// New constructs a Watcher.
func New(d Deps) *Watcher {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &Watcher{d: d, wake: make(chan struct{}, 1), lookedAt: map[string]time.Time{}}
}

// AfterWorkerPoll lets the watcher look now. It never blocks the poller that calls it.
func (w *Watcher) AfterWorkerPoll() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Start runs a pass after each worker poll until ctx ends, and returns its completion signal.
func (w *Watcher) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-ctx.Done():
				return
			case <-w.wake:
			}
			if err := w.Pass(ctx); err != nil && ctx.Err() == nil {
				w.d.Logger.Warn("pr watch: pass failed", "err", err)
			}
		}
	}()
	return done
}

// lookEvery is how often each of n watched PRs is looked at: less often the more there are, so there is no limit on them.
func lookEvery(n int) time.Duration {
	return max(Interval, time.Duration(n)*intervalPerPR)
}

// Baseline snapshots change-sensitive fields before a watch is accepted, also past watching's own share of the allowance:
// without it a change before the first look would be missed. For an addressed watch it also reads the first
// page of review threads, so comments the user just left count even if the author answers them before the first look.
func (w *Watcher) Baseline(ctx context.Context, ref domain.PRWatchRef, event domain.FollowUpEvent) (string, error) {
	now := w.d.Now().UTC()
	if event != domain.PRWatchAddressed && event != domain.PRWatchReviewRequested {
		tracked, err := w.d.Store.ListTrackedPRs(ctx)
		if err != nil {
			return "", err
		}
		if t, ok := tracked[ref.Key()]; ok && t.PR.HeadSHA != "" {
			data, err := json.Marshal(seen{Looked: true, Head: t.PR.HeadSHA})
			return string(data), err
		}
	}
	if !w.open(ctx, now) {
		return "", errors.New("PR watching is temporarily paused")
	}
	ctx, cancel := context.WithTimeout(ctx, passTimeout)
	defer cancel()
	prs, err := w.d.Provider.FetchWatchedPRs(ctx, []domain.PRWatchRef{ref}, w.spender(ctx, now))
	if err != nil {
		w.pause(err, now)
		// A failed check page still leaves the PR's head and review request, which is all a baseline needs.
		if prs == nil {
			return "", err
		}
	}
	pr := prs[ref.Key()]
	if pr.Read != ports.WatchedPRFound || pr.HeadSHA == "" {
		return "", errors.New("GitHub did not return the PR head")
	}
	base := seen{Looked: true, Head: pr.HeadSHA, ReviewRequest: pr.ReviewRequestID}
	if event == domain.PRWatchAddressed {
		if !w.open(ctx, now) {
			return "", errors.New("PR watching is temporarily paused")
		}
		threads, cost, err := w.d.Provider.FetchWatchedThreads(ctx, []domain.PRWatchRef{ref}, "")
		if err != nil {
			w.pause(err, now)
			return "", err
		}
		w.count(cost, now)
		base.SawOpen = threads[ref.Key()].Open() > 0
	}
	data, err := json.Marshal(base)
	return string(data), err
}

// open reports whether watching may ask GitHub at all now.
func (w *Watcher) open(ctx context.Context, now time.Time) bool {
	w.budgetMu.Lock()
	paused := now.Before(w.pausedUntil)
	w.budgetMu.Unlock()
	return ctx.Err() == nil && !paused && (w.d.Enabled == nil || w.d.Enabled(ctx)) && (w.d.WorkersLimited == nil || !w.d.WorkersLimited())
}

// allowed reports whether cost more requests stay within watching's share of the allowance.
func (w *Watcher) allowed(ctx context.Context, now time.Time, cost int) bool {
	w.budgetMu.Lock()
	if now.Sub(w.spentSince) >= time.Hour {
		w.spent, w.spentSince = 0, now
	}
	inBudget := w.limit == 0 || w.spent+cost <= w.limit/budgetShare
	w.budgetMu.Unlock()
	return inBudget && w.open(ctx, now)
}

// Pass judges every watch on a PR a worker tracks, then asks GitHub about the other PRs whose turn it is, at most one
// batch of them.
func (w *Watcher) Pass(ctx context.Context) error {
	w.passMu.Lock()
	defer w.passMu.Unlock()
	if ctx.Err() != nil || (w.d.Enabled != nil && !w.d.Enabled(ctx)) {
		return nil
	}
	now := w.d.Now().UTC()
	rest, read, err := w.passTracked(ctx, now)
	if !read {
		return err
	}
	return errors.Join(err, w.passPolled(ctx, rest, now))
}

// passTracked judges the watches that need no request and returns the rest. read is false when the watches could not be
// listed.
func (w *Watcher) passTracked(ctx context.Context, now time.Time) (rest []domain.OrchestratorFollowUp, read bool, err error) {
	errs := []error{w.d.Store.SetWorkerPRWatches(ctx, now)}
	tracked, err := w.d.Store.ListTrackedPRs(ctx)
	if err != nil {
		return nil, false, errors.Join(append(errs, err)...)
	}
	open, err := w.d.Store.ListOpenPRWatches(ctx)
	if err != nil {
		return nil, false, errors.Join(append(errs, err)...)
	}
	matched := false
	for _, f := range open {
		ref, _ := domain.ParsePRWatchRef(f.RelatedRef)
		t, ok := tracked[ref.Key()]
		if ok && rules.FoldNeedsUser(string(f.MatchEvent), f.RequestedBy == domain.FollowUpRequestedByOrchestrator, t.Handled, t.PR.Merged || t.PR.Closed) {
			// A watch whose instruction no longer fits stays its own.
			if err := w.fold(ctx, f, now); !errors.Is(err, domain.ErrPRWatchInstructionLimit) {
				errs = append(errs, err)
				continue
			}
		}
		if !ok || !rules.StoredDecides(string(f.MatchEvent), t.PR) {
			rest = append(rest, f)
			continue
		}
		fired, err := w.judge(ctx, newWatch(f), t.PR, ports.WatchedThreads{}, false, now)
		matched = matched || fired
		errs = append(errs, err)
	}
	if matched && w.d.Matched != nil {
		w.d.Matched()
	}
	return rest, true, errors.Join(errs...)
}

// fold ends an orchestrator's own watch for a step a worker handles and passes its instruction to the PR's needs_user watch.
func (w *Watcher) fold(ctx context.Context, f domain.OrchestratorFollowUp, now time.Time) error {
	into := f
	into.ID, into.MatchEvent, into.PRSeen, into.CreatedAt = domain.NewFollowUpID(), domain.PRWatchNeedsUser, "", now
	if _, err := w.d.Store.AttachNeedsUserWatch(ctx, into); err != nil {
		return err
	}
	_, err := w.d.Store.CloseOrchestratorFollowUp(ctx, f.ID, domain.FollowUpSatisfied, now)
	return err
}

func (w *Watcher) passPolled(ctx context.Context, open []domain.OrchestratorFollowUp, now time.Time) error {
	if !w.allowed(ctx, now, 1) {
		return nil
	}
	batch, every := w.nextBatch(open, now)
	if len(batch) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, passTimeout)
	defer cancel()
	refs := make([]domain.PRWatchRef, len(batch))
	for i, t := range batch {
		refs[i] = t.ref
	}
	prs, err := w.d.Provider.FetchWatchedPRs(ctx, refs, w.spender(ctx, now))
	if err != nil {
		w.pause(err, now)
		if prs == nil {
			return err
		}
		// A failed check page leaves the rest of what was read usable; the pause keeps thread reads for later.
	}
	readErr := err
	for _, ref := range refs {
		w.lookedAt[ref.Key()] = now
	}

	threads, err := w.threads(ctx, batch, prs, max(threadRecheck, threadRecheckLooks*every), now)
	errs := []error{readErr, err}
	matched := false
	for _, t := range batch {
		read, ok := threads[t.ref.Key()]
		for _, f := range t.watches {
			pr := prs[t.ref.Key()]
			if ok {
				pr.Needs.CommentsUnread, pr.Needs.CommentsPartial, pr.Needs.OpenComments = false, read.Partial, read.Actionable > 0
			}
			fired, err := w.judge(ctx, f, pr, read, ok, now)
			matched = matched || fired
			errs = append(errs, err)
		}
	}
	if matched && w.d.Matched != nil {
		w.d.Matched()
	}
	w.budgetMu.Lock()
	spent, remaining := w.spent, w.remaining
	w.budgetMu.Unlock()
	w.d.Logger.Debug("pr watch: looked", "prs", len(refs), "thread_reads", len(threads), "spent_this_hour", spent, "remaining", remaining)
	return errors.Join(errs...)
}

// nextBatch is the PRs whose turn it is, longest ago first, and how often each gets one. A PR several orchestrators watch
// is read once.
func (w *Watcher) nextBatch(open []domain.OrchestratorFollowUp, now time.Time) ([]*target, time.Duration) {
	byKey := map[string]*target{}
	var all []*target
	for _, f := range open {
		ref, ok := domain.ParsePRWatchRef(f.RelatedRef)
		if !ok {
			continue
		}
		t := byKey[ref.Key()]
		if t == nil {
			t = &target{ref: ref}
			byKey[ref.Key()] = t
			all = append(all, t)
		}
		t.watches = append(t.watches, newWatch(f))
	}
	every := lookEvery(len(all))
	due := slices.DeleteFunc(all, func(t *target) bool {
		at, looked := w.lookedAt[t.ref.Key()]
		return looked && now.Sub(at) < every
	})
	for key := range w.lookedAt {
		if byKey[key] == nil {
			delete(w.lookedAt, key)
		}
	}
	sort.SliceStable(due, func(i, j int) bool { return w.lookedAt[due[i].ref.Key()].Before(w.lookedAt[due[j].ref.Key()]) })
	return due[:min(len(due), ports.MaxWatchedPRBatch)], every
}

// needsThreads reports whether a watch needs the PR's review threads now: when they may have changed since they were
// read, and for a needs_user watch also while only open comments could keep it from firing or a problem runs its time.
func needsThreads(f watch, pr ports.WatchedPR, recheck time.Duration, now time.Time) bool {
	if f.MatchEvent != domain.PRWatchAddressed && f.MatchEvent != domain.PRWatchNeedsUser {
		return false
	}
	if f.seen.ThreadsFor != pr.UpdatedAt || now.Sub(f.seen.ThreadsAt) >= recheck {
		return true
	}
	if f.MatchEvent == domain.PRWatchAddressed {
		return false
	}
	if f.seen.Needs.Waiting() {
		return true
	}
	pr.Needs.CommentsUnread = false
	return rules.Judge(string(f.MatchEvent), f.seen, pr, ports.WatchedThreads{}, false, now).Outcome != ""
}

// threads reads the review threads the watches of batch need now, or none when the allowance is better kept for
// workers; a PR left out is tried again on its next look.
func (w *Watcher) threads(ctx context.Context, batch []*target, prs ports.WatchedPRs, recheck time.Duration, now time.Time) (ports.WatchedPRThreads, error) {
	var refs []domain.PRWatchRef
	for _, t := range batch {
		pr := prs[t.ref.Key()]
		if pr.Read != ports.WatchedPRFound || pr.Merged || pr.Closed {
			continue
		}
		for _, f := range t.watches {
			if needsThreads(f, pr, recheck, now) {
				refs = append(refs, t.ref)
				break
			}
		}
	}
	if len(refs) == 0 || !w.allowed(ctx, now, len(refs)) {
		return nil, nil
	}
	threads, after, err := w.d.Provider.FetchWatchedThreads(ctx, refs, "")
	if err != nil {
		w.pause(err, now)
		return nil, err
	}
	w.count(after, now)
	for _, ref := range refs {
		t := threads[ref.Key()]
		if t.Before == "" {
			continue
		}
		t, err = w.earlierThreads(ctx, ref, t, now)
		// Pages come from separate requests with no snapshot across them, so a thread answered on one page may reopen
		// before another is read. An aggregate that would end the watch, or says that nothing is open, is read again in
		// full, and kept only if both reads agree.
		if err == nil && !t.Partial && (t.Actionable == 0 || (t.Mine > 0 && t.Open() == 0)) {
			t, err = w.confirmThreads(ctx, ref, t, now)
		}
		threads[ref.Key()] = t
		if err != nil {
			return threads, err
		}
	}
	return threads, nil
}

// earlierThreads adds the pages before first to it while the allowance lasts. It stays Partial when a page is left unread.
func (w *Watcher) earlierThreads(ctx context.Context, ref domain.PRWatchRef, t ports.WatchedThreads, now time.Time) (ports.WatchedThreads, error) {
	for t.Before != "" && t.Read < t.Total && w.allowed(ctx, now, 1) {
		pages, cost, err := w.d.Provider.FetchWatchedThreads(ctx, []domain.PRWatchRef{ref}, t.Before)
		if err != nil {
			w.pause(err, now)
			t.Partial = true
			return t, err
		}
		w.count(cost, now)
		page := pages[ref.Key()]
		// An open comment holds readiness back even when its page does not fit the others.
		t.Actionable += page.Actionable
		if page.Read == 0 || page.Total != t.Total || page.Before == t.Before {
			break
		}
		t.Mine += page.Mine
		t.Resolved += page.Resolved
		t.Replied += page.Replied
		t.Outdated += page.Outdated
		t.Read += page.Read
		t.Before = page.Before
		t.Partial = t.Before != "" || t.Read != t.Total
	}
	return t, nil
}

// confirmThreads reads all of a PR's thread pages again and keeps t complete only when the second read matches it. A
// comment either read found open counts as open.
func (w *Watcher) confirmThreads(ctx context.Context, ref domain.PRWatchRef, t ports.WatchedThreads, now time.Time) (ports.WatchedThreads, error) {
	unconfirmed := t
	unconfirmed.Partial = true
	if !w.allowed(ctx, now, 1) {
		return unconfirmed, nil
	}
	pages, cost, err := w.d.Provider.FetchWatchedThreads(ctx, []domain.PRWatchRef{ref}, "")
	if err != nil {
		w.pause(err, now)
		return unconfirmed, err
	}
	w.count(cost, now)
	again, err := w.earlierThreads(ctx, ref, pages[ref.Key()], now)
	unconfirmed.Actionable = max(t.Actionable, again.Actionable)
	if err != nil || again.Partial || again.Actionable != t.Actionable || again.Mine != t.Mine || again.Resolved != t.Resolved || again.Replied != t.Replied ||
		again.Outdated != t.Outdated || again.Read != t.Read || again.Total != t.Total {
		return unconfirmed, err
	}
	return t, nil
}

// spender counts each response of a read and allows another request only while watching may spend more.
func (w *Watcher) spender(ctx context.Context, now time.Time) func(ports.WatchAllowance) bool {
	return func(allowance ports.WatchAllowance) bool {
		w.count(allowance, now)
		return w.allowed(ctx, now, 1)
	}
}

func (w *Watcher) count(allowance ports.WatchAllowance, now time.Time) {
	w.budgetMu.Lock()
	defer w.budgetMu.Unlock()
	w.spent += max(1, allowance.Cost)
	if allowance.Limit > 0 {
		w.limit, w.remaining = allowance.Limit, allowance.Remaining
		if allowance.Remaining < allowance.Limit/2 {
			w.pausedUntil = now.Add(Backoff)
		}
	}
}

// pause stops watching, and only watching, after a failed request.
func (w *Watcher) pause(err error, now time.Time) {
	w.budgetMu.Lock()
	defer w.budgetMu.Unlock()
	var limited interface {
		GetRetryAfter() time.Duration
		GetResetAt() time.Time
	}
	if !errors.As(err, &limited) {
		w.pausedUntil = now.Add(retryAfterError)
		return
	}
	w.pausedUntil = now.Add(max(Backoff, limited.GetRetryAfter()))
	if reset := limited.GetResetAt(); reset.After(w.pausedUntil) {
		w.pausedUntil = reset
	}
}

func (w *Watcher) judge(ctx context.Context, f watch, pr ports.WatchedPR, threads ports.WatchedThreads, threadsRead bool, now time.Time) (bool, error) {
	before := f.seen
	verdict := rules.Judge(string(f.MatchEvent), before, pr, threads, threadsRead, now)
	f.seen = verdict.Seen
	if verdict.Satisfied {
		_, err := w.d.Store.CloseOrchestratorFollowUp(ctx, f.ID, domain.FollowUpSatisfied, now)
		return false, err
	}
	if verdict.Outcome != "" {
		return w.match(ctx, f, verdict.Outcome, now)
	}
	return false, w.save(ctx, f, before)
}

func (w *Watcher) match(ctx context.Context, f watch, outcome string, now time.Time) (bool, error) {
	text, err := json.Marshal(f.seen)
	if err != nil {
		return false, errors.Errorf("encode PR watch %s: %w", f.ID, err)
	}
	return w.d.Store.MatchPRWatch(ctx, f.ID, outcome, string(text), now)
}

func (w *Watcher) save(ctx context.Context, f watch, before seen) error {
	if f.seen == before {
		return nil
	}
	text, err := json.Marshal(f.seen)
	if err != nil {
		return errors.Errorf("encode PR watch %s: %w", f.ID, err)
	}
	return w.d.Store.SetPRWatchSeen(ctx, f.ID, string(text))
}
