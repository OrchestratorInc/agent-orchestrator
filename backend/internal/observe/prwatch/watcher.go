// Package prwatch looks at the pull requests orchestrators watch and makes a watch due when what it waits for happened.
// It always gives way to the SCM observer, which serves workers: it looks only right after a worker poll has finished, one
// small request at a time, with its own limits, and a refusal it gets holds back only itself.
package prwatch

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	// Interval is how often one watched PR is looked at.
	Interval = 5 * time.Minute
	// threadRecheck is how often review threads are read when the PR itself did not change: resolving one does not change it.
	threadRecheck = time.Hour
	// Backoff is how long watching stops after GitHub refused, or when little of the hourly allowance is left.
	Backoff = 15 * time.Minute
	// retryAfterError is how long watching stops after any other failed request.
	retryAfterError = 5 * time.Minute
	// noChecksGrace is how long a head must stay without any check before a CI watch counts its CI as finished.
	noChecksGrace = 10 * time.Minute
	// passTimeout ends a pass well before the next worker poll starts.
	passTimeout = 15 * time.Second
	// maxMisses is how often in a row a PR may be unreadable before the orchestrator is told.
	maxMisses = 6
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

// seen is what one watch last saw of its PR.
type seen struct {
	Head          string `json:"head,omitempty"`
	ReviewRequest string `json:"reviewRequest,omitempty"`
	// ThreadsFor is the PR's updatedAt when its threads were last read, at ThreadsAt.
	ThreadsFor string    `json:"threadsFor,omitempty"`
	ThreadsAt  time.Time `json:"threadsAt,omitzero"`
	Misses     int       `json:"misses,omitempty"`
	// Looked is set once the PR was read, so the rest is something to compare with.
	Looked bool `json:"looked,omitempty"`
	// SawOpen is set once one of the user's threads was seen unanswered after the watch was set. Until then threads
	// answered before it cannot end an addressed watch.
	SawOpen bool `json:"sawOpen,omitempty"`
	// NoChecks is the head that GitHub reported without any check since NoChecksAt.
	NoChecks   string    `json:"noChecks,omitempty"`
	NoChecksAt time.Time `json:"noChecksAt,omitzero"`
	// ReportedCI is the head, CI result and run a ci_finished watch last reported.
	ReportedCI string `json:"reportedCI,omitempty"`
}

type target struct {
	ref     domain.PRWatchRef
	watches []watch
}

