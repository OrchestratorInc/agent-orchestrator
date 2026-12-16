package github

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

// ConnectorName is the GitHub connector's registry name and event prefix.
const ConnectorName = "github"

// PROwners finds the session a pull request is attached to.
type PROwners interface {
	PRSubjectOwner(ctx context.Context, url string) (domain.PROwner, bool, error)
}

// Connector is GitHub as an Orchestrator connector. It polls today; a pushed stream would replace the poll loop here and nowhere else.
type Connector struct {
	reader pullRequests
	owners PROwners
	logger *slog.Logger
	mu     sync.Mutex
	loop   *external.PollLoop
}

var (
	_ external.Connector  = (*Connector)(nil)
	_ external.PollSource = (*Connector)(nil)
)

// pullRequests is how the connector reads GitHub: search, read pull requests, and check credentials.
type pullRequests interface {
	search(ctx context.Context, query string, limit int) ([]string, bool, error)
	read(ctx context.Context, refs []string, threadsMaxAge time.Duration) (prSnapshot, error)
	requireCredentials(ctx context.Context) error
}

// NewConnector returns the GitHub connector reading through p. owners and now are optional.
func NewConnector(p *Provider, owners PROwners, now func() time.Time, logger *slog.Logger) *Connector {
	return newConnector(newPRReader(p, now), owners, logger)
}

func newConnector(reader pullRequests, owners PROwners, logger *slog.Logger) *Connector {
	if logger == nil {
		logger = slog.Default()
	}
	return &Connector{reader: reader, owners: owners, logger: logger}
}

var githubKinds = []external.KindInfo{
	{Name: domain.ExternalItemAdded, Description: "A pull request appeared in a search you subscribed to.", Wake: true},
	{Name: domain.ExternalItemRemoved, Description: "A pull request left a search you subscribed to."},
	{Name: kindCommitsPushed, Description: "New commits were pushed to the pull request.", Wake: true, Coalesce: true},
	{Name: kindReviewSubmitted, Description: "Someone submitted a review.", Wake: true},
	{Name: kindThreadResolved, Description: "A review thread was resolved.", Wake: true},
	{Name: kindThreadUnresolved, Description: "A review thread was unresolved."},
	{Name: kindThreadReply, Description: "Someone replied on a review thread."},
	{Name: kindThreadOutdated, Description: "A review thread became outdated by new commits."},
	{Name: kindReviewRequested, Description: "A review was requested, including a request again after a review.", AboutUser: true, Wake: true},
	{Name: kindReviewDecisionChanged, Description: "The review decision changed.", Coalesce: true},
	{Name: kindCIChanged, Description: "CI finished passing or failing.", Wake: true, Coalesce: true},
	{Name: kindStateChanged, Description: "The pull request was merged, closed, reopened, or its draft state changed.", Wake: true, Coalesce: true},
	{Name: kindMergeConflict, Description: "The pull request has a merge conflict.", Wake: true},
}

var githubActions = []external.ActionInfo{
	{Name: "read_pr", Description: "Read a pull request's current state.", Risk: external.RiskRead},
	{Name: "draft_review_comment", Description: "Draft a review comment for the user to send (not available yet).", Risk: external.RiskDraft},
	{Name: "submit_review", Description: "Submit a review as the user (not available yet).", Risk: external.RiskActAsUser},
	{Name: "merge_pr", Description: "Merge a pull request as the user (not available yet).", Risk: external.RiskActAsUser},
}

// Name is github.
func (c *Connector) Name() string { return ConnectorName }

// Describe lists the GitHub connector's kinds and actions.
func (c *Connector) Describe() external.ConnectorInfo { return describe() }

func describe() external.ConnectorInfo {
	return external.ConnectorInfo{
		Name: ConnectorName, DisplayName: "GitHub", SubjectFormat: "github:owner/repo#123",
		QueryHelp: "A GitHub pull request search such as \"is:pr is:open review-requested:@me\" (@me is you), or one pull request as owner/repo#123.",
		Kinds:     githubKinds, Actions: githubActions,
	}
}

// Status reports missing GitHub credentials.
func (c *Connector) Status(ctx context.Context) error {
	if err := c.reader.requireCredentials(ctx); err != nil {
		return errors.New("GitHub credentials are missing: sign in with gh auth login or set GITHUB_TOKEN")
	}
	return nil
}

// ValidSubject reports an owner/repo#number reference.
func (c *Connector) ValidSubject(ref string) bool {
	_, _, _, ok := parsePRRef(ref)
	return ok
}

