package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func (m *Manager) awaitingOwnerWatch(ctx context.Context, id domain.SessionID) (bool, error) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok {
		return false, nil
	}
	prs, err := m.store.ListPRsBySession(ctx, id)
	if err != nil {
		return false, err
	}
	for _, pr := range prs {
		subs, err := store.ListActivePRSubscriptionsByPR(ctx, pr.URL)
		if err != nil {
			return false, err
		}
		for _, sub := range subs {
			if sub.SessionID == id && (sub.WantsEvent(domain.PREventMerged) || sub.WantsEvent(domain.PREventClosed) || sub.Status == domain.PRSubscriptionPending) {
				return true, nil
			}
		}
	}
	return false, nil
}

func (m *Manager) recoverSubscription(ctx context.Context, store prSubscriptionStore, sub domain.PRSubscription, active bool) (bool, error) {
	defer m.react.lockKey("flush:" + string(sub.SessionID))()
	if m.steerUnverified(sub.DeliveryID, active) {
		return true, nil
	}
	key, _ := domain.PRNudgeKeyFromClientID(sub.DeliveryID)
	if chat, ok := m.store.(reviewNoticeChatStore); ok {
		state, _, started, found, err := chat.ReviewNoticeChatDelivery(ctx, sub.SessionID, sub.DeliveryID)
		if err != nil {
			return true, err
		}
		if found {
			switch {
			case started, state == domain.TurnStateCompleted, state == domain.TurnStateRecovered, state == domain.TurnStateRunning:
				return true, store.SettlePRSubscriptionDelivery(ctx, sub.SessionID, sub.DeliveryID, m.clock().UTC())
			case state == domain.TurnStateQueued:
				return true, nil
			default:
				_, err := m.dropQueuedNudge(ctx, sub.SessionID, sub.DeliveryID)
				return false, err
			}
		}
	}
	tag, _ := sigTagFromClientID(sub.DeliveryID)
	if _, _, err := m.nudgeDue(ctx, sub.PRURL, key, "", 0); err != nil {
		return true, err
	}
	m.react.mu.Lock()
	seen := m.react.seen[key]
	m.react.mu.Unlock()
	if seen != "" && nudgeSigTag(seen) == tag {
		return true, store.SettlePRSubscriptionDelivery(ctx, sub.SessionID, sub.DeliveryID, m.clock().UTC())
	}
	return false, store.SettlePRSubscriptionDelivery(ctx, sub.SessionID, sub.DeliveryID, time.Time{})
}

func (m *Manager) ackSubscription(ctx context.Context, id domain.SessionID, clientID string) {
	if !strings.HasSuffix(clientID, ".watch") {
		return
	}
	if store, ok := m.store.(prSubscriptionStore); ok {
		if err := store.SettlePRSubscriptionDelivery(ctx, id, clientID, m.clock().UTC()); err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: acknowledge PR watch", "session", id, "err", err)
		}
	}
}

// releaseWatch re-opens the watches still waiting on clientID's delivery and reports whether there were any.
func (m *Manager) releaseWatch(ctx context.Context, id domain.SessionID, clientID string) (bool, error) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok || !strings.HasSuffix(clientID, ".watch") {
		return false, nil
	}
	subs, err := store.ListPRSubscriptionDelivery(ctx, clientID)
	if err != nil {
		return false, err
	}
	if !slices.ContainsFunc(subs, func(sub domain.PRSubscription) bool { return sub.Status == domain.PRSubscriptionPending }) {
		return false, nil
	}
	return true, store.SettlePRSubscriptionDelivery(ctx, id, clientID, time.Time{})
}

func (m *Manager) reopenWatch(ctx context.Context, id domain.SessionID, clientID, prURL string) {
	released, err := m.releaseWatch(ctx, id, clientID)
	if err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: re-open PR watch", "session", id, "err", err)
	}
	if released {
		m.refreshPR(prURL)
	}
}

