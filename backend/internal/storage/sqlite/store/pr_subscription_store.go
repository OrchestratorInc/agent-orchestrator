package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// CreatePRSubscription stores a watch, replacing the session's open one for the same PR and events.
func (s *Store) CreatePRSubscription(ctx context.Context, sub domain.PRSubscription) (domain.PRSubscription, error) {
	events, err := domain.NormalizePRSubscriptionEvents(sub.Events)
	if err != nil {
		return domain.PRSubscription{}, err
	}
	sub.Events = events
	if sub.Status == "" {
		sub.Status = domain.PRSubscriptionActive
	}
	if err := sub.Validate(); err != nil {
		return domain.PRSubscription{}, err
	}
	eventsJSON, err := json.Marshal(sub.Events)
	if err != nil {
		return domain.PRSubscription{}, errors.Errorf("encode subscription events: %w", err)
	}
	baselineJSON, err := json.Marshal(sub.Baseline)
	if err != nil {
		return domain.PRSubscription{}, errors.Errorf("encode subscription baseline: %w", err)
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var created gen.PRSubscription
	err = s.inTx(ctx, "create PR subscription", func(q *gen.Queries) error {
		existing, err := q.ListActivePRSubscriptionsBySession(ctx, string(sub.SessionID))
		if err != nil {
			return err
		}
		targetKey := prSubscriptionEventSetKey(sub.Events)
		activeCount := 0
		for _, row := range existing {
			other := prSubscriptionFromGen(row)
			if sub.Baseline.Review.Automatic && other.PRURL == sub.PRURL && other.WantsEvent(domain.PREventReviewAddressed) {
				return domain.ErrReviewWatchKept
			}
			if other.PRURL == sub.PRURL && prSubscriptionEventSetKey(other.Events) == targetKey {
				if _, err := q.ClosePRSubscription(ctx, gen.ClosePRSubscriptionParams{
					Status:   string(domain.PRSubscriptionCanceled),
					ClosedAt: nullTime(sub.CreatedAt.UTC()),
					ID:       other.ID,
				}); err != nil {
					return err
				}
				continue
			}
			activeCount++
		}
		if activeCount >= domain.MaxActivePRSubscriptions {
			return domain.ErrPRSubscriptionLimitReached
		}
		created, err = q.CreatePRSubscription(ctx, gen.CreatePRSubscriptionParams{
			ID:           sub.ID,
			SessionID:    string(sub.SessionID),
			PRURL:        sub.PRURL,
			PRNumber:     int64(sub.PRNumber),
			EventsJson:   string(eventsJSON),
			Note:         sub.Note,
			HeadSha:      sub.HeadSHA,
			BaselineJson: string(baselineJSON),
			CreatedAt:    sub.CreatedAt.UTC(),
		})
		return err
	})
	if err != nil {
		if errors.Is(err, domain.ErrPRSubscriptionLimitReached) {
			return domain.PRSubscription{}, err
		}
		return domain.PRSubscription{}, errors.Errorf("create PR subscription %s: %w", sub.ID, err)
	}
	return prSubscriptionFromGen(created), nil
}

// GetPRSubscription returns a watch by ID and whether it exists.
func (s *Store) GetPRSubscription(ctx context.Context, id string) (domain.PRSubscription, bool, error) {
	row, err := s.qr.GetPRSubscription(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PRSubscription{}, false, nil
	}
	if err != nil {
		return domain.PRSubscription{}, false, errors.Errorf("get PR subscription %s: %w", id, err)
	}
	return prSubscriptionFromGen(row), true, nil
}

// ListPRSubscriptionsBySession returns a session's open watches, or all of them with includeClosed.
func (s *Store) ListPRSubscriptionsBySession(ctx context.Context, sessionID domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error) {
	var (
		rows []gen.PRSubscription
		err  error
	)
	if includeClosed {
		rows, err = s.qr.ListPRSubscriptionsBySession(ctx, string(sessionID))
	} else {
		rows, err = s.qr.ListActivePRSubscriptionsBySession(ctx, string(sessionID))
	}
	if err != nil {
		return nil, errors.Errorf("list PR subscriptions for %s: %w", sessionID, err)
	}
	return prSubscriptionsFromGen(rows), nil
}

// ListActivePRSubscriptionsByPR returns the active and pending watches on a PR.
func (s *Store) ListActivePRSubscriptionsByPR(ctx context.Context, prURL string) ([]domain.PRSubscription, error) {
	rows, err := s.qr.ListActivePRSubscriptionsByPR(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("list active PR subscriptions for %s: %w", prURL, err)
	}
	return prSubscriptionsFromGen(rows), nil
}

// ListActiveSubscribedPRURLs returns the PRs the observer must keep reading for a watch.
func (s *Store) ListActiveSubscribedPRURLs(ctx context.Context) ([]string, error) {
	urls, err := s.qr.ListActiveSubscribedPRURLs(ctx)
	if err != nil {
		return nil, errors.Errorf("list active subscribed PR URLs: %w", err)
	}
	return urls, nil
}

// HasActivePRSubscriptionsForPR reports whether a watch still needs the PR observed.
func (s *Store) HasActivePRSubscriptionsForPR(ctx context.Context, prURL string) (bool, error) {
	has, err := s.qr.HasActivePRSubscriptionsForPR(ctx, prURL)
	if err != nil {
		return false, errors.Errorf("check active PR subscriptions for %s: %w", prURL, err)
	}
	return has, nil
}

// UpdatePRSubscriptionBaseline saves the state a watch compares against.
func (s *Store) UpdatePRSubscriptionBaseline(ctx context.Context, id string, baseline domain.PRSubscriptionBaseline) error {
	raw, err := json.Marshal(baseline)
	if err != nil {
		return errors.Errorf("encode subscription baseline %s: %w", id, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.UpdatePRSubscriptionBaseline(ctx, gen.UpdatePRSubscriptionBaselineParams{
		BaselineJson: string(raw),
		ID:           id,
	}); err != nil {
		return errors.Errorf("update PR subscription baseline %s: %w", id, err)
	}
	return nil
}

// ClosePRSubscription closes an open watch and reports whether it was still open.
func (s *Store) ClosePRSubscription(ctx context.Context, id string, status domain.PRSubscriptionStatus, firedEvent domain.PRSubscriptionEvent, firedSummary string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.ClosePRSubscription(ctx, gen.ClosePRSubscriptionParams{
		Status:       string(status),
		FiredEvent:   string(firedEvent),
		FiredSummary: firedSummary,
		ClosedAt:     nullTime(at.UTC()),
		ID:           id,
	})
	if err != nil {
		return false, errors.Errorf("close PR subscription %s: %w", id, err)
	}
	return n > 0, nil
}

// CancelActivePRSubscriptionsBySession cancels a session's open watches and returns how many.
func (s *Store) CancelActivePRSubscriptionsBySession(ctx context.Context, sessionID domain.SessionID, at time.Time) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CancelActivePRSubscriptionsBySession(ctx, gen.CancelActivePRSubscriptionsBySessionParams{
		ClosedAt:  nullTime(at.UTC()),
		SessionID: string(sessionID),
	})
	if err != nil {
		return 0, errors.Errorf("cancel PR subscriptions for %s: %w", sessionID, err)
	}
	return n, nil
}

func prSubscriptionsFromGen(rows []gen.PRSubscription) []domain.PRSubscription {
	out := make([]domain.PRSubscription, len(rows))
	for i, row := range rows {
		out[i] = prSubscriptionFromGen(row)
	}
	return out
}

func prSubscriptionFromGen(row gen.PRSubscription) domain.PRSubscription {
	sub := domain.PRSubscription{
		ID:           row.ID,
		SessionID:    domain.SessionID(row.SessionID),
		PRURL:        row.PRURL,
		PRNumber:     int(row.PRNumber),
		Note:         row.Note,
		HeadSHA:      row.HeadSha,
		Status:       domain.PRSubscriptionStatus(row.Status),
		DeliveryID:   row.DeliveryID,
		DeliveryHead: row.DeliveryHead,
		DeliveryCI:   domain.CIState(row.DeliveryCI),
		FiredEvent:   domain.PRSubscriptionEvent(row.FiredEvent),
		FiredSummary: row.FiredSummary,
		CreatedAt:    row.CreatedAt.UTC(),
	}
	if row.ClosedAt.Valid {
		sub.ClosedAt = row.ClosedAt.Time.UTC()
	}
	if row.EventsJson != "" {
		_ = json.Unmarshal([]byte(row.EventsJson), &sub.Events)
	}
	if row.BaselineJson != "" {
		_ = json.Unmarshal([]byte(row.BaselineJson), &sub.Baseline)
	}
	return sub
}

func prSubscriptionEventSetKey(events []domain.PRSubscriptionEvent) string {
	sorted := slices.Clone(events)
	slices.Sort(sorted)
	raw, _ := json.Marshal(sorted)
	return string(raw)
}

// ReservePRSubscription ties an active watch to one delivery and reports whether it won the reservation.
func (s *Store) ReservePRSubscription(ctx context.Context, sub domain.PRSubscription) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.ReservePRSubscription(ctx, gen.ReservePRSubscriptionParams{
		DeliveryID:   sub.DeliveryID,
		DeliveryHead: sub.DeliveryHead,
		DeliveryCI:   string(sub.DeliveryCI),
		FiredEvent:   string(sub.FiredEvent),
		FiredSummary: sub.FiredSummary,
		ID:           sub.ID,
		SessionID:    string(sub.SessionID),
		PRURL:        sub.PRURL,
	})
	return n == 1, err
}

// ListPRSubscriptionDelivery returns the watches reserved for a delivery.
func (s *Store) ListPRSubscriptionDelivery(ctx context.Context, deliveryID string) ([]domain.PRSubscription, error) {
	rows, err := s.qr.ListPRSubscriptionDelivery(ctx, deliveryID)
	return prSubscriptionsFromGen(rows), err
}

// SettlePRSubscriptionDelivery marks a delivery's watches fired, or active again when acceptedAt is zero.
func (s *Store) SettlePRSubscriptionDelivery(ctx context.Context, id domain.SessionID, deliveryID string, acceptedAt time.Time) error {
	if deliveryID == "" {
		return domain.ErrInvalidPRSubscription
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if acceptedAt.IsZero() {
		_, err := s.qw.ReleasePRSubscriptionDelivery(ctx, gen.ReleasePRSubscriptionDeliveryParams{
			SessionID: string(id), DeliveryID: deliveryID,
		})
		return err
	}
	_, err := s.qw.AckPRSubscriptionDelivery(ctx, gen.AckPRSubscriptionDeliveryParams{
		SessionID: string(id), DeliveryID: deliveryID, ClosedAt: nullTime(acceptedAt.UTC()),
	})
	return err
}
