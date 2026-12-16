package external

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// CatchUpGap is how many intervals must be missed before an update counts as catching up.
const CatchUpGap = 3

// Change is one change a connector found on one item.
type Change struct {
	// Kind is the event kind without the connector prefix.
	Kind        string
	AboutViewer bool
	// State identifies the new state that defines the change; the dedupe key is built from it.
	State string
	// Summary is one line in the connector's own words, with no text from the outside tool.
	Summary string
	// Payload carries text from the outside tool, such as titles and logins; it reaches the orchestrator wrapped as data.
	Payload    map[string]any
	OccurredAt time.Time
	// SessionID is the worker the item is attached to; OwnerHandles is true when that worker already gets this news from Orchestrator.
	SessionID    domain.SessionID
	OwnerHandles bool
	// EndsSubject says why the item is over for its watches, such as "subject merged".
	EndsSubject string
}

// Target is one thing a connector keeps up to date: a subscription, or the subject of an external watch.
type Target struct {
	Subscription domain.OrchestratorSubscription
	Watch        domain.OrchestratorFollowUp
	Config       domain.ExternalConfig
}

// IsWatch reports a target that is an external watch's subject.
func (t Target) IsWatch() bool { return t.Subscription.ID == "" }

// OwnerID is the subscription or watch id its items are stored under.
func (t Target) OwnerID() string {
	if t.IsWatch() {
		return t.Watch.ID
	}
	return t.Subscription.ID
}

// ProjectID is the project the target belongs to.
func (t Target) ProjectID() domain.ProjectID {
	if t.IsWatch() {
		return t.Watch.ProjectID
	}
	return t.Subscription.ProjectID
}

// Interval is how often the target is brought up to date.
func (t Target) Interval() time.Duration {
	if t.IsWatch() {
		return t.Config.MinPollIntervalOrDefault()
	}
	return t.Config.ClampPollInterval(t.Subscription.PollInterval)
}

// WatchRef is a watch target's reference, the part of its subject after the connector.
func (t Target) WatchRef() string {
	_, ref, _ := domain.SplitExternalSubject(t.Watch.MatchSubject)
	return ref
}

// Wants reports whether the target keeps a change: a kind it asked for, a change that concerns the user, or the end of the subject so watches close.
func (t Target) Wants(c Change) bool {
	if c.AboutViewer || c.EndsSubject != "" {
		return true
	}
	if t.IsWatch() {
		kinds := t.Watch.ExternalKinds()
		return kinds == nil || slices.Contains(kinds, c.Kind)
	}
	return t.Subscription.Wants(c.Kind)
}

// SubjectChange is a change on one subject.
type SubjectChange struct {
	Subject string
	Change  Change
}

// Update is one connector update of one target: its items' new states and what changed.
type Update struct {
	Target  Target
	Adapter domain.ExternalDelivery
	Items   []domain.SubscriptionItem
	Removed []string
	Changes []SubjectChange
}

// Host is what Orchestrator offers a running connector.
type Host interface {
	// Targets lists the connector's open subscriptions and open watches on its subjects, in V2 only.
	Targets(ctx context.Context, connector string) ([]Target, error)
	Items(ctx context.Context, ownerID string) ([]domain.SubscriptionItem, error)
	ItemsBySubject(ctx context.Context, subject string) ([]domain.SubscriptionItem, error)
	// Apply stores an update's states and new events at once, then sends each new event to the wake filter.
	Apply(ctx context.Context, connector string, u Update) error
	// Failed records a target whose update failed; retrying says the connector will try again on its own.
	Failed(ctx context.Context, t Target, message string, retrying bool) error
	Now() time.Time
}

// HubStore is what the hub reads and writes.
type HubStore interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListOpenOrchestratorSubscriptions(ctx context.Context) ([]domain.OrchestratorSubscription, error)
	ListOpenExternalWatches(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListSubscriptionItems(ctx context.Context, ownerID string) ([]domain.SubscriptionItem, error)
	ListSubscriptionItemsBySubject(ctx context.Context, subject string) ([]domain.SubscriptionItem, error)
	ApplySubscriptionPoll(ctx context.Context, w domain.SubscriptionPollWrite) ([]domain.ExternalEvent, error)
	SetOrchestratorSubscriptionPolled(ctx context.Context, id string, at time.Time, lastError string, status domain.SubscriptionStatus, baselineDone bool) error
}

// HubDeps configures a Hub. Now, Logger and NewID are optional.
type HubDeps struct {
	Store    HubStore
	Registry *Registry
	Mode     func(context.Context) domain.OrchestratorMode
	// Emit receives each new external event after it is stored.
	Emit   func(context.Context, domain.ExternalEvent)
	Now    func() time.Time
	Logger *slog.Logger
	NewID  func() string
}

// Hub runs the registered connectors and stores what they report. It knows connectors only by name.
type Hub struct {
	d       HubDeps
	started time.Time
	mu      sync.Mutex
	// applied holds the targets updated since the daemon started; the first update of each may be a catch-up.
	applied map[string]bool
}

// NewHub constructs a Hub.
func NewHub(d HubDeps) *Hub {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	if d.NewID == nil {
		d.NewID = func() string { return "xe_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16] }
	}
	return &Hub{d: d, started: d.Now().UTC(), applied: map[string]bool{}}
}

// Start runs every registered connector until ctx ends, and returns the signal that all of them stopped.
func (h *Hub) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	var wg sync.WaitGroup
	for _, name := range h.d.Registry.Names() {
		c, _ := h.d.Registry.Get(name)
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := c.Run(ctx, h); err != nil && ctx.Err() == nil {
				h.d.Logger.Warn("external connector stopped", "connector", name, "error", err)
			}
		}()
	}
	go func() { wg.Wait(); close(done) }()
	return done
}

