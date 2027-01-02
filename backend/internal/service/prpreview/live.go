package prpreview

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	// LookInterval is how often PRs on screen are looked at; one request covers ports.MaxLivePRBatch of them.
	LookInterval = 10 * time.Second
	// busyLookInterval applies to a PR that just changed or has checks running.
	busyLookInterval = 5 * time.Second
	busyAfterChange  = time.Minute
	// busyWhileRunning ends the faster looks at checks that never finish.
	busyWhileRunning = 30 * time.Minute
	// slowLookInterval applies while less than half of the hourly allowance is left.
	slowLookInterval = 30 * time.Second
	// requestGap is the hard limit: 1000 requests an hour, however much is on screen, after a burst of requestBurst.
	requestGap   = 3600 * time.Millisecond
	requestBurst = 20
	// minLookGap spaces the extra looks for PRs that just came on screen.
	minLookGap = 2 * time.Second
	// OnScreenLease is how long a viewer's list counts unless it is sent again.
	OnScreenLease = 75 * time.Second
	// MaxOnScreen bounds one viewer's list.
	MaxOnScreen  = 200
	maxViewers   = 32
	lookTimeout  = 8 * time.Second
	failedRetry  = 5 * time.Second
	missingRetry = 5 * time.Minute
	// maxReadBatch is the most PRs one read request covers.
	maxReadBatch = 25
	// refusedPause applies to a refusal that does not say how long to wait.
	refusedPause    = 15 * time.Minute
	minRefusedPause = time.Minute
	maxLiveStates   = 1024
	// maxStoreWait bounds how long a change waits for its stored copy, so that places reading either show it together.
	maxStoreWait  = 1200 * time.Millisecond
	storeWaitStep = 20 * time.Millisecond
)

// LiveReader takes one small look at many PRs.
type LiveReader interface {
	FetchLivePRs(ctx context.Context, refs []domain.PRWatchRef) (ports.LivePRs, ports.WatchAllowance, error)
}

// TrackedStore finds the session a PR belongs to.
type TrackedStore interface {
	GetPR(ctx context.Context, prURL string) (domain.PullRequest, bool, error)
}

// Refresher brings a session's stored PRs up to date.
type Refresher interface {
	RequestSessionRefresh(sessionID domain.SessionID)
	RequestReviewRefresh(prURL string)
	// RateLimited reports that GitHub is refusing the worker poller now.
	RateLimited(provider string) bool
}

// LiveDeps are what looking at the PRs on screen needs.
type LiveDeps struct {
	Reader    LiveReader
	Store     TrackedStore
	Refresher Refresher
	Logger    *slog.Logger
}

type viewerList struct {
	refs  map[string]domain.PRWatchRef
	until time.Time
}

type liveState struct {
	next                 time.Time
	looked               time.Time
	changed              time.Time
	mark, merge, reviews string
	running              bool
	merged               bool
}

func (s liveState) busy(now time.Time) bool {
	since := now.Sub(s.changed)
	return since < busyAfterChange || s.running && since < busyWhileRunning
}

type live struct {
	LiveDeps
	wake chan struct{}

	mu          sync.Mutex
	viewers     map[string]viewerList
	states      map[string]liveState
	pausedUntil time.Time
	interval    time.Duration
	// spent is when the requests made so far are paid off at one per requestGap.
	spent       time.Time
	subscribers map[chan Preview]struct{}
}

// EnableLive lets the service look at PRs on screen once Run is called.
func (s *Service) EnableLive(deps LiveDeps) {
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	s.live = &live{
		LiveDeps: deps, wake: make(chan struct{}, 1), interval: LookInterval,
		viewers: map[string]viewerList{}, states: map[string]liveState{}, subscribers: map[chan Preview]struct{}{},
	}
}