// SetPRRefresher wires the observer's targeted refresh: a watch whose queued wake was dropped needs the PR read again.
func (m *Manager) SetPRRefresher(refresh func(prURL string)) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	m.batch.refreshPR = refresh
}

func (m *Manager) refreshPR(prURL string) {
	m.batch.mu.Lock()
	refresh := m.batch.refreshPR
	m.batch.mu.Unlock()
	if refresh != nil && prURL != "" {
		refresh(prURL)
	}
}

func watchNudgeKeySig(sub domain.PRSubscription) (key, sig string) {
	return "sub:" + sub.PRURL + ":" + sub.ID, string(sub.FiredEvent) + ":" + sub.DeliveryHead
}

func recordCombinedWatches(n pendingNudge, sent map[string]string) {
	for _, sub := range n.watches {
		key, sig := watchNudgeKeySig(sub)
		sent[key] = sig
	}
}

func (m *Manager) releaseUnsentSubscriptions(ctx context.Context, id domain.SessionID, prs []prBatch, sent map[string]string) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok {
		return
	}
	for _, pr := range prs {
		for _, n := range pr.nudges {
			if n.clientID != "" && sent[n.key] != n.sig {
				if err := store.SettlePRSubscriptionDelivery(context.WithoutCancel(ctx), id, n.clientID, time.Time{}); err != nil {
					slog.Default().WarnContext(ctx, "lifecycle: release unsent watch", "session", id, "err", err)
				}
			}
		}
	}
}

func failureWatch(n pendingNudge) bool {
	return len(n.watches) == 1 && n.watches[0].DeliveryCI == domain.CIFailing &&
		(n.watches[0].FiredEvent == domain.PREventCIFailed || n.watches[0].FiredEvent == domain.PREventCIFinished)
}

// prepareSubscriptions reserves the watches of a flush and joins the owner's CI failure watches to a CI nudge that is
// due. A watch it cannot reserve leaves the flush, so other feedback still goes out.
func (m *Manager) prepareSubscriptions(ctx context.Context, id domain.SessionID, prs []prBatch, parked, conflict bool) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok {
		return
	}
	skipped := map[string]string{}
	failed := false
	for i, pr := range prs {
		if !slices.ContainsFunc(pr.nudges, func(n pendingNudge) bool { return len(n.watches) > 0 }) {
			continue
		}
		ci := slices.IndexFunc(pr.nudges, func(n pendingNudge) bool { return strings.HasPrefix(n.key, "ci:") })
		if ci >= 0 {
			n := &pr.nudges[ci]
			if due, _, err := m.nudgeDue(ctx, pr.url, n.key, n.sig, 0); err == nil && due {
				for _, watch := range pr.nudges {
					if failureWatch(watch) {
						n.watches = append(n.watches, watch.watches...)
					}
				}
				pr.nudges = slices.DeleteFunc(pr.nudges, func(n pendingNudge) bool {
					return strings.HasPrefix(n.key, "sub:") && failureWatch(n)
				})
			}
		}
		out := make([]pendingNudge, 0, len(pr.nudges))
		for _, n := range pr.nudges {
			if len(n.watches) == 0 {
				out = append(out, n)
				continue
			}
			clientID := sendOnceNudgeClientID(n.key, n.sig) + ".watch"
			reserved, err := m.reserveWatches(ctx, store, id, n.watches, clientID)
			if err != nil {
				failed = true
				slog.Default().WarnContext(ctx, "lifecycle: reserve PR watch", "session", id, "pr", pr.url, "err", err)
			} else {
				for _, sub := range n.watches {
					if !slices.ContainsFunc(reserved, func(r domain.PRSubscription) bool { return r.ID == sub.ID }) {
						key, sig := watchNudgeKeySig(sub)
						skipped[key] = sig
					}
				}
			}
			n.watches = reserved
			combined := strings.HasPrefix(n.key, "ci:")
			if len(reserved) == 0 {
				if combined {
					out = append(out, n)
				}
				continue
			}
			n.clientID = clientID
			if combined {
				for _, sub := range reserved {
					n.msg += fmt.Sprintf("\nPR watch %s (%s)", sub.ID, sub.FiredEvent)
					if sub.Note != "" {
						n.msg += " — " + domain.SanitizeControlChars(sub.Note)
					}
				}
			}
			out = append(out, n)
		}
		prs[i].nudges = out
	}
	if len(skipped) > 0 {
		m.forget(id, prs, skipped, parked, conflict)
	}
	if failed {
		m.retryLater(id)
	}
}

