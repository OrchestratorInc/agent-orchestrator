package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// CreateOrchestratorSubscription stores a subscription and its baseline items together.
func (s *Store) CreateOrchestratorSubscription(ctx context.Context, sub domain.OrchestratorSubscription, items []domain.SubscriptionItem) (domain.OrchestratorSubscription, error) {
	changes, err := json.Marshal(nonNilKinds(sub.Changes))
	if err != nil {
		return domain.OrchestratorSubscription{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var created domain.OrchestratorSubscription
	err = s.inTx(ctx, "create subscription", func(q *gen.Queries) error {
		if _, err := q.GetOpenOrchestratorSubscriptionByTarget(ctx, gen.GetOpenOrchestratorSubscriptionByTargetParams{
			ProjectID: string(sub.ProjectID), Connector: sub.Connector, TargetKind: string(sub.TargetKind), Target: sub.Target,
		}); err == nil {
			return domain.ErrSubscriptionExists
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var interval sql.NullInt64
		if sub.PollInterval > 0 {
			interval = sql.NullInt64{Int64: int64(sub.PollInterval / time.Second), Valid: true}
		}
		row, err := q.CreateOrchestratorSubscription(ctx, gen.CreateOrchestratorSubscriptionParams{
			ID: sub.ID, ProjectID: string(sub.ProjectID), Connector: sub.Connector, Delivery: string(sub.Delivery),
			TargetKind: string(sub.TargetKind), Target: sub.Target, Changes: string(changes), PollIntervalSeconds: interval,
			Status: string(sub.Status), LastPolledAt: nullTime(sub.LastPolledAt.UTC()), LastError: sub.LastError,
			BaselineDone: boolInt(sub.BaselineDone), CreatedBy: string(sub.CreatedBy), CreatedBySessionID: string(sub.CreatedBySessionID),
			ObjectiveID: nullString(sub.ObjectiveID), CreatedAt: sub.CreatedAt.UTC(),
		})
		if err != nil {
			return err
		}
		for _, item := range items {
			if err := upsertItem(ctx, q, sub.ID, item); err != nil {
				return err
			}
		}
		created = subscriptionFromGen(row)
		created.ItemCount = len(items)
		return nil
	})
	if err != nil {
		if errors.Is(err, domain.ErrSubscriptionExists) {
			return domain.OrchestratorSubscription{}, domain.ErrSubscriptionExists
		}
		return domain.OrchestratorSubscription{}, errors.Errorf("create subscription %s: %w", sub.ID, err)
	}
	return created, nil
}

// GetOrchestratorSubscription returns one subscription.
func (s *Store) GetOrchestratorSubscription(ctx context.Context, id string) (domain.OrchestratorSubscription, bool, error) {
	row, err := s.qr.GetOrchestratorSubscription(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.OrchestratorSubscription{}, false, nil
	}
	if err != nil {
		return domain.OrchestratorSubscription{}, false, errors.Errorf("get subscription %s: %w", id, err)
	}
	return subscriptionFromGen(row), true, nil
}

// FindOpenOrchestratorSubscription returns a project's open subscription to a target.
func (s *Store) FindOpenOrchestratorSubscription(ctx context.Context, projectID domain.ProjectID, connector string, kind domain.SubscriptionTargetKind, target string) (domain.OrchestratorSubscription, bool, error) {
	row, err := s.qr.GetOpenOrchestratorSubscriptionByTarget(ctx, gen.GetOpenOrchestratorSubscriptionByTargetParams{
		ProjectID: string(projectID), Connector: connector, TargetKind: string(kind), Target: target,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.OrchestratorSubscription{}, false, nil
	}
	if err != nil {
		return domain.OrchestratorSubscription{}, false, errors.Errorf("find subscription: %w", err)
	}
	return subscriptionFromGen(row), true, nil
}

// ListOrchestratorSubscriptions returns a project's subscriptions with their item counts, oldest first.
func (s *Store) ListOrchestratorSubscriptions(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorSubscription, error) {
	rows, err := s.qr.ListOrchestratorSubscriptionsByProject(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("list subscriptions of %s: %w", projectID, err)
	}
	counts, err := s.qr.CountSubscriptionItemsByProject(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("count subscription items of %s: %w", projectID, err)
	}
	byID := map[string]int{}
	for _, c := range counts {
		byID[c.SubscriptionID] = int(c.Items)
	}
	out := make([]domain.OrchestratorSubscription, len(rows))
	for i, row := range rows {
		out[i] = subscriptionFromGen(row)
		out[i].ItemCount = byID[row.ID]
	}
	return out, nil
}

// ListOpenOrchestratorSubscriptions returns every subscription that is not canceled.
func (s *Store) ListOpenOrchestratorSubscriptions(ctx context.Context) ([]domain.OrchestratorSubscription, error) {
	rows, err := s.qr.ListOpenOrchestratorSubscriptions(ctx)
	if err != nil {
		return nil, errors.Errorf("list open subscriptions: %w", err)
	}
	out := make([]domain.OrchestratorSubscription, len(rows))
	for i, row := range rows {
		out[i] = subscriptionFromGen(row)
	}
	return out, nil
}

// CountOpenOrchestratorSubscriptions counts a project's subscriptions that are not canceled.
func (s *Store) CountOpenOrchestratorSubscriptions(ctx context.Context, projectID domain.ProjectID) (int, error) {
	n, err := s.qr.CountOpenOrchestratorSubscriptions(ctx, string(projectID))
	if err != nil {
		return 0, errors.Errorf("count subscriptions of %s: %w", projectID, err)
	}
	return int(n), nil
}

// CancelOrchestratorSubscription cancels a subscription and forgets its items; false when it was already canceled.
func (s *Store) CancelOrchestratorSubscription(ctx context.Context, id string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	canceled := false
	err := s.inTx(ctx, "cancel subscription", func(q *gen.Queries) error {
		n, err := q.CancelOrchestratorSubscription(ctx, gen.CancelOrchestratorSubscriptionParams{ClosedAt: nullTime(at.UTC()), ID: id})
		if err != nil || n == 0 {
			return err
		}
		canceled = true
		return q.DeleteSubscriptionItems(ctx, id)
	})
	if err != nil {
		return false, errors.Errorf("cancel subscription %s: %w", id, err)
	}
	return canceled, nil
}

// SetOrchestratorSubscriptionPolled records a poll that stored nothing else, such as a failed one.
func (s *Store) SetOrchestratorSubscriptionPolled(ctx context.Context, id string, at time.Time, lastError string, status domain.SubscriptionStatus, baselineDone bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.qw.SetOrchestratorSubscriptionPolled(ctx, gen.SetOrchestratorSubscriptionPolledParams{
		LastPolledAt: nullTime(at.UTC()), LastError: lastError, Status: string(status), BaselineDone: boolInt(baselineDone), ID: id,
	})
	if err != nil {
		return errors.Errorf("record poll of subscription %s: %w", id, err)
	}
	return nil
}

// ListSubscriptionItems returns the items a subscription or an external watch tracks.
func (s *Store) ListSubscriptionItems(ctx context.Context, ownerID string) ([]domain.SubscriptionItem, error) {
	rows, err := s.qr.ListSubscriptionItems(ctx, ownerID)
	if err != nil {
		return nil, errors.Errorf("list items of %s: %w", ownerID, err)
	}
	return itemsFromGen(rows)
}

// ListSubscriptionItemsBySubject returns every tracked copy of a subject, newest first.
func (s *Store) ListSubscriptionItemsBySubject(ctx context.Context, subject string) ([]domain.SubscriptionItem, error) {
	rows, err := s.qr.ListSubscriptionItemsBySubject(ctx, subject)
	if err != nil {
		return nil, errors.Errorf("list items on %s: %w", subject, err)
	}
	return itemsFromGen(rows)
}

// DeleteSubscriptionItems forgets every item of a subscription or an external watch.
func (s *Store) DeleteSubscriptionItems(ctx context.Context, ownerID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteSubscriptionItems(ctx, ownerID); err != nil {
		return errors.Errorf("delete items of %s: %w", ownerID, err)
	}
	return nil
}

// ApplySubscriptionPoll stores one poll's snapshots and events in one transaction, so a crash never loses or repeats a change.
// It returns the events that were new; a repeat of a stored change is absorbed.
func (s *Store) ApplySubscriptionPoll(ctx context.Context, w domain.SubscriptionPollWrite) ([]domain.ExternalEvent, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var inserted []domain.ExternalEvent
	err := s.inTx(ctx, "apply subscription poll", func(q *gen.Queries) error {
		inserted = nil
		for _, item := range w.Items {
			if err := upsertItem(ctx, q, w.OwnerID, item); err != nil {
				return err
			}
		}
		for _, subject := range w.Removed {
			if err := q.DeleteSubscriptionItem(ctx, gen.DeleteSubscriptionItemParams{SubscriptionID: w.OwnerID, Subject: subject}); err != nil {
				return err
			}
		}
		for _, e := range w.Events {
			n, err := q.InsertExternalEvent(ctx, gen.InsertExternalEventParams{
				ID: e.ID, ProjectID: string(e.ProjectID), Adapter: string(e.Adapter), Connector: e.Connector,
				SubscriptionID: nullString(e.SubscriptionID), Kind: e.Kind, Subject: e.Subject, AboutViewer: boolInt(e.AboutViewer),
				SessionID: nullString(string(e.SessionID)), OwnerHandles: boolInt(e.OwnerHandles), EndsSubject: e.EndsSubject, DedupeKey: e.DedupeKey, Summary: domain.TrimExternalSummary(e.Summary),
				Payload: string(payloadOrEmpty(e.Payload)), OccurredAt: e.OccurredAt.UTC(), ReceivedAt: e.ReceivedAt.UTC(),
				CatchUp: boolInt(e.CatchUp), AvailableAt: e.ReceivedAt.UTC(),
			})
			if err != nil {
				return err
			}
			if n > 0 {
				inserted = append(inserted, e)
			}
		}
		if w.Subscription {
			_, err := q.SetOrchestratorSubscriptionPolled(ctx, gen.SetOrchestratorSubscriptionPolledParams{
				LastPolledAt: nullTime(w.PolledAt.UTC()), LastError: w.LastError, Status: string(w.Status), BaselineDone: boolInt(w.BaselineDone), ID: w.OwnerID,
			})
			return err
		}
		return nil
	})
	if err != nil {
		return nil, errors.Errorf("apply poll of %s: %w", w.OwnerID, err)
	}
	return inserted, nil
}

// GetExternalEvent returns one external event.
func (s *Store) GetExternalEvent(ctx context.Context, id string) (domain.ExternalEvent, bool, error) {
	row, err := s.qr.GetExternalEvent(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ExternalEvent{}, false, nil
	}
	if err != nil {
		return domain.ExternalEvent{}, false, errors.Errorf("get external event %s: %w", id, err)
	}
	return externalEventFromGen(row), true, nil
}

// ListPendingExternalEvents returns a project's external events not yet delivered or retired, oldest first.
func (s *Store) ListPendingExternalEvents(ctx context.Context, projectID domain.ProjectID) ([]domain.ExternalEvent, error) {
	rows, err := s.qr.ListPendingExternalEventsByProject(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("list pending external events of %s: %w", projectID, err)
	}
	return externalEventsFromGen(rows), nil
}

// ListHeldExternalEvents returns every external event held for a pause.
func (s *Store) ListHeldExternalEvents(ctx context.Context) ([]domain.ExternalEvent, error) {
	rows, err := s.qr.ListHeldExternalEvents(ctx, domain.ReportHeldPaused)
	if err != nil {
		return nil, errors.Errorf("list held external events: %w", err)
	}
	return externalEventsFromGen(rows), nil
}

// SetExternalEventDecision records the wake filter's decision on a pending event.
func (s *Store) SetExternalEventDecision(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, availableAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.SetExternalEventDecision(ctx, gen.SetExternalEventDecisionParams{
		FilterDecision: nullString(string(decision)), FilterReason: reason, AvailableAt: availableAt.UTC(), ID: id,
	})
	if err != nil {
		return false, errors.Errorf("decide external event %s: %w", id, err)
	}
	return n > 0, nil
}

// RetireExternalEvent closes a pending event without delivering it, such as one a newer state superseded.
func (s *Store) RetireExternalEvent(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.RetireExternalEvent(ctx, gen.RetireExternalEventParams{
		FilterDecision: nullString(string(decision)), FilterReason: reason, RetiredAt: nullTime(at.UTC()), ID: id,
	})
	if err != nil {
		return false, errors.Errorf("retire external event %s: %w", id, err)
	}
	return n > 0, nil
}

// MarkExternalEventsDelivered marks events delivered with a wake or a user's message.
func (s *Store) MarkExternalEventsDelivered(ctx context.Context, ids []string, at time.Time) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.MarkExternalEventsDelivered(ctx, gen.MarkExternalEventsDeliveredParams{DeliveredAt: nullTime(at.UTC()), Ids: ids})
	if err != nil {
		return 0, errors.Errorf("mark external events delivered: %w", err)
	}
	return int(n), nil
}

// SetExternalEventsWakeKey records the wake that carried events.
func (s *Store) SetExternalEventsWakeKey(ctx context.Context, ids []string, wakeKey string) error {
	if len(ids) == 0 || wakeKey == "" {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetExternalEventsWakeKey(ctx, gen.SetExternalEventsWakeKeyParams{WakeKey: nullString(wakeKey), Ids: ids}); err != nil {
		return errors.Errorf("record wake of external events: %w", err)
	}
	return nil
}

// CountExternalEventsBySubscriptionSince counts a subscription's events received since a time, other than one.
func (s *Store) CountExternalEventsBySubscriptionSince(ctx context.Context, subscriptionID string, since time.Time, exceptID string) (int, error) {
	n, err := s.qr.CountExternalEventsBySubscriptionSince(ctx, gen.CountExternalEventsBySubscriptionSinceParams{
		SubscriptionID: nullString(subscriptionID), Since: since.UTC(), ExcludedID: exceptID,
	})
	if err != nil {
		return 0, errors.Errorf("count events of subscription %s: %w", subscriptionID, err)
	}
	return int(n), nil
}

// ListDueExternalWakeProjects returns projects with an external event due to wake now.
func (s *Store) ListDueExternalWakeProjects(ctx context.Context, now time.Time) ([]domain.ProjectID, error) {
	rows, err := s.qr.ListDueExternalWakeProjects(ctx, now.UTC())
	if err != nil {
		return nil, errors.Errorf("list due external wakes: %w", err)
	}
	out := make([]domain.ProjectID, len(rows))
	for i, id := range rows {
		out[i] = domain.ProjectID(id)
	}
	return out, nil
}

// NextExternalWakeAt returns when the next external event wakes its orchestrator.
func (s *Store) NextExternalWakeAt(ctx context.Context) (time.Time, bool, error) {
	at, err := s.qr.NextExternalWakeAt(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, errors.Errorf("next external wake: %w", err)
	}
	return at, true, nil
}

// ReleaseHeldExternalEvents makes a project's paused events wake now; they go out with its unpause wake.
func (s *Store) ReleaseHeldExternalEvents(ctx context.Context, projectID domain.ProjectID, reason string, at time.Time) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.ReleaseHeldExternalEvents(ctx, gen.ReleaseHeldExternalEventsParams{
		FilterReason: reason, AvailableAt: at.UTC(), ProjectID: string(projectID), HeldReason: domain.ReportHeldPaused,
	})
	if err != nil {
		return 0, errors.Errorf("release held external events of %s: %w", projectID, err)
	}
	return int(n), nil
}

// HoldPendingProjectExternalEvents holds a paused project's waking events for its unpause wake.
func (s *Store) HoldPendingProjectExternalEvents(ctx context.Context, projectID domain.ProjectID) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.HoldPendingProjectExternalEvents(ctx, gen.HoldPendingProjectExternalEventsParams{
		HeldReason: domain.ReportHeldPaused, AvailableAt: domain.ReportHeldUntil, ProjectID: string(projectID),
	})
	if err != nil {
		return 0, errors.Errorf("hold external events of %s: %w", projectID, err)
	}
	return int(n), nil
}

// ListRetainableExternalEventIDs returns a project's delivered or retired events received before cutoff, oldest first.
func (s *Store) ListRetainableExternalEventIDs(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) ([]string, error) {
	ids, err := s.qr.ListRetainableExternalEventIDs(ctx, gen.ListRetainableExternalEventIDsParams{ProjectID: string(projectID), Cutoff: cutoff.UTC(), RowLimit: int64(limit)})
	if err != nil {
		return nil, errors.Errorf("list retainable external events of %s: %w", projectID, err)
	}
	return ids, nil
}

// DeleteDeliveredExternalEvents deletes events that were delivered or retired; pending ones are kept.
func (s *Store) DeleteDeliveredExternalEvents(ctx context.Context, ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteExternalEvents(ctx, ids)
	if err != nil {
		return 0, errors.Errorf("delete external events: %w", err)
	}
	return int(n), nil
}

// PRSubjectOwner returns the session a PR URL is attached to.
func (s *Store) PRSubjectOwner(ctx context.Context, prURL string) (domain.PROwner, bool, error) {
	row, err := s.qr.GetPRSubjectOwner(ctx, prURL)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PROwner{}, false, nil
	}
	if err != nil {
		return domain.PROwner{}, false, errors.Errorf("owner of %s: %w", prURL, err)
	}
	owner := domain.PROwner{
		SessionID: row.SessionID, AutoFixCI: row.AutoInjectCI, AutoFixReview: row.AutoInjectReview,
		Live: !row.IsTerminated, Worker: row.Kind == domain.KindWorker,
	}
	if row.ProjectID != nil {
		owner.ProjectID = *row.ProjectID
	}
	return owner, true, nil
}

// ListOpenExternalWatches returns every open external watch, or one project's when projectID is set.
func (s *Store) ListOpenExternalWatches(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error) {
	var rows []gen.OrchestratorFollowUp
	var err error
	if projectID == "" {
		rows, err = s.qr.ListOpenExternalWatches(ctx)
	} else {
		rows, err = s.qr.ListOpenExternalWatchesByProject(ctx, string(projectID))
	}
	if err != nil {
		return nil, errors.Errorf("list external watches: %w", err)
	}
	return followUpsFromGen(rows), nil
}

// FireExternalWatches closes external watches as fired by an event and makes the event wake now, together.
func (s *Store) FireExternalWatches(ctx context.Context, eventID string, followUpIDs []string, reason string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	fired := false
	err := s.inTx(ctx, "fire external watches", func(q *gen.Queries) error {
		n, err := q.SetExternalEventDecision(ctx, gen.SetExternalEventDecisionParams{
			FilterDecision: nullString(string(domain.ReportFilterWake)), FilterReason: reason, AvailableAt: at.UTC(), ID: eventID,
		})
		if err != nil || n == 0 {
			return err
		}
		for _, id := range followUpIDs {
			if _, err := q.FireExternalWatch(ctx, gen.FireExternalWatchParams{ClosedAt: nullTime(at.UTC()), FiredEventID: eventID, ID: id}); err != nil {
				return err
			}
		}
		fired = true
		return nil
	})
	if err != nil {
		return false, errors.Errorf("fire watches for external event %s: %w", eventID, err)
	}
	return fired, nil
}

// CloseExternalWatchesOnSubject closes a project's open external watches on a subject, and forgets what they tracked.
func (s *Store) CloseExternalWatchesOnSubject(ctx context.Context, projectID domain.ProjectID, subject, reason string, at time.Time) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var closed []string
	err := s.inTx(ctx, "close external watches", func(q *gen.Queries) error {
		ids, err := q.CloseExternalWatchesOnSubject(ctx, gen.CloseExternalWatchesOnSubjectParams{
			ClosedAt: nullTime(at.UTC()), ClosedReason: reason, ProjectID: string(projectID), MatchSubject: subject,
		})
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := q.DeleteSubscriptionItems(ctx, id); err != nil {
				return err
			}
		}
		closed = ids
		return nil
	})
	if err != nil {
		return nil, errors.Errorf("close watches on %s: %w", subject, err)
	}
	return closed, nil
}

