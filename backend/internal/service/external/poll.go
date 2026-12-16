package external

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// PollSource is what a connector that polls gives the shared poll loop.
type PollSource interface {
	// List returns the references a query subscription covers now, and whether the query names the signed-in user.
	List(ctx context.Context, sub domain.OrchestratorSubscription, limit int) ([]string, bool, error)
	// Fetch reads the current state of items, each once however many targets cover it.
	Fetch(ctx context.Context, refs []string, slowMaxAge time.Duration) (Fetched, error)
	// Diff lists the changes between two states of one item that Fetch returned.
	Diff(ctx context.Context, ref string, old, next json.RawMessage, viewer string) []Change
}

// Fetched is the current state of the items asked for.
type Fetched struct {
	Viewer  string
	Items   map[string]FetchedItem
	Missing []string
}

// FetchedItem is one item's current state, in the connector's own form, and how people name it.
type FetchedItem struct {
	Snapshot  json.RawMessage
	Title     string
	URL       string
	UpdatedAt time.Time
}

// PollLoop brings a polling connector's targets up to date. It fetches each item once per pass and backs off after a rate limit.
type PollLoop struct {
	connector string
	host      Host
	source    PollSource
	// rateLimit returns the cooldown a provider error asks for, if it is a rate limit.
	rateLimit func(now time.Time, err error) (time.Duration, bool)
	logger    *slog.Logger
	mu        sync.Mutex
	polled    map[string]time.Time
	cooldown  time.Time
	poke      chan struct{}
}

// NewPollLoop constructs a PollLoop for a connector. rateLimit may be nil.
func NewPollLoop(connector string, host Host, source PollSource, rateLimit func(time.Time, error) (time.Duration, bool), logger *slog.Logger) *PollLoop {
	if rateLimit == nil {
		rateLimit = func(time.Time, error) (time.Duration, bool) { return 0, false }
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &PollLoop{connector: connector, host: host, source: source, rateLimit: rateLimit, logger: logger, polled: map[string]time.Time{}, poke: make(chan struct{}, 1)}
}

// Run polls until ctx ends.
func (l *PollLoop) Run(ctx context.Context) error {
	for {
		if err := l.Tick(ctx); err != nil && ctx.Err() == nil {
			l.logger.Warn("external poll", "connector", l.connector, "error", err)
		}
		timer := time.NewTimer(l.next(ctx))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		case <-l.poke:
			timer.Stop()
		}
	}
}

// Poke makes the loop poll what is due now.
func (l *PollLoop) Poke() {
	select {
	case l.poke <- struct{}{}:
	default:
	}
}

func (l *PollLoop) next(ctx context.Context) time.Duration {
	wait := domain.DefaultMinPollInterval
	targets, err := l.host.Targets(ctx, l.connector)
	if err != nil {
		return wait
	}
	for _, t := range targets {
		wait = min(wait, t.Config.MinPollIntervalOrDefault())
	}
	return wait
}

type pollTarget struct {
	Target
	refs        []string
	namesViewer bool
	items       []domain.SubscriptionItem
	err         error
}