// Now is the hub's clock.
func (h *Hub) Now() time.Time { return h.d.Now().UTC() }

// Targets lists a connector's open subscriptions and the open watches on its subjects.
func (h *Hub) Targets(ctx context.Context, connector string) ([]Target, error) {
	if h.d.Mode == nil || h.d.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return nil, nil
	}
	subs, err := h.d.Store.ListOpenOrchestratorSubscriptions(ctx)
	if err != nil {
		return nil, err
	}
	var out []Target
	for _, sub := range subs {
		if sub.Connector != connector || sub.Status == domain.SubscriptionPaused {
			continue
		}
		cfg, err := h.config(ctx, sub.ProjectID)
		if err != nil {
			return nil, err
		}
		if cfg.ConnectorEnabled(connector) {
			out = append(out, Target{Subscription: sub, Config: cfg})
		}
	}
	watches, err := h.d.Store.ListOpenExternalWatches(ctx, "")
	if err != nil {
		return nil, err
	}
	for _, w := range watches {
		name, _, ok := domain.SplitExternalSubject(w.MatchSubject)
		if !ok || name != connector {
			continue
		}
		cfg, err := h.config(ctx, w.ProjectID)
		if err != nil {
			return nil, err
		}
		if cfg.ConnectorEnabled(connector) {
			out = append(out, Target{Watch: w, Config: cfg})
		}
	}
	return out, nil
}

// Items returns what a subscription or watch last stored.
func (h *Hub) Items(ctx context.Context, ownerID string) ([]domain.SubscriptionItem, error) {
	return h.d.Store.ListSubscriptionItems(ctx, ownerID)
}

// ItemsBySubject returns every stored copy of a subject, newest first.
func (h *Hub) ItemsBySubject(ctx context.Context, subject string) ([]domain.SubscriptionItem, error) {
	return h.d.Store.ListSubscriptionItemsBySubject(ctx, subject)
}

// Apply stores an update and routes its new events.
func (h *Hub) Apply(ctx context.Context, connector string, u Update) error {
	now := h.Now()
	t := u.Target
	h.mu.Lock()
	catchUp := h.catchUp(t, now)
	h.mu.Unlock()
	w := domain.SubscriptionPollWrite{
		OwnerID: t.OwnerID(), Subscription: !t.IsWatch(), PolledAt: now, Status: domain.SubscriptionActive, BaselineDone: true,
		Items: u.Items, Removed: u.Removed,
	}
	adapter := u.Adapter
	if adapter == "" {
		adapter = domain.ExternalDeliveryPoll
	}
	for _, sc := range u.Changes {
		c := sc.Change
		if !t.Wants(c) {
			continue
		}
		occurred := c.OccurredAt
		if occurred.IsZero() {
			occurred = now
		}
		w.Events = append(w.Events, domain.ExternalEvent{
			ID: h.d.NewID(), ProjectID: t.ProjectID(), Adapter: adapter, Connector: connector, SubscriptionID: t.Subscription.ID,
			Kind: domain.ExternalEventKind(connector, c.Kind), Subject: sc.Subject, AboutViewer: c.AboutViewer,
			SessionID: c.SessionID, OwnerHandles: c.OwnerHandles, EndsSubject: c.EndsSubject,
			DedupeKey: domain.ExternalDedupeKey(sc.Subject, c.Kind, c.State), Summary: c.Summary,
			Payload: domain.TrimExternalPayload(c.Payload), OccurredAt: occurred, ReceivedAt: now, CatchUp: catchUp,
		})
	}
	inserted, err := h.d.Store.ApplySubscriptionPoll(ctx, w)
	if err != nil {
		return err
	}
	h.mu.Lock()
	h.applied[t.OwnerID()] = true
	h.mu.Unlock()
	for _, e := range inserted {
		if h.d.Emit != nil {
			h.d.Emit(ctx, e)
		}
	}
	return nil
}

// catchUp reports an update that brings in changes missed while Orchestrator was not running or not updating.
func (h *Hub) catchUp(t Target, now time.Time) bool {
	first, onStart := !h.applied[t.OwnerID()], t.Config.CatchUpOnStartOrDefault()
	if t.IsWatch() {
		return first && onStart && t.Watch.CreatedAt.Before(h.started)
	}
	sub := t.Subscription
	if !sub.BaselineDone {
		return false
	}
	gap := !sub.LastPolledAt.IsZero() && now.Sub(sub.LastPolledAt) > CatchUpGap*t.Interval()
	return gap || (first && onStart && sub.CreatedAt.Before(h.started))
}

// Failed records a failed update of a subscription.
func (h *Hub) Failed(ctx context.Context, t Target, message string, retrying bool) error {
	if t.IsWatch() {
		return nil
	}
	status := domain.SubscriptionError
	if retrying {
		status = domain.SubscriptionActive
	}
	if len(message) > 300 {
		message = message[:300]
	}
	return h.d.Store.SetOrchestratorSubscriptionPolled(ctx, t.Subscription.ID, h.Now(), message, status, t.Subscription.BaselineDone)
}

func (h *Hub) config(ctx context.Context, id domain.ProjectID) (domain.ExternalConfig, error) {
	project, _, err := h.d.Store.GetProject(ctx, string(id))
	if err != nil {
		return domain.ExternalConfig{}, errors.Errorf("read project %s config: %w", id, err)
	}
	return project.Config.External, nil
}