// SetOnScreen replaces the PRs a viewer shows now. The list lapses after OnScreenLease unless it is sent again. Links
// that are not github.com pull requests are left out.
func (s *Service) SetOnScreen(viewer string, urls []string) {
	l := s.live
	if l == nil {
		return
	}
	refs := make(map[string]domain.PRWatchRef, len(urls))
	for _, raw := range urls {
		repo, number, err := ParseURL(raw)
		if err != nil || len(refs) == MaxOnScreen {
			continue
		}
		ref := domain.PRWatchRef{Owner: repo.Owner, Name: repo.Name, Number: number}
		refs[ref.Key()] = ref
	}
	now := s.now()
	l.mu.Lock()
	for id, list := range l.viewers {
		if !now.Before(list.until) {
			delete(l.viewers, id)
		}
	}
	previous, known := l.viewers[viewer]
	if len(refs) == 0 {
		delete(l.viewers, viewer)
	} else if known || len(l.viewers) < maxViewers {
		l.viewers[viewer] = viewerList{refs: refs, until: now.Add(OnScreenLease)}
	}
	l.mu.Unlock()
	// A window that just brought a PR on screen may not have what earlier looks found.
	for key := range refs {
		if _, had := previous.refs[key]; had {
			continue
		}
		entry, ok := s.lookup(key)
		if ok && entry.failure == failureNone {
			l.publish(entry.preview)
		} else if !ok {
			l.forget(key)
		}
	}
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

// Subscribe returns what is known of the PRs on screen, since a reader that reconnects may have missed it, and then
// every change a look finds. The channel closes when its reader falls behind.
func (s *Service) Subscribe() (<-chan Preview, func()) {
	l := s.live
	if l == nil {
		return nil, func() {}
	}
	shown := map[string]bool{}
	l.mu.Lock()
	for _, list := range l.viewers {
		for key := range list.refs {
			shown[key] = true
		}
	}
	changes := make(chan Preview, 256+len(shown))
	l.subscribers[changes] = struct{}{}
	l.mu.Unlock()
	for key := range shown {
		if entry, ok := s.lookup(key); !ok {
			l.forget(key)
		} else if entry.failure == failureNone {
			l.publishTo(changes, entry.preview)
		}
	}
	return changes, func() {
		l.mu.Lock()
		delete(l.subscribers, changes)
		l.mu.Unlock()
	}
}

func (l *live) publish(p Preview) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for changes := range l.subscribers {
		l.send(changes, p)
	}
}

func (l *live) publishTo(changes chan Preview, p Preview) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.subscribers[changes]; ok {
		l.send(changes, p)
	}
}

// send drops a reader that fell behind. The caller holds mu.
func (l *live) send(changes chan Preview, p Preview) {
	select {
	case changes <- p:
	default:
		delete(l.subscribers, changes)
		close(changes)
	}
}

// Run looks at the PRs on screen until ctx ends. It asks GitHub nothing while there are none.
func (s *Service) Run(ctx context.Context) {
	l := s.live
	if l == nil {
		return
	}
	var lastLook time.Time
	for ctx.Err() == nil {
		now := s.now()
		refs, wait := l.due(now)
		if len(refs) > 0 {
			wait = minLookGap - now.Sub(lastLook)
			if wait <= 0 {
				lastLook = now
				s.look(ctx, refs, now)
				continue
			}
		}
		if !l.sleep(ctx, wait) {
			return
		}
	}
}

// sleep waits for wait, or only for a wake when it is zero, and reports whether to go on.
func (l *live) sleep(ctx context.Context, wait time.Duration) bool {
	var due <-chan time.Time
	if wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		due = timer.C
	}
	select {
	case <-ctx.Done():
		return false
	case <-l.wake:
	case <-due:
	}
	return true
}

// onScreen returns the unmerged PRs some viewer shows. The caller holds mu.
func (l *live) onScreen(now time.Time) map[string]domain.PRWatchRef {
	onScreen := map[string]domain.PRWatchRef{}
	for id, list := range l.viewers {
		if !now.Before(list.until) {
			delete(l.viewers, id)
			continue
		}
		for key, ref := range list.refs {
			if !l.states[key].merged {
				onScreen[key] = ref
			}
		}
	}
	return onScreen
}

// due returns the PRs to look at now and how long until the next one is due; zero means none will be. When one is due,
// those due within half an interval fill the room left in its request, so looks stay together in as few as possible.
func (l *live) due(now time.Time) ([]domain.PRWatchRef, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	onScreen := l.onScreen(now)
	if len(onScreen) == 0 {
		return nil, 0
	}
	if now.Before(l.pausedUntil) {
		return nil, l.pausedUntil.Sub(now)
	}
	if l.Refresher != nil && l.Refresher.RateLimited("github") {
		return nil, slowLookInterval
	}
	wait, due := l.interval, 0
	var refs []domain.PRWatchRef
	for key, ref := range onScreen {
		next := l.states[key].next.Sub(now)
		wait = min(wait, next)
		if next <= 0 {
			due++
		}
		if next <= l.interval/2 {
			refs = append(refs, ref)
		}
	}
	if due == 0 {
		return nil, wait
	}
	owed := l.spent.Sub(now)
	if owed > (requestBurst-1)*requestGap {
		return nil, owed - (requestBurst-1)*requestGap
	}
	slices.SortFunc(refs, func(a, b domain.PRWatchRef) int {
		one, other := l.states[a.Key()], l.states[b.Key()]
		if early := one.next.After(now); early != other.next.After(now) {
			return boolOrder(early)
		}
		if busy := one.busy(now); busy != other.busy(now) {
			return boolOrder(!busy)
		}
		return cmp.Or(one.next.Compare(other.next), strings.Compare(a.Key(), b.Key()))
	})
	requests := (due + ports.MaxLivePRBatch - 1) / ports.MaxLivePRBatch
	if owed > 0 {
		requests = min(requests, requestBurst-int((owed+requestGap-1)/requestGap))
	}
	return refs[:min(len(refs), requests*ports.MaxLivePRBatch)], l.interval
}

