package external

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// SubscriptionStore is what subscription management reads and writes.
type SubscriptionStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	CreateOrchestratorSubscription(ctx context.Context, sub domain.OrchestratorSubscription, items []domain.SubscriptionItem) (domain.OrchestratorSubscription, error)
	GetOrchestratorSubscription(ctx context.Context, id string) (domain.OrchestratorSubscription, bool, error)
	FindOpenOrchestratorSubscription(ctx context.Context, projectID domain.ProjectID, connector string, kind domain.SubscriptionTargetKind, target string) (domain.OrchestratorSubscription, bool, error)
	ListOrchestratorSubscriptions(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorSubscription, error)
	CountOpenOrchestratorSubscriptions(ctx context.Context, projectID domain.ProjectID) (int, error)
	CancelOrchestratorSubscription(ctx context.Context, id string, at time.Time) (bool, error)
	ListSubscriptionItems(ctx context.Context, ownerID string) ([]domain.SubscriptionItem, error)
}

// Subscriptions lets a V2 orchestrator subscribe to outside tools through their connectors, and anyone list what it subscribed to.
type Subscriptions struct {
	store    SubscriptionStore
	registry *Registry
	mode     func(context.Context) domain.OrchestratorMode
	now      func() time.Time
	// created runs after a subscription is made, so its connector looks at it soon.
	created func()
}

// NewSubscriptions constructs Subscriptions. now defaults to time.Now.
func NewSubscriptions(store SubscriptionStore, registry *Registry, mode func(context.Context) domain.OrchestratorMode, now func() time.Time) *Subscriptions {
	if now == nil {
		now = time.Now
	}
	return &Subscriptions{store: store, registry: registry, mode: mode, now: now}
}

// OnCreated calls fn after each new subscription.
func (s *Subscriptions) OnCreated(fn func()) { s.created = fn }

// Connectors describes every registered connector.
func (s *Subscriptions) Connectors(ctx context.Context) []ConnectorInfo {
	return s.registry.List(ctx)
}

// CreateSubscriptionInput subscribes to a connector's query; a query that names one item subscribes to that item.
type CreateSubscriptionInput struct {
	SessionID domain.SessionID
	Connector string
	Query     string
	// Changes lists event kinds without the connector prefix; empty means all.
	Changes  []string
	Interval time.Duration
}

// CreateResult is a subscription and the items it covers now, its baseline.
type CreateResult struct {
	Subscription domain.OrchestratorSubscription
	Items        []domain.SubscriptionItem
	// Existing is true when the project already had a subscription to the same target.
	Existing bool
}

// Create subscribes the calling orchestrator's project. Its first result is the baseline: nothing in it is news.
func (s *Subscriptions) Create(ctx context.Context, in CreateSubscriptionInput) (CreateResult, error) {
	caller, err := s.orchestrator(ctx, in.SessionID)
	if err != nil {
		return CreateResult{}, err
	}
	project, _, err := s.store.GetProject(ctx, string(caller.ProjectID))
	if err != nil {
		return CreateResult{}, errors.Errorf("read project %s config: %w", caller.ProjectID, err)
	}
	cfg := project.Config.External
	objectiveID := ""
	if project.Config.Identity != nil {
		objectiveID = domain.ObjectiveID(project.Config.Identity.Objective)
	}
	name := strings.TrimSpace(in.Connector)
	connector, ok := s.registry.Get(name)
	if !ok {
		return CreateResult{}, apierr.Invalid("UNKNOWN_CONNECTOR", fmt.Sprintf("There is no connector %q; run ao subscribe connectors to see them", name), nil)
	}
	if !cfg.ConnectorEnabled(name) {
		return CreateResult{}, apierr.Invalid("CONNECTOR_OFF", "The "+name+" connector is turned off in this orchestrator's settings (external)", nil)
	}
	query := strings.Join(strings.Fields(in.Query), " ")
	if query == "" || len(query) > 1000 {
		return CreateResult{}, apierr.Invalid("INVALID_SUBSCRIPTION", "A query of 1 to 1000 characters is required", nil)
	}
	changes, err := s.registry.ParseKinds(ctx, name, strings.Join(in.Changes, ","))
	if err != nil {
		return CreateResult{}, apierr.Invalid("INVALID_SUBSCRIPTION", err.Error(), nil)
	}
	for _, kind := range []domain.SubscriptionTargetKind{domain.SubscriptionTargetQuery, domain.SubscriptionTargetItem} {
		if existing, ok, err := s.store.FindOpenOrchestratorSubscription(ctx, caller.ProjectID, name, kind, query); err != nil || ok {
			if err != nil {
				return CreateResult{}, err
			}
			return s.existing(ctx, existing)
		}
	}
	count, err := s.store.CountOpenOrchestratorSubscriptions(ctx, caller.ProjectID)
	if err != nil {
		return CreateResult{}, err
	}
	if limit := cfg.MaxSubscriptionsOrDefault(); count >= limit {
		return CreateResult{}, apierr.Conflict("SUBSCRIPTION_LIMIT", fmt.Sprintf("This orchestrator already has %d subscriptions, the most it may have; cancel one first (ao subscribe cancel <id>)", limit), nil)
	}
	now := s.now().UTC()
	sub := domain.OrchestratorSubscription{
		ID: "sub_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12], ProjectID: caller.ProjectID, Connector: name,
		Target: query, Changes: changes, Status: domain.SubscriptionActive,
		CreatedBy: domain.SubscriptionByOrchestrator, CreatedBySessionID: caller.ID, ObjectiveID: objectiveID, CreatedAt: now,
	}
	if in.Interval > 0 {
		sub.PollInterval = cfg.ClampPollInterval(in.Interval)
	}
	base, err := connector.Subscribe(ctx, sub)
	if err != nil {
		return CreateResult{}, connectorError(name, err)
	}
	sub.TargetKind, sub.Target, sub.Delivery, sub.BaselineDone, sub.LastPolledAt = base.TargetKind, base.Target, base.Delivery, true, now
	if sub.Delivery == "" {
		sub.Delivery = domain.ExternalDeliveryPoll
	}
	if existing, ok, err := s.store.FindOpenOrchestratorSubscription(ctx, caller.ProjectID, name, sub.TargetKind, sub.Target); err != nil || ok {
		if err != nil {
			return CreateResult{}, err
		}
		return s.existing(ctx, existing)
	}
	items := make([]domain.SubscriptionItem, len(base.Items))
	for i, item := range base.Items {
		item.SubscriptionID, item.InQuery, item.FirstSeenAt, item.LastSeenAt = sub.ID, true, now, now
		items[i] = item
	}
	created, err := s.store.CreateOrchestratorSubscription(ctx, sub, items)
	if errors.Is(err, domain.ErrSubscriptionExists) {
		if existing, ok, findErr := s.store.FindOpenOrchestratorSubscription(ctx, caller.ProjectID, name, sub.TargetKind, sub.Target); findErr == nil && ok {
			return s.existing(ctx, existing)
		}
	}
	if err != nil {
		return CreateResult{}, err
	}
	if s.created != nil {
		s.created()
	}
	return CreateResult{Subscription: created, Items: items}, nil
}