func (m *Manager) reserveWatches(ctx context.Context, store prSubscriptionStore, id domain.SessionID, watches []domain.PRSubscription, clientID string) ([]domain.PRSubscription, error) {
	var reserved []domain.PRSubscription
	var err error
	for _, sub := range watches {
		sub.DeliveryID = clientID
		ok, reserveErr := store.ReservePRSubscription(ctx, sub)
		if reserveErr != nil {
			err = reserveErr
			break
		}
		if ok {
			reserved = append(reserved, sub)
		}
	}
	stale := false
	if err == nil && len(reserved) > 0 {
		stale, err = m.subscriptionDeliveryStale(ctx, id, clientID)
	}
	if err != nil || stale {
		return nil, errors.Join(err, store.SettlePRSubscriptionDelivery(context.WithoutCancel(ctx), id, clientID, time.Time{}))
	}
	return reserved, nil
}

func (m *Manager) subscriptionDeliveryStale(ctx context.Context, id domain.SessionID, clientID string) (bool, error) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok {
		return true, nil
	}
	subs, err := store.ListPRSubscriptionDelivery(ctx, clientID)
	if err != nil || len(subs) == 0 {
		return true, err
	}
	for _, sub := range subs {
		if sub.SessionID != id || sub.Status != domain.PRSubscriptionPending {
			return true, nil
		}
		switch sub.FiredEvent {
		case domain.PREventMerged, domain.PREventClosed, domain.PREventReviewComment, domain.PREventSuperseded:
			continue
		}
		pr, found, err := m.store.GetPR(ctx, sub.PRURL)
		if err != nil {
			return true, err
		}
		if !found {
			continue
		}
		if pr.Merged || pr.Closed || (sub.DeliveryHead != "" && pr.HeadSHA != sub.DeliveryHead) {
			return true, nil
		}
		switch sub.FiredEvent {
		case domain.PREventCIPassed, domain.PREventCIFailed, domain.PREventCIFinished:
			if pr.CI != sub.DeliveryCI {
				return true, nil
			}
			if sub.FiredEvent == domain.PREventCIFinished {
				if reader, ok := m.store.(ciCheckStore); ok {
					checks, err := reader.ListChecks(ctx, pr.URL)
					if err != nil {
						return true, err
					}
					for _, ch := range checks {
						if (ch.CommitHash == "" || ch.CommitHash == pr.HeadSHA) && (ch.Status == domain.PRCheckQueued || ch.Status == domain.PRCheckInProgress) {
							return true, nil
						}
					}
				}
			}
		case domain.PREventApproved:
			if pr.Review != domain.ReviewApproved {
				return true, nil
			}
		case domain.PREventChangesRequested:
			if pr.Review != domain.ReviewChangesRequest {
				return true, nil
			}
		case domain.PREventMergeConflict:
			if pr.Mergeability != domain.MergeConflicting {
				return true, nil
			}
		case domain.PREventReadyToMerge:
			comments, err := m.store.ListPRComments(ctx, pr.URL)
			if err != nil || !domain.MergeReadinessOf(pr, hasActionableUnresolvedComments(comments)).ReadyToMerge() {
				return true, err
			}
		}
	}
	return false, nil
}