func boolOrder(later bool) int {
	if later {
		return 1
	}
	return -1
}

func (l *live) spend(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.spent.Before(now) {
		l.spent = now
	}
	l.spent = l.spent.Add(requestGap)
}

// Watching reports whether looks already cover a PR, so that no one else needs to ask whether it changed.
func (s *Service) Watching(rawURL string) bool {
	l := s.live
	if l == nil {
		return false
	}
	repo, number, err := ParseURL(rawURL)
	if err != nil {
		return false
	}
	key := domain.PRWatchRef{Owner: repo.Owner, Name: repo.Name, Number: number}.Key()
	now := s.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	_, onScreen := l.onScreen(now)[key]
	state := l.states[key]
	return onScreen && state.mark != "" && !now.Before(l.pausedUntil) && now.Sub(state.looked) <= 2*l.interval
}

// look asks about refs in batches, each on its own, so one that is slow or fails does not hold up the others.
func (s *Service) look(ctx context.Context, refs []domain.PRWatchRef, now time.Time) {
	var wg sync.WaitGroup
	for batch := range slices.Chunk(refs, ports.MaxLivePRBatch) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer sentryobs.RecoverBackground()
			s.lookBatch(ctx, batch, now)
		}()
	}
	wg.Wait()
}

func (s *Service) lookBatch(ctx context.Context, refs []domain.PRWatchRef, now time.Time) {
	l := s.live
	l.spend(now)
	lookCtx, cancel := context.WithTimeout(ctx, lookTimeout)
	prs, allowance, err := l.Reader.FetchLivePRs(lookCtx, refs)
	cancel()
	if err != nil {
		if ctx.Err() == nil {
			l.Logger.Debug("pr live: look failed", "prs", len(refs), "err", err)
		}
		l.failed(refs, err, now)
		return
	}
	l.count(allowance, now)
	var changed []domain.PRWatchRef
	for _, ref := range refs {
		if l.sawChange(ref, prs[ref.Key()], now) {
			changed = append(changed, ref)
		} else if prs[ref.Key()].Read == ports.WatchedPRFound {
			s.confirm(ref.Key(), now)
		}
	}
	var wg sync.WaitGroup
	for batch := range slices.Chunk(changed, maxReadBatch) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer sentryobs.RecoverBackground()
			s.readChanged(ctx, batch, prs, now)
		}()
	}
	wg.Wait()
}

// sawChange schedules the next look and reports whether ref must be read in full.
func (l *live) sawChange(ref domain.PRWatchRef, pr ports.LivePR, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	state := l.states[ref.Key()]
	if pr.Read != ports.WatchedPRFound {
		state.next = now.Add(missingRetry)
		l.remember(ref.Key(), state)
		return false
	}
	changed := pr.Mark != state.mark || pr.Reviews != state.reviews || (pr.Merge != "" && pr.Merge != state.merge)
	state.looked, state.running = now, pr.Running
	if changed && (state.mark != "" || pr.Running) {
		state.changed = now
	}
	state.next = now.Add(l.interval)
	if l.interval == LookInterval && state.busy(now) {
		state.next = now.Add(busyLookInterval)
	}
	l.remember(ref.Key(), state)
	return changed
}

// forget has a PR that was read before, and is no longer cached, read again.
func (l *live) forget(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.states[key].mark != "" {
		delete(l.states, key)
	}
}

func (l *live) remember(key string, state liveState) {
	if _, ok := l.states[key]; !ok && len(l.states) >= maxLiveStates {
		oldest := ""
		for k, other := range l.states {
			if oldest == "" || other.looked.Before(l.states[oldest].looked) {
				oldest = k
			}
		}
		delete(l.states, oldest)
	}
	l.states[key] = state
}