func (s *Subscriptions) existing(ctx context.Context, sub domain.OrchestratorSubscription) (CreateResult, error) {
	items, err := s.store.ListSubscriptionItems(ctx, sub.ID)
	if err != nil {
		return CreateResult{}, err
	}
	current := items[:0]
	for _, item := range items {
		if item.InQuery {
			current = append(current, item)
		}
	}
	sub.ItemCount = len(current)
	return CreateResult{Subscription: sub, Items: current, Existing: true}, nil
}

func connectorError(name string, err error) error {
	if errors.Is(err, ErrCredentialsMissing) {
		return apierr.Invalid("CONNECTOR_CREDENTIALS_MISSING", "The "+name+" connector has no credentials: "+err.Error(), nil)
	}
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		return err
	}
	return apierr.Conflict("SUBSCRIPTION_CONNECTOR_FAILED", "The "+name+" connector could not set the subscription up: "+err.Error(), nil)
}

// List returns the subscriptions of the caller's project, only open ones unless all.
func (s *Subscriptions) List(ctx context.Context, sessionID domain.SessionID, all bool) ([]domain.OrchestratorSubscription, error) {
	caller, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	return s.ListProject(ctx, caller.ProjectID, all)
}

// ListProject returns a project's subscriptions, only open ones unless all.
func (s *Subscriptions) ListProject(ctx context.Context, projectID domain.ProjectID, all bool) ([]domain.OrchestratorSubscription, error) {
	subs, err := s.store.ListOrchestratorSubscriptions(ctx, projectID)
	if err != nil || all {
		return subs, err
	}
	open := subs[:0]
	for _, sub := range subs {
		if sub.Open() {
			open = append(open, sub)
		}
	}
	return open, nil
}

// Cancel cancels one of the caller's project's subscriptions.
func (s *Subscriptions) Cancel(ctx context.Context, sessionID domain.SessionID, id string) (domain.OrchestratorSubscription, error) {
	caller, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return domain.OrchestratorSubscription{}, err
	}
	sub, ok, err := s.store.GetOrchestratorSubscription(ctx, strings.TrimSpace(id))
	if err != nil {
		return domain.OrchestratorSubscription{}, err
	}
	if !ok || sub.ProjectID != caller.ProjectID {
		return domain.OrchestratorSubscription{}, apierr.NotFound("SUBSCRIPTION_NOT_FOUND", "Unknown subscription")
	}
	if connector, ok := s.registry.Get(sub.Connector); ok {
		if err := connector.Cancel(ctx, sub); err != nil {
			return domain.OrchestratorSubscription{}, connectorError(sub.Connector, err)
		}
	}
	canceled, err := s.store.CancelOrchestratorSubscription(ctx, sub.ID, s.now().UTC())
	if err != nil {
		return domain.OrchestratorSubscription{}, err
	}
	if !canceled {
		return domain.OrchestratorSubscription{}, apierr.Conflict("SUBSCRIPTION_NOT_OPEN", "The subscription is already canceled", nil)
	}
	sub, _, err = s.store.GetOrchestratorSubscription(ctx, sub.ID)
	return sub, err
}

func (s *Subscriptions) orchestrator(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	if s.mode == nil || s.mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return domain.SessionRecord{}, apierr.Invalid("SUBSCRIPTIONS_V2_ONLY", "Subscriptions are available in Orchestrator V2 only", nil)
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind != domain.KindOrchestrator || rec.ProjectID == "" {
		return domain.SessionRecord{}, apierr.Invalid("SUBSCRIPTION_ORCHESTRATOR_REQUIRED", "Only a project's orchestrator can subscribe", nil)
	}
	return rec, nil
}
