package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

const reviewAgainInstruction = "Review the PR's changes again from scratch at the current head. An answered comment is not proof that the problem is fixed, so check each one in the code. " +
	"This message does not allow you to post on GitHub: submit another review only if the user's request already covers it, otherwise report your findings here."

// reviewsOnly reports the state a --review claim leaves a session in: every automatic reaction to its PR is off.
func reviewsOnly(rec domain.SessionRecord) bool {
	return !rec.AutoInjectCI && !rec.AutoInjectReview && !rec.AutoReviewEnabled
}

// watchOwnReview gives a review session its review_addressed watch once the account's review requests changes. GitHub
// does not let an account request changes on its own PR, so such a review also means that the PR is someone else's.
func (m *Manager) watchOwnReview(ctx context.Context, store prSubscriptionStore, id domain.SessionID, o ports.PRObservation, scm *ports.SCMObservation, now time.Time) error {
	if scm == nil || scm.Review.Own == nil || o.Merged || o.Closed {
		return nil
	}
	review := scm.Review.Own.Standing
	if review == nil || review.State != string(domain.ReviewChangesRequest) || !m.backgroundCIEnabled(ctx) {
		return nil
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !found || rec.IsTerminated || !reviewsOnly(rec) || review.SubmittedAt.Before(rec.CreatedAt) {
		return nil
	}
	subs, err := store.ListPRSubscriptionsBySession(ctx, id, true)
	if err != nil {
		return errors.Errorf("list PR subscriptions of %s: %w", id, err)
	}
	for _, sub := range subs {
		if sub.PRURL != o.URL || !sub.WantsEvent(domain.PREventReviewAddressed) {
			continue
		}
		if sub.ClosedAt.IsZero() {
			return nil
		}
		if sub.Baseline.Review.ReviewID == review.ID && (sub.FiredEvent == domain.PREventReviewAddressed || sub.FiredSummary == domain.PRSubscriptionDeclined) {
			return nil
		}
	}
	_, err = store.CreatePRSubscription(ctx, domain.PRSubscription{
		ID:        "sub_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12],
		SessionID: id,
		PRURL:     o.URL,
		PRNumber:  o.Number,
		Events:    []domain.PRSubscriptionEvent{domain.PREventReviewAddressed},
		Baseline:  domain.PRSubscriptionBaseline{Review: domain.PRReviewBaseline{Automatic: true}},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	})
	if errors.Is(err, domain.ErrPRSubscriptionLimitReached) {
		slog.Default().WarnContext(ctx, "lifecycle: no room for a review_addressed watch", "session", id, "pr", o.URL)
		return nil
	}
	return err
}

// trackReview brings what a review_addressed watch knows up to date with an observation.
func trackReview(b domain.PRReviewBaseline, scm *ports.SCMObservation, head string, details *domain.PullRequestDetails, now time.Time) domain.PRReviewBaseline {
	if head != "" && head != b.Head {
		if b.SinceHead == "" {
			b.SinceHead = head
		}
		b.Head, b.HeadAt = head, now
	}
	if scm == nil || scm.Review.Own == nil || b.Head == "" {
		return b
	}
	own := scm.Review.Own
	if b.ThreadsAt.IsZero() || own.RequestID == "" {
		b.KnownRequest = own.RequestID
	}
	b.Request, b.Threads, b.ThreadsAt = own.RequestID, own.Threads, now
	if review := own.Standing; review != nil && review.ID != b.ReviewID && review.SubmittedAt.After(b.ReviewAt) {
		b.ReviewID, b.ReviewAt, b.KnownRequest = review.ID, review.SubmittedAt, own.RequestID
		b.SinceHead = b.Head
		if review.TargetSHA != "" && committedAfter(details, b.Head, review.SubmittedAt) {
			b.SinceHead = review.TargetSHA
		}
	}
	return b
}

// committedAfter reports whether head is a commit made after at. A head that differs from the reviewed commit may also
// have been pushed while the review was being written, which does not answer it.
func committedAfter(details *domain.PullRequestDetails, head string, at time.Time) bool {
	if details == nil || len(details.Commits) == 0 {
		return false
	}
	last := details.Commits[len(details.Commits)-1]
	return last.SHA == head && last.CommittedAt.After(at)
}

// reviewAddressed says what the author did about the account's review, or returns "" while the author may still be at it.
func reviewAddressed(prLabel string, b domain.PRReviewBaseline, now time.Time) string {
	if b.Head == "" || b.ThreadsAt.IsZero() || b.ThreadsAt.Before(b.HeadAt) || now.Before(b.QuietAt()) {
		return ""
	}
	since := ""
	if b.Head != b.SinceHead {
		since = fmt.Sprintf(" New commits since then: %s..%s.", shortCommitSHA(b.SinceHead), shortCommitSHA(b.Head))
	}
	if prwatch.RequestedAgain(true, b.KnownRequest, b.Request) {
		return fmt.Sprintf("Your review was requested again on %s.%s%s", prLabel, since, answeredComments(b.Threads))
	}
	if since == "" || b.Threads.Open() > 0 || (b.ReviewID == "" && b.Threads.Mine == 0) {
		return ""
	}
	return fmt.Sprintf("The author has addressed your review of %s.%s%s", prLabel, since, answeredComments(b.Threads))
}

func answeredComments(t prwatch.WatchedThreads) string {
	out := " The review left no line comments, so nothing says which of its points were handled."
	switch open := t.Open(); {
	case open > 0:
		out = fmt.Sprintf(" %d of your %d comment threads are still unanswered.", open, t.Mine)
	case t.Mine > 0:
		out = fmt.Sprintf(" Every comment thread you started is answered (%s).", t.Answers())
	}
	if t.Partial {
		out += fmt.Sprintf(" Only the latest %d of the PR's %d comment threads were read, so check the older ones.", t.Read, t.Total)
	}
	return out
}