// Tick polls every target that is due.
func (l *PollLoop) Tick(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.host.Now()
	if now.Before(l.cooldown) {
		return nil
	}
	all, err := l.host.Targets(ctx, l.connector)
	if err != nil {
		return err
	}
	var due []*pollTarget
	for _, t := range all {
		last, seen := l.polled[t.OwnerID()]
		if !seen && !t.IsWatch() {
			last = t.Subscription.LastPolledAt
		}
		if !last.IsZero() && now.Sub(last) < t.Interval() {
			continue
		}
		due = append(due, &pollTarget{Target: t})
	}
	if len(due) == 0 {
		return nil
	}
	var refs []string
	addRef := func(ref string) {
		if !slices.Contains(refs, ref) {
			refs = append(refs, ref)
		}
	}
	slowMaxAge := domain.DefaultDetailPollInterval
	for _, t := range due {
		slowMaxAge = min(slowMaxAge, t.Config.DetailPollIntervalOrDefault())
		if t.IsWatch() {
			t.refs = []string{t.WatchRef()}
			addRef(t.refs[0])
			continue
		}
		if t.Subscription.TargetKind == domain.SubscriptionTargetItem {
			t.refs = []string{t.Subscription.Target}
		} else {
			t.refs, t.namesViewer, t.err = l.source.List(ctx, t.Subscription, t.Config.MaxQueryResultsOrDefault())
			if t.err != nil {
				if l.limited(now, t.err) {
					return l.fail(ctx, due, now, t.err)
				}
				continue
			}
		}
		t.items, err = l.host.Items(ctx, t.OwnerID())
		if err != nil {
			return err
		}
		for _, ref := range t.refs {
			addRef(ref)
		}
		for _, item := range t.items {
			if _, ref, ok := domain.SplitExternalSubject(item.Subject); ok && item.InQuery {
				addRef(ref)
			}
		}
	}
	var fetched Fetched
	if len(refs) > 0 {
		fetched, err = l.source.Fetch(ctx, refs, slowMaxAge)
		if err != nil {
			l.limited(now, err)
			return l.fail(ctx, due, now, err)
		}
	}
	var errs []error
	for _, t := range due {
		if t.err != nil {
			errs = append(errs, l.fail(ctx, []*pollTarget{t}, now, t.err))
			continue
		}
		var u Update
		if t.IsWatch() {
			u, err = l.watchUpdate(ctx, t, fetched, now)
		} else {
			u = l.subscriptionUpdate(ctx, t, fetched, now)
		}
		if err == nil {
			err = l.host.Apply(ctx, l.connector, u)
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		l.polled[t.OwnerID()] = now
	}
	return errors.Join(errs...)
}

func (l *PollLoop) subscriptionUpdate(ctx context.Context, t *pollTarget, fetched Fetched, now time.Time) Update {
	sub := t.Subscription
	u := Update{Target: t.Target, Adapter: domain.ExternalDeliveryPoll}
	known := map[string]domain.SubscriptionItem{}
	for _, item := range t.items {
		known[item.Subject] = item
	}
	current := map[string]bool{}
	for _, ref := range t.refs {
		state, ok := fetched.Items[ref]
		if !ok {
			continue
		}
		subject := domain.ExternalSubject(l.connector, ref)
		current[subject] = true
		item := domain.SubscriptionItem{SubscriptionID: sub.ID, Subject: subject, Snapshot: state.Snapshot, InQuery: true, FirstSeenAt: now, LastSeenAt: now}
		if prev, had := known[subject]; had {
			item.FirstSeenAt = prev.FirstSeenAt
			u.Changes = append(u.Changes, subjectChanges(subject, l.source.Diff(ctx, ref, prev.Snapshot, state.Snapshot, fetched.Viewer))...)
		} else if sub.TargetKind == domain.SubscriptionTargetQuery {
			u.Changes = append(u.Changes, SubjectChange{Subject: subject, Change: Change{
				Kind: domain.ExternalItemAdded, AboutViewer: t.namesViewer, State: "added@" + state.UpdatedAt.UTC().Format(time.RFC3339),
				Summary: "new in your subscription", Payload: map[string]any{"title": state.Title, "url": state.URL}, OccurredAt: state.UpdatedAt,
			}})
		}
		u.Items = append(u.Items, item)
	}
	if sub.TargetKind != domain.SubscriptionTargetQuery {
		return u
	}
	for _, prev := range t.items {
		if current[prev.Subject] {
			continue
		}
		_, ref, _ := domain.SplitExternalSubject(prev.Subject)
		updated := prev.LastSeenAt
		if state, ok := fetched.Items[ref]; ok {
			u.Changes = append(u.Changes, subjectChanges(prev.Subject, l.source.Diff(ctx, ref, prev.Snapshot, state.Snapshot, fetched.Viewer))...)
			updated = state.UpdatedAt
		}
		u.Changes = append(u.Changes, SubjectChange{Subject: prev.Subject, Change: Change{
			Kind: domain.ExternalItemRemoved, State: "removed@" + updated.UTC().Format(time.RFC3339), Summary: "left your subscription's results",
			EndsSubject: "subject left the query", OccurredAt: updated,
		}})
		u.Removed = append(u.Removed, prev.Subject)
	}
	return u
}

// watchUpdate brings a watch's own copy of its subject up to date, so a watch hears about its item whether or not a subscription covers it.
func (l *PollLoop) watchUpdate(ctx context.Context, t *pollTarget, fetched Fetched, now time.Time) (Update, error) {
	u := Update{Target: t.Target, Adapter: domain.ExternalDeliveryPoll}
	ref := t.refs[0]
	state, ok := fetched.Items[ref]
	if !ok {
		return u, nil
	}
	subject := t.Watch.MatchSubject
	items, err := l.host.Items(ctx, t.OwnerID())
	if err != nil {
		return u, err
	}
	var prev *domain.SubscriptionItem
	if len(items) > 0 {
		prev = &items[0]
	} else {
		// A first poll compares with the newest copy a subscription stored before the watch was set, so nothing in between is lost.
		copies, err := l.host.ItemsBySubject(ctx, subject)
		if err != nil {
			return u, err
		}
		for i := range copies {
			if !copies[i].LastSeenAt.Before(t.Watch.CreatedAt.Add(-CatchUpGap * t.Interval())) {
				prev = &copies[i]
				break
			}
		}
	}
	item := domain.SubscriptionItem{SubscriptionID: t.Watch.ID, Subject: subject, Snapshot: state.Snapshot, InQuery: true, FirstSeenAt: now, LastSeenAt: now}
	if prev != nil {
		if prev.SubscriptionID == t.Watch.ID {
			item.FirstSeenAt = prev.FirstSeenAt
		}
		u.Changes = subjectChanges(subject, l.source.Diff(ctx, ref, prev.Snapshot, state.Snapshot, fetched.Viewer))
	}
	u.Items = []domain.SubscriptionItem{item}
	return u, nil
}

func subjectChanges(subject string, changes []Change) []SubjectChange {
	out := make([]SubjectChange, len(changes))
	for i, c := range changes {
		out[i] = SubjectChange{Subject: subject, Change: c}
	}
	return out
}

func (l *PollLoop) limited(now time.Time, err error) bool {
	cooldown, ok := l.rateLimit(now, err)
	if ok {
		l.cooldown = now.Add(cooldown)
	}
	return ok
}

func (l *PollLoop) fail(ctx context.Context, targets []*pollTarget, now time.Time, cause error) error {
	message := cause.Error()
	retrying := false
	if now.Before(l.cooldown) {
		message, retrying = "rate limited; polling resumes at "+l.cooldown.Local().Format("15:04"), true
	} else if errors.Is(cause, ErrCredentialsMissing) {
		message = "credentials are missing"
	}
	errs := make([]error, 0, len(targets)+1)
	errs = append(errs, cause)
	for _, t := range targets {
		l.polled[t.OwnerID()] = now
		errs = append(errs, l.host.Failed(ctx, t.Target, message, retrying))
	}
	return errors.Join(errs...)
}

type rateLimitedError interface {
	GetRetryAfter() time.Duration
	GetResetAt() time.Time
}

// Rate-limit cooldown bounds, the same the SCM observer uses.
const (
	minRateLimitCooldown = 30 * time.Second
	maxRateLimitCooldown = 10 * time.Minute
)

// RateLimitCooldown is how long to wait after a provider rate limit: its Retry-After, else its reset time, else a minute.
func RateLimitCooldown(now time.Time, err error) (time.Duration, bool) {
	var rl rateLimitedError
	if !errors.As(err, &rl) {
		return 0, false
	}
	d := time.Minute
	if ra := rl.GetRetryAfter(); ra > 0 {
		d = ra
	} else if reset := rl.GetResetAt(); !reset.IsZero() && reset.After(now) {
		d = reset.Sub(now)
	}
	return min(max(d, minRateLimitCooldown), maxRateLimitCooldown), true
}