func upsertItem(ctx context.Context, q *gen.Queries, ownerID string, item domain.SubscriptionItem) error {
	snapshot := item.Snapshot
	if len(snapshot) == 0 {
		snapshot = json.RawMessage("{}")
	}
	return q.UpsertSubscriptionItem(ctx, gen.UpsertSubscriptionItemParams{
		SubscriptionID: ownerID, Subject: item.Subject, Snapshot: string(snapshot), InQuery: boolInt(item.InQuery),
		FirstSeenAt: item.FirstSeenAt.UTC(), LastSeenAt: item.LastSeenAt.UTC(),
	})
}

func nonNilKinds(kinds []string) []string {
	if kinds == nil {
		return []string{}
	}
	return kinds
}

func payloadOrEmpty(p json.RawMessage) json.RawMessage {
	if len(p) == 0 {
		return json.RawMessage("{}")
	}
	return p
}

func subscriptionFromGen(r gen.OrchestratorSubscription) domain.OrchestratorSubscription {
	var changes []string
	_ = json.Unmarshal([]byte(r.Changes), &changes)
	if len(changes) == 0 {
		changes = nil
	}
	sub := domain.OrchestratorSubscription{
		ID: r.ID, ProjectID: domain.ProjectID(r.ProjectID), Connector: r.Connector,
		Delivery: domain.ExternalDelivery(r.Delivery), TargetKind: domain.SubscriptionTargetKind(r.TargetKind), Target: r.Target,
		Changes: changes, Status: domain.SubscriptionStatus(r.Status), LastPolledAt: timeFromNull(r.LastPolledAt),
		LastError: r.LastError, BaselineDone: r.BaselineDone != 0, CreatedBy: domain.SubscriptionCreator(r.CreatedBy),
		CreatedBySessionID: domain.SessionID(r.CreatedBySessionID), ObjectiveID: r.ObjectiveID.String,
		CreatedAt: r.CreatedAt, ClosedAt: timeFromNull(r.ClosedAt),
	}
	if r.PollIntervalSeconds.Valid {
		sub.PollInterval = time.Duration(r.PollIntervalSeconds.Int64) * time.Second
	}
	return sub
}

