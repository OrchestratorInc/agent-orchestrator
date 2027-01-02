package lifecycle

import (
	"context"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A watch's Known list holds three kinds of entry: the dedup key of a normal update the session got, "<event>:<review
// id>" for a review an earlier watch reported, and a bare "<event>" for a state reported without a review.

func reviewNudgeKey(prURL, reviewID string) string { return "review:" + prURL + ":" + reviewID }

func knownReview(event domain.PRSubscriptionEvent, reviewID string) string {
	return string(event) + ":" + reviewID
}

// recordToldLocked remembers which session a review or conflict update went to: the dedup signature alone is also set
// for a session whose updates are off, and it outlives a change of owner. Caller holds r.mu.
func (r *reactionState) recordToldLocked(key string, id domain.SessionID) {
	if strings.HasPrefix(key, "review:") || strings.HasPrefix(key, "merge-conflict:") {
		r.seen["told-"+key] = string(id)
	}
}

func reviewsWithState(reviews []domain.PullRequestReview, state domain.ReviewDecision) []domain.PullRequestReview {
	var out []domain.PullRequestReview
	for _, review := range reviews {
		if review.State == state && review.ID != "" {
			out = append(out, review)
		}
	}
	return out
}

func reviewStateOf(event domain.PRSubscriptionEvent) domain.ReviewDecision {
	if event == domain.PREventApproved {
		return domain.ReviewApproved
	}
	return domain.ReviewChangesRequest
}

// untoldReviews returns the reviews behind event that the session does not know yet, and whether there is any news.
func untoldReviews(known []string, prURL string, event domain.PRSubscriptionEvent, reviews []domain.PullRequestReview) ([]domain.PullRequestReview, bool) {
	standing := reviewsWithState(reviews, reviewStateOf(event))
	if len(standing) == 0 {
		return nil, !slices.Contains(known, string(event))
	}
	news := slices.DeleteFunc(standing, func(review domain.PullRequestReview) bool {
		return slices.Contains(known, knownReview(event, review.ID)) || slices.Contains(known, reviewNudgeKey(prURL, review.ID))
	})
	return news, len(news) > 0
}

// reportedBy lists what a delivery for event tells the session.
func reportedBy(event domain.PRSubscriptionEvent, reviews []domain.PullRequestReview) []string {
	switch event {
	case domain.PREventMergeConflict:
		return []string{string(event)}
	case domain.PREventApproved, domain.PREventChangesRequested:
		reported := []string{string(event)}
		for _, review := range reviewsWithState(reviews, reviewStateOf(event)) {
			reported = append(reported, knownReview(event, review.ID))
		}
		return reported
	}
	return nil
}

// refreshKnown reads what the session already knows on a watch's first observation, and later forgets what no longer
// holds: a conflict that cleared, an approval that was withdrawn, or an update Chat dropped before the agent saw it.
func (m *Manager) refreshKnown(ctx context.Context, store prSubscriptionStore, sub *domain.PRSubscription, o ports.PRObservation, headSHA string, reviews []domain.PullRequestReview) error {
	if o.Merged || o.Closed ||
		(!sub.WantsEvent(domain.PREventApproved) && !sub.WantsEvent(domain.PREventChangesRequested) && !sub.WantsEvent(domain.PREventMergeConflict)) {
		return nil
	}
	if _, _, err := m.nudgeDue(ctx, o.URL, mergeConflictKey(o.URL), "", 0); err != nil {
		return err
	}
	known := slices.Clone(sub.Baseline.Known)
	if !sub.Baseline.KnownRead {
		var err error
		if known, err = m.alreadyTold(ctx, store, *sub, headSHA, reviews); err != nil {
			return err
		}
	}
	conflictCleared := mergeabilityClearsConflict(o.Mergeability, o.ProviderMergeable, o.ProviderMergeStateStatus)
	m.react.mu.Lock()
	known = slices.DeleteFunc(known, func(entry string) bool {
		event, _, _ := strings.Cut(entry, ":")
		switch event {
		case "merge-conflict":
			return conflictCleared || m.react.seen[entry] == ""
		case "review":
			return m.react.seen[entry] == ""
		case string(domain.PREventMergeConflict):
			return conflictCleared
		case string(domain.PREventApproved):
			return o.Review != domain.ReviewApproved
		}
		return entry == string(domain.PREventChangesRequested) && o.Review != domain.ReviewChangesRequest
	})
	m.react.mu.Unlock()
	if sub.Baseline.KnownRead && slices.Equal(known, sub.Baseline.Known) {
		return nil
	}
	baseline := sub.Baseline
	baseline.Known, baseline.KnownRead = known, true
	if err := store.UpdatePRSubscriptionBaseline(ctx, sub.ID, baseline); err != nil {
		return errors.Errorf("save what watch %s already knows: %w", sub.ID, err)
	}
	sub.Baseline = baseline
	return nil
}

// alreadyTold lists the reviews and conflict that normal updates and earlier watches reported to the watch's session.
func (m *Manager) alreadyTold(ctx context.Context, store prSubscriptionStore, sub domain.PRSubscription, headSHA string, reviews []domain.PullRequestReview) ([]string, error) {
	earlier, err := store.ListPRSubscriptionsBySession(ctx, sub.SessionID, true)
	if err != nil {
		return nil, errors.Errorf("list earlier watches of %s: %w", sub.SessionID, err)
	}
	var known []string
	for _, other := range earlier {
		if other.PRURL != sub.PRURL || other.Status != domain.PRSubscriptionFired {
			continue
		}
		for _, entry := range slices.Concat(other.Baseline.Known, other.Baseline.Reported) {
			// Without a review id only the commit tells an old report from a new one.
			if strings.Contains(entry, ":") || other.DeliveryHead == headSHA {
				known = append(known, entry)
			}
		}
	}
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	told := func(key string) bool {
		return m.react.seen[key] != "" && m.react.seen["told-"+key] == string(sub.SessionID)
	}
	if key := mergeConflictKey(sub.PRURL); told(key) {
		known = append(known, key)
	}
	prefix := reviewNudgeKey(sub.PRURL, "")
	for key := range m.react.seen {
		reviewID, ok := strings.CutPrefix(key, prefix)
		if !ok || !told(key) {
			continue
		}
		stored := slices.IndexFunc(reviews, func(review domain.PullRequestReview) bool { return review.ID == reviewID })
		if stored >= 0 && reviews[stored].State != domain.ReviewChangesRequest {
			continue
		}
		known = append(known, key, string(domain.PREventChangesRequested))
	}
	slices.Sort(known)
	return slices.Compact(known), nil
}