// Subscribe reads what a query covers now. A query that is one owner/repo#number reference subscribes to that pull request.
func (c *Connector) Subscribe(ctx context.Context, sub domain.OrchestratorSubscription) (external.Baseline, error) {
	base := external.Baseline{TargetKind: domain.SubscriptionTargetQuery, Target: strings.TrimSpace(sub.Target), Delivery: domain.ExternalDeliveryPoll}
	if owner, repo, number, ok := parsePRRef(strings.TrimPrefix(base.Target, ConnectorName+":")); ok {
		base.TargetKind, base.Target = domain.SubscriptionTargetItem, fmt.Sprintf("%s/%s#%d", owner, repo, number)
	}
	refs := []string{base.Target}
	if base.TargetKind == domain.SubscriptionTargetQuery {
		var err error
		if refs, _, err = c.reader.search(ctx, base.Target, domain.DefaultMaxQueryResults); err != nil {
			return external.Baseline{}, err
		}
	}
	if len(refs) == 0 {
		return base, nil
	}
	snap, err := c.reader.read(ctx, refs, domain.DefaultDetailPollInterval)
	if err != nil {
		return external.Baseline{}, err
	}
	for _, ref := range refs {
		item, ok := snap.Items[ref]
		if !ok {
			continue
		}
		data, err := json.Marshal(item)
		if err != nil {
			return external.Baseline{}, err
		}
		base.Items = append(base.Items, domain.SubscriptionItem{Subject: domain.ExternalSubject(ConnectorName, ref), Snapshot: data, Title: item.Title, URL: item.URL})
	}
	if base.TargetKind == domain.SubscriptionTargetItem && len(base.Items) == 0 {
		return external.Baseline{}, errors.Errorf("no pull request %s was found", base.Target)
	}
	return base, nil
}

// Cancel has nothing to stop: subscriptions are polled.
func (c *Connector) Cancel(context.Context, domain.OrchestratorSubscription) error { return nil }

// Run polls GitHub for host's targets until ctx ends.
func (c *Connector) Run(ctx context.Context, host external.Host) error {
	c.mu.Lock()
	c.loop = external.NewPollLoop(ConnectorName, host, c, external.RateLimitCooldown, c.logger)
	loop := c.loop
	c.mu.Unlock()
	return loop.Run(ctx)
}

// Poke makes the connector poll what is due now.
func (c *Connector) Poke() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.loop != nil {
		c.loop.Poke()
	}
}

// Read returns one pull request's current state.
func (c *Connector) Read(ctx context.Context, ref string) (json.RawMessage, error) {
	if !c.ValidSubject(ref) {
		return nil, errors.Errorf("%q is not an owner/repo#number reference", ref)
	}
	snap, err := c.reader.read(ctx, []string{ref}, 0)
	if err != nil {
		return nil, err
	}
	item, ok := snap.Items[ref]
	if !ok {
		return nil, errors.Errorf("no pull request %s was found", ref)
	}
	return json.Marshal(item)
}

// Do runs a declared action; only read_pr is available so far.
func (c *Connector) Do(ctx context.Context, action, ref string, approved bool) (json.RawMessage, error) {
	if err := external.CheckAction(describe(), action, approved); err != nil {
		return nil, err
	}
	if action == "read_pr" {
		return c.Read(ctx, ref)
	}
	return nil, errors.Errorf("%w %q: not available yet", external.ErrUnknownAction, action)
}

// List returns a query's pull requests.
func (c *Connector) List(ctx context.Context, sub domain.OrchestratorSubscription, limit int) ([]string, bool, error) {
	return c.reader.search(ctx, sub.Target, limit)
}

// Fetch reads pull requests, reading threads and reviews again only when they can have changed or are older than slowMaxAge.
func (c *Connector) Fetch(ctx context.Context, refs []string, slowMaxAge time.Duration) (external.Fetched, error) {
	snap, err := c.reader.read(ctx, refs, slowMaxAge)
	if err != nil {
		return external.Fetched{}, err
	}
	out := external.Fetched{Viewer: snap.Viewer, Items: map[string]external.FetchedItem{}, Missing: snap.Missing}
	for ref, item := range snap.Items {
		data, err := json.Marshal(item)
		if err != nil {
			return external.Fetched{}, err
		}
		out.Items[ref] = external.FetchedItem{Snapshot: data, Title: item.Title, URL: item.URL, UpdatedAt: item.UpdatedAt}
	}
	return out, nil
}

// Diff lists what changed on a pull request, and marks news its own worker already gets from Orchestrator.
func (c *Connector) Diff(ctx context.Context, _ string, old, next json.RawMessage, viewer string) []external.Change {
	var before, after prItem
	if json.Unmarshal(old, &before) != nil || json.Unmarshal(next, &after) != nil {
		return nil
	}
	changes := diffPR(before, after, viewer)
	if len(changes) == 0 || c.owners == nil || after.URL == "" {
		return changes
	}
	owner, ok, err := c.owners.PRSubjectOwner(ctx, after.URL)
	if err != nil || !ok || !owner.Live || !owner.Worker {
		return changes
	}
	for i := range changes {
		changes[i].SessionID = owner.SessionID
		changes[i].OwnerHandles = ownerHandles(changes[i], owner)
	}
	return changes
}

// ownerHandles reports news Orchestrator's own reactions already send the PR's worker: CI failures, merge conflicts and review feedback.
func ownerHandles(c external.Change, owner domain.PROwner) bool {
	switch c.Kind {
	case kindCIChanged:
		return owner.AutoFixCI && c.Payload["result"] == "failing"
	case kindMergeConflict:
		return owner.AutoFixCI
	case kindReviewSubmitted, kindThreadReply, kindThreadUnresolved:
		return owner.AutoFixReview
	}
	return false
}