func itemsFromGen(rows []gen.OrchestratorSubscriptionItem) ([]domain.SubscriptionItem, error) {
	out := make([]domain.SubscriptionItem, len(rows))
	for i, r := range rows {
		out[i] = domain.SubscriptionItem{
			SubscriptionID: r.SubscriptionID, Subject: r.Subject, Snapshot: json.RawMessage(r.Snapshot), InQuery: r.InQuery != 0,
			FirstSeenAt: r.FirstSeenAt, LastSeenAt: r.LastSeenAt,
		}
	}
	return out, nil
}

func externalEventsFromGen(rows []gen.OrchestratorExternalEvent) []domain.ExternalEvent {
	out := make([]domain.ExternalEvent, len(rows))
	for i, r := range rows {
		out[i] = externalEventFromGen(r)
	}
	return out
}

func externalEventFromGen(r gen.OrchestratorExternalEvent) domain.ExternalEvent {
	return domain.ExternalEvent{
		ID: r.ID, ProjectID: domain.ProjectID(r.ProjectID), Adapter: domain.ExternalDelivery(r.Adapter), Connector: r.Connector,
		SubscriptionID: r.SubscriptionID.String, Kind: r.Kind, Subject: r.Subject, AboutViewer: r.AboutViewer != 0,
		SessionID: domain.SessionID(r.SessionID.String), OwnerHandles: r.OwnerHandles != 0, EndsSubject: r.EndsSubject, DedupeKey: r.DedupeKey, Summary: r.Summary, Payload: json.RawMessage(r.Payload),
		OccurredAt: r.OccurredAt, ReceivedAt: r.ReceivedAt, CatchUp: r.CatchUp != 0,
		FilterDecision: domain.ReportFilterDecision(r.FilterDecision.String), FilterReason: r.FilterReason, AvailableAt: r.AvailableAt,
		DeliveredAt: timeFromNull(r.DeliveredAt), RetiredAt: timeFromNull(r.RetiredAt), WakeKey: r.WakeKey.String,
	}
}

// FiredExternalWatches returns the external watches each event fired.
func (s *Store) FiredExternalWatches(ctx context.Context, eventIDs []string) (map[string][]domain.OrchestratorFollowUp, error) {
	if len(eventIDs) == 0 {
		return nil, nil
	}
	rows, err := s.qr.ListFiredExternalWatchesByEvents(ctx, eventIDs)
	if err != nil {
		return nil, errors.Errorf("list fired external watches: %w", err)
	}
	out := map[string][]domain.OrchestratorFollowUp{}
	for _, f := range followUpsFromGen(rows) {
		out[f.FiredEventID] = append(out[f.FiredEventID], f)
	}
	return out, nil
}
