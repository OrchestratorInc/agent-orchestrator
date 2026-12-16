// Package externaltest provides a fake connector, used only in tests, that proves the connector framework is generic.
package externaltest

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

// Name is the fake connector's registry name.
const Name = "tickets"

// Ticket is one item of the fake tracker.
type Ticket struct {
	Ref       string    `json:"ref"`
	Title     string    `json:"title"`
	Status    string    `json:"status"`
	Comments  int       `json:"comments"`
	UpdatedAt time.Time `json:"updatedAt"`
}

var ticketRef = regexp.MustCompile(`^[A-Z]+-\d+$`)

// Tickets is a scripted ticket tracker: a test sets the tickets and what each query returns.
type Tickets struct {
	mu      sync.Mutex
	tickets map[string]Ticket
	queries map[string][]string
	// Err makes every read fail until cleared.
	Err error
	// Fetches counts reads of each ticket.
	Fetches map[string]int
}

var (
	_ external.Connector  = (*Tickets)(nil)
	_ external.PollSource = (*Tickets)(nil)
)

// New returns an empty tracker.
func New() *Tickets {
	return &Tickets{tickets: map[string]Ticket{}, queries: map[string][]string{}, Fetches: map[string]int{}}
}

// Set stores a ticket.
func (t *Tickets) Set(ticket Ticket) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.tickets[ticket.Ref] = ticket
}

// Update changes a ticket.
func (t *Tickets) Update(ref string, fn func(*Ticket)) {
	t.mu.Lock()
	defer t.mu.Unlock()
	ticket := t.tickets[ref]
	fn(&ticket)
	t.tickets[ref] = ticket
}

// SetQuery sets what a query returns.
func (t *Tickets) SetQuery(query string, refs ...string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.queries[query] = refs
}

// Name is tickets.
func (t *Tickets) Name() string { return Name }

// Describe lists two kinds and one read.
func (t *Tickets) Describe() external.ConnectorInfo {
	return external.ConnectorInfo{
		Name: Name, DisplayName: "Tickets", SubjectFormat: "tickets:ABC-123", QueryHelp: "A saved query name, or one ticket such as ABC-123.",
		Kinds: []external.KindInfo{
			{Name: "status_changed", Description: "A ticket's status changed.", Wake: true, Coalesce: true},
			{Name: "commented", Description: "Someone commented on a ticket."},
		},
		Actions: []external.ActionInfo{{Name: "read_ticket", Description: "Read a ticket.", Risk: external.RiskRead}},
	}
}

// Status is always fine.
func (t *Tickets) Status(context.Context) error { return nil }

// ValidSubject accepts ABC-123.
func (t *Tickets) ValidSubject(ref string) bool { return ticketRef.MatchString(ref) }

// Subscribe reads a query or one ticket.
func (t *Tickets) Subscribe(ctx context.Context, sub domain.OrchestratorSubscription) (external.Baseline, error) {
	base := external.Baseline{TargetKind: domain.SubscriptionTargetQuery, Target: sub.Target, Delivery: domain.ExternalDeliveryPoll}
	refs := []string{sub.Target}
	if t.ValidSubject(sub.Target) {
		base.TargetKind = domain.SubscriptionTargetItem
	} else {
		var err error
		if refs, _, err = t.List(ctx, sub, 0); err != nil {
			return external.Baseline{}, err
		}
	}
	fetched, err := t.Fetch(ctx, refs, 0)
	if err != nil {
		return external.Baseline{}, err
	}
	for _, ref := range refs {
		if item, ok := fetched.Items[ref]; ok {
			base.Items = append(base.Items, domain.SubscriptionItem{Subject: domain.ExternalSubject(Name, ref), Snapshot: item.Snapshot, Title: item.Title})
		}
	}
	return base, nil
}

// Cancel has nothing to stop.
func (t *Tickets) Cancel(context.Context, domain.OrchestratorSubscription) error { return nil }

// Run polls through the shared poll loop.
func (t *Tickets) Run(ctx context.Context, host external.Host) error {
	return external.NewPollLoop(Name, host, t, nil, nil).Run(ctx)
}

// Read returns one ticket.
func (t *Tickets) Read(ctx context.Context, ref string) (json.RawMessage, error) {
	fetched, err := t.Fetch(ctx, []string{ref}, 0)
	if err != nil {
		return nil, err
	}
	item, ok := fetched.Items[ref]
	if !ok {
		return nil, errors.Errorf("no ticket %s", ref)
	}
	return item.Snapshot, nil
}

// Do runs read_ticket.
func (t *Tickets) Do(ctx context.Context, action, ref string, approved bool) (json.RawMessage, error) {
	if err := external.CheckAction(t.Describe(), action, approved); err != nil {
		return nil, err
	}
	return t.Read(ctx, ref)
}

// List returns a query's tickets.
func (t *Tickets) List(_ context.Context, sub domain.OrchestratorSubscription, _ int) ([]string, bool, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.Err != nil {
		return nil, false, t.Err
	}
	return slices.Clone(t.queries[sub.Target]), false, nil
}

// Fetch reads tickets.
func (t *Tickets) Fetch(_ context.Context, refs []string, _ time.Duration) (external.Fetched, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.Err != nil {
		return external.Fetched{}, t.Err
	}
	out := external.Fetched{Items: map[string]external.FetchedItem{}}
	for _, ref := range refs {
		t.Fetches[ref]++
		ticket, ok := t.tickets[ref]
		if !ok {
			out.Missing = append(out.Missing, ref)
			continue
		}
		data, _ := json.Marshal(ticket)
		out.Items[ref] = external.FetchedItem{Snapshot: data, Title: ticket.Title, UpdatedAt: ticket.UpdatedAt}
	}
	return out, nil
}

// Diff finds status changes and new comments.
func (t *Tickets) Diff(_ context.Context, _ string, old, next json.RawMessage, _ string) []external.Change {
	var before, after Ticket
	if json.Unmarshal(old, &before) != nil || json.Unmarshal(next, &after) != nil {
		return nil
	}
	var out []external.Change
	if before.Status != after.Status {
		c := external.Change{Kind: "status_changed", State: after.Status + "@" + after.UpdatedAt.UTC().Format(time.RFC3339),
			Summary: "status changed", Payload: map[string]any{"status": after.Status}}
		if after.Status == "done" {
			c.EndsSubject = "subject done"
		}
		out = append(out, c)
	}
	if after.Comments > before.Comments {
		out = append(out, external.Change{Kind: "commented", State: strconv.Itoa(after.Comments), Summary: "new comment"})
	}
	return out
}

// RateLimit is a provider rate-limit error with a retry hint.
type RateLimit struct{ RetryAfter time.Duration }

func (e *RateLimit) Error() string { return "rate limited" }

// GetRetryAfter is the retry hint.
func (e *RateLimit) GetRetryAfter() time.Duration { return e.RetryAfter }

// GetResetAt is unknown.
func (e *RateLimit) GetResetAt() time.Time { return time.Time{} }