// readChanged reads refs in full in one request.
func (s *Service) readChanged(ctx context.Context, refs []domain.PRWatchRef, prs ports.LivePRs, now time.Time) {
	l := s.live
	asks := make([]ports.SCMPRRef, len(refs))
	early := make([]bool, len(refs))
	for i, ref := range refs {
		asks[i] = ports.SCMPRRef{Repo: repoOf(ref), Number: ref.Number}
		l.mu.Lock()
		first := l.states[ref.Key()].mark == ""
		l.mu.Unlock()
		known, ok := s.lookup(ref.Key())
		if first || !ok || known.failure != failureNone {
			continue
		}
		if tracked, ok := l.tracked(ctx, known.preview.URL); ok {
			l.Refresher.RequestSessionRefresh(tracked.SessionID)
			early[i] = true
		}
	}
	l.spend(now)
	readCtx, cancel := context.WithTimeout(ctx, s.fetchTimeout)
	entries := s.read(readCtx, asks)
	cancel()
	var wg sync.WaitGroup
	for i, ref := range refs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer sentryobs.RecoverBackground()
			s.showChanged(ctx, ref, prs[ref.Key()], entries[i], early[i])
		}()
	}
	wg.Wait()
}

func (s *Service) showChanged(ctx context.Context, ref domain.PRWatchRef, pr ports.LivePR, entry cacheEntry, early bool) {
	l := s.live
	key := ref.Key()
	if entry.failure != failureNone {
		return
	}
	entry = s.store(key, entry)
	l.mu.Lock()
	state := l.states[key]
	first, reviews := state.mark == "", state.reviews != pr.Reviews
	state.mark, state.reviews, state.merged = pr.Mark, pr.Reviews, pr.Merged
	if pr.Merge != "" {
		state.merge = pr.Merge
	}
	l.remember(key, state)
	l.mu.Unlock()
	if tracked, ok := l.tracked(ctx, entry.preview.URL); ok {
		if reviews && !first {
			l.Refresher.RequestReviewRefresh(tracked.URL)
		}
		if !early && (!first || storedDiffers(tracked, entry.preview)) {
			l.Refresher.RequestSessionRefresh(tracked.SessionID)
		}
		if shownDiffers(tracked, entry.preview) {
			l.awaitStored(ctx, entry.preview)
		}
	}
	l.publish(entry.preview)
}

func repoOf(ref domain.PRWatchRef) ports.SCMRepo {
	return ports.SCMRepo{Provider: "github", Host: "github.com", Owner: ref.Owner, Name: ref.Name, Repo: ref.Owner + "/" + ref.Name}
}

// tracked returns the stored copy of a PR that belongs to a session.
func (l *live) tracked(ctx context.Context, url string) (domain.PullRequest, bool) {
	if l.Store == nil || l.Refresher == nil {
		return domain.PullRequest{}, false
	}
	pr, ok, err := l.Store.GetPR(ctx, url)
	return pr, err == nil && ok && pr.SessionID != ""
}

func (l *live) awaitStored(ctx context.Context, p Preview) {
	deadline := time.Now().Add(maxStoreWait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(storeWaitStep):
		}
		if stored, ok := l.tracked(ctx, p.URL); !ok || !shownDiffers(stored, p) {
			return
		}
	}
}

func storedDiffers(tracked domain.PullRequest, p Preview) bool {
	return shownDiffers(tracked, p) || tracked.HeadSHA != p.HeadSHA || !tracked.UpdatedAtProvider.Equal(p.UpdatedAt)
}

func shownDiffers(tracked domain.PullRequest, p Preview) bool {
	checks := ""
	if tracked.CI != domain.CIUnknown {
		checks = string(tracked.CI)
	}
	draft := tracked.Draft && !tracked.Merged && !tracked.Closed
	return tracked.Merged != (p.State == "merged") || tracked.Closed != (p.State == "closed") || draft != (p.State == "draft") ||
		checks != p.Checks || tracked.Title != p.Title
}

func (l *live) count(allowance ports.WatchAllowance, now time.Time) {
	if allowance.Limit <= 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.interval = LookInterval
	if allowance.Remaining < allowance.Limit/2 {
		l.interval = slowLookInterval
	}
	if allowance.Remaining < allowance.Limit/4 {
		l.pausedUntil = now.Add(refusedPause)
		if allowance.ResetAt.After(now) && allowance.ResetAt.Before(l.pausedUntil) {
			l.pausedUntil = allowance.ResetAt
		}
	}
}

// failed holds back every look after a refusal, and only these PRs after any other failure.
func (l *live) failed(refs []domain.PRWatchRef, err error, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var limited interface {
		GetRetryAfter() time.Duration
		GetResetAt() time.Time
	}
	if errors.As(err, &limited) {
		pause := refusedPause
		if after := max(limited.GetRetryAfter(), limited.GetResetAt().Sub(now)); after > 0 {
			pause = max(after, minRefusedPause)
		}
		l.pausedUntil = now.Add(pause)
		return
	}
	for _, ref := range refs {
		state := l.states[ref.Key()]
		state.next = now.Add(failedRetry)
		l.remember(ref.Key(), state)
	}
}