type watch struct {
	domain.OrchestratorFollowUp
	seen seen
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

// Baseline snapshots change-sensitive fields before a watch is accepted. For an addressed watch it also reads the first
// page of review threads, so comments the user just left count even if the author answers them before the first look.
func (w *Watcher) Baseline(ctx context.Context, ref domain.PRWatchRef, event domain.FollowUpEvent) (string, error) {
	now := w.d.Now().UTC()
	if !w.allowed(ctx, now, 1) {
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
	if event == domain.PRWatchAddressed && w.allowed(ctx, now, 1) {
		// Without this read the watch still works: it waits until a poll sees an unanswered thread.
		if threads, cost, err := w.d.Provider.FetchWatchedThreads(ctx, []domain.PRWatchRef{ref}, ""); err != nil {
			w.pause(err, now)
		} else {
			w.count(cost, now)
			base.SawOpen = threads[ref.Key()].Open() > 0
		}
	}
	data, err := json.Marshal(base)
	return string(data), err
}

func (w *Watcher) allowed(ctx context.Context, now time.Time, cost int) bool {
	w.budgetMu.Lock()
	if now.Sub(w.spentSince) >= time.Hour {
		w.spent, w.spentSince = 0, now
	}
	inBudget := !now.Before(w.pausedUntil) && (w.limit == 0 || w.spent+cost <= w.limit/budgetShare)
	w.budgetMu.Unlock()
	return ctx.Err() == nil && inBudget && (w.d.Enabled == nil || w.d.Enabled(ctx)) && (w.d.WorkersLimited == nil || !w.d.WorkersLimited())
}

// Pass looks at the PRs whose turn it is, at most one batch of them.
func (w *Watcher) Pass(ctx context.Context) error {
	w.passMu.Lock()
	defer w.passMu.Unlock()
	now := w.d.Now().UTC()
	if !w.allowed(ctx, now, 1) {
		return nil
	}
	open, err := w.d.Store.ListOpenPRWatches(ctx)
	if err != nil {
		return err
	}
	batch := w.nextBatch(open, now)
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

	threads, err := w.threads(ctx, batch, prs, now)
	errs := []error{readErr, err}
	matched := false
	for _, t := range batch {
		read, ok := threads[t.ref.Key()]
		for _, f := range t.watches {
			fired, err := w.judge(ctx, f, prs[t.ref.Key()], read, ok, now)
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

// nextBatch is the PRs not looked at for Interval, longest ago first. A PR several orchestrators watch is read once.
func (w *Watcher) nextBatch(open []domain.OrchestratorFollowUp, now time.Time) []*target {
	byKey := map[string]*target{}
	var due []*target
	for _, f := range open {
		ref, ok := domain.ParsePRWatchRef(f.RelatedRef)
		if !ok {
			continue
		}
		t := byKey[ref.Key()]
		if t == nil {
			t = &target{ref: ref}
			byKey[ref.Key()] = t
			if at, looked := w.lookedAt[ref.Key()]; !looked || now.Sub(at) >= Interval {
				due = append(due, t)
			}
		}
		item := watch{OrchestratorFollowUp: f}
		if f.PRSeen != "" && json.Unmarshal([]byte(f.PRSeen), &item.seen) != nil {
			item.seen = seen{}
		}
		t.watches = append(t.watches, item)
	}
	for key := range w.lookedAt {
		if byKey[key] == nil {
			delete(w.lookedAt, key)
		}
	}
	sort.SliceStable(due, func(i, j int) bool { return w.lookedAt[due[i].ref.Key()].Before(w.lookedAt[due[j].ref.Key()]) })
	return due[:min(len(due), ports.MaxWatchedPRBatch)]
}

// threads reads the review threads the addressed watches of batch need now, or none when the allowance is better kept for
// workers; a PR left out is tried again on its next look.
func (w *Watcher) threads(ctx context.Context, batch []*target, prs ports.WatchedPRs, now time.Time) (ports.WatchedPRThreads, error) {
	var refs []domain.PRWatchRef
	for _, t := range batch {
		pr := prs[t.ref.Key()]
		if pr.Read != ports.WatchedPRFound || pr.Merged || pr.Closed {
			continue
		}
		for _, f := range t.watches {
			if f.MatchEvent == domain.PRWatchAddressed && (f.seen.ThreadsFor != pr.UpdatedAt || now.Sub(f.seen.ThreadsAt) >= threadRecheck) {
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
		// before another is read. An aggregate that would end the watch is read again in full, and kept only if both
		// reads agree.
		if err == nil && !t.Partial && t.Mine > 0 && t.Open() == 0 {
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

// confirmThreads reads all of a PR's thread pages again and keeps t complete only when the second read matches it.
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
	if err != nil || again.Partial || again.Mine != t.Mine || again.Resolved != t.Resolved || again.Replied != t.Replied ||
		again.Outdated != t.Outdated || again.Read != t.Read || again.Total != t.Total {
		return unconfirmed, err
	}
	return t, nil
}

// threadsPerPage is how many review threads one read returns.
const threadsPerPage = 100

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

// judge compares one watch with its PR: it makes the watch due, ends it, or stores what it saw.
func (w *Watcher) judge(ctx context.Context, f watch, pr ports.WatchedPR, threads ports.WatchedThreads, threadsRead bool, now time.Time) (bool, error) {
	before := f.seen
	if pr.Read != ports.WatchedPRFound {
		f.seen.Misses++
		if (pr.Read == ports.WatchedPRNotFound && !before.Looked) || f.seen.Misses >= maxMisses {
			return w.match(ctx, f, "GitHub does not show this PR to the user's account, so it is no longer watched.", now)
		}
		return false, w.save(ctx, f, before)
	}
	f.seen.Misses = 0
	if pr.Merged || pr.Closed {
		if f.MatchEvent != domain.PRWatchClosed {
			_, err := w.d.Store.CloseOrchestratorFollowUp(ctx, f.ID, domain.FollowUpSatisfied, now)
			return false, err
		}
		outcome := "It was closed without merging."
		if pr.Merged {
			outcome = "It was merged."
		}
		return w.match(ctx, f, outcome, now)
	}
	// A head with no checks may get its first one in a moment, so CI counts as finished only once it stayed without any.
	f.seen.NoChecks, f.seen.NoChecksAt = "", time.Time{}
	if pr.CI == ports.WatchedCINone && pr.HeadSHA != "" {
		f.seen.NoChecks, f.seen.NoChecksAt = pr.HeadSHA, now
		if before.NoChecks == pr.HeadSHA {
			f.seen.NoChecksAt = before.NoChecksAt
		}
		if f.MatchEvent == domain.PRWatchCIFinished && before.NoChecks == pr.HeadSHA && now.Sub(before.NoChecksAt) >= noChecksGrace {
			if ciReported(before, pr) {
				return false, w.save(ctx, f, before)
			}
			f.seen.ReportedCI = ciResult(pr)
			return w.match(ctx, f, "No CI checks ran on the latest commit, so there is no CI to wait for.", now)
		}
	}
	if outcome := happened(f.MatchEvent, before, pr, threads, threadsRead); outcome != "" {
		if f.MatchEvent == domain.PRWatchCIFinished {
			f.seen.ReportedCI = ciResult(pr)
		}
		return w.match(ctx, f, outcome, now)
	}
	if !before.Looked {
		f.seen.Head = pr.HeadSHA
	}
	// A request that was withdrawn and made again counts as new, so its absence is stored too.
	f.seen.Looked, f.seen.ReviewRequest = true, pr.ReviewRequestID
	if threadsRead && threads.Open() > 0 {
		f.seen.SawOpen = true
	}
	if threadsRead && !threads.Partial {
		f.seen.ThreadsFor, f.seen.ThreadsAt = pr.UpdatedAt, now
	}
	return false, w.save(ctx, f, before)
}

func ciResult(pr ports.WatchedPR) string {
	return pr.HeadSHA + ":" + pr.CI + ":" + pr.CIRun
}

// ciReported leaves a rerun unreported while its checks still run.
func ciReported(before seen, pr ports.WatchedPR) bool {
	if pr.CIRun == "" {
		return strings.HasPrefix(before.ReportedCI, ciResult(pr))
	}
	return before.ReportedCI == ciResult(pr)
}

func (w *Watcher) match(ctx context.Context, f watch, outcome string, now time.Time) (bool, error) {
	text, err := json.Marshal(f.seen)
	if err != nil {
		return false, errors.Errorf("encode PR watch %s: %w", f.ID, err)
	}
	return w.d.Store.MatchPRWatch(ctx, f.ID, outcome, string(text), now)
}

// happened says in one sentence that what a watch waits for happened, or returns "". Merged and closed PRs are handled before it.
func happened(event domain.FollowUpEvent, before seen, pr ports.WatchedPR, threads ports.WatchedThreads, threadsRead bool) string {
	switch event {
	case domain.PRWatchReviewRequested:
		// A request already open when the watch was made is not news; a new one, or one made again after it was
		// withdrawn, is.
		if before.Looked && pr.ReviewRequestID != "" && pr.ReviewRequestID != before.ReviewRequest {
			return "The user's review is requested."
		}
	case domain.PRWatchNewCommits:
		if before.Looked && pr.HeadSHA != "" && pr.HeadSHA != before.Head {
			return fmt.Sprintf("New commits were pushed; the latest is %s.", pr.HeadSHA[:min(len(pr.HeadSHA), 10)])
		}
	case domain.PRWatchCIFinished:
		if ciReported(before, pr) {
			return ""
		}
		switch pr.CI {
		case ports.WatchedCIPassed:
			return "CI finished and passed."
		case ports.WatchedCIFailed:
			return "CI finished and failed."
		}
	case domain.PRWatchAddressed:
		if before.Looked && pr.ReviewRequestID != "" && pr.ReviewRequestID != before.ReviewRequest {
			return "The user's review was requested again."
		}
		// Only threads seen open since the watch was set can be answered for it: a review without new line comments on
		// a PR whose earlier threads are answered waits for the next request.
		if before.SawOpen && threadsRead && !threads.Partial && threads.Mine > 0 && threads.Open() == 0 {
			var how []string
			for _, part := range []struct {
				count int
				text  string
			}{{threads.Resolved, "resolved"}, {threads.Replied, "replied to"}, {threads.Outdated, "outdated"}} {
				if part.count > 0 {
					how = append(how, fmt.Sprintf("%d %s", part.count, part.text))
				}
			}
			outcome := fmt.Sprintf("Every review comment of the user is answered (%s).", strings.Join(how, ", "))
			// GitHub gives no snapshot across pages, so two agreeing reads make a mistake unlikely, not impossible.
			if threads.Total > threadsPerPage {
				outcome += fmt.Sprintf(" The PR has %d review threads, read in several requests: check that each of the user's comments is still answered before acting.", threads.Total)
			}
			return outcome
		}
	}
	return ""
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
