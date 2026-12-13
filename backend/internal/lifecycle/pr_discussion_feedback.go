package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// prDetailsReader reads a PR's stored conversation comments. It is optional
// on the lifecycle store so focused reducer fakes need not implement it.
type prDetailsReader interface {
	GetPRDetails(ctx context.Context, prURL string) (domain.PullRequestDetails, bool, error)
}

// reviewRunLister lists a worker's AO review passes, whose own GitHub reviews
// are delivered by the review-done notice instead.
type reviewRunLister interface {
	ListReviewRunsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReviewRun, error)
}

const discussionFeedbackClosing = "\n\nAddress the feedback and push, or reply on the PR if you disagree. You should not need to re-fetch it unless you need additional context beyond what Orchestrator has provided here."

// discussionFeedbackNudges queues the PR feedback that is neither a review
// thread nor a changes-requested review: comment-only reviews with a body and
// top-level conversation comments. Both use "comment:" keys, so a Chat worker
// gets the delivery-aware relay. Keys carry the body's hash, so each revision
// is sent once with its own retry budget and an edit that changes the text is
// sent again. Bots, feedback from before the session
// started, AO's reviewer's reviews and the session's own writing are skipped. Locally the worker posts
// as the PR author with no mark of its own, so the author's conversation
// comments are skipped; the author's comment-only reviews are kept, except
// that an unmarked one waits while AO's reviewer, which posts as the author,
// has a pass running on the PR: it may be that pass's review, posted directly
// before the pass records its id. held reports such a review.
func (m *Manager) discussionFeedbackNudges(ctx context.Context, rec domain.SessionRecord, prURL, prAuthor string, reviews []domain.PullRequestReview) (out []pendingNudge, held bool, err error) {
	var commented []domain.PullRequestReview
	for _, review := range reviews {
		if review.State == domain.ReviewNone && review.AutoInjectReview && !review.SubmittedAt.Before(rec.CreatedAt) &&
			contract.IsActionableReview(review.State, review.IsBot, review.Body) {
			commented = append(commented, review)
		}
	}
	if len(commented) > 0 {
		own, passRunning, err := m.aoReviewIDs(ctx, rec.ID, prURL)
		if err != nil {
			return nil, false, err
		}
		author := normalizeCommentAuthor(prAuthor)
		for _, review := range commented {
			if domain.HasReviewRunMarker(review.Body) || own.matches(review) {
				continue
			}
			if passRunning && (author == "" || normalizeCommentAuthor(review.Author) == author) {
				held = true
				continue
			}
			sig := feedbackBodySignature(review.Body)
			out = append(out, pendingNudge{
				key: "comment:" + prURL + ":review:" + review.ID + ":" + sig, sig: "commented:" + sig,
				msg: formatCommentedReviewMessage(review), maxAttempts: reviewMaxNudge,
				fb: feedbackFacts{eventAt: review.SubmittedAt}, discussion: true,
			})
		}
	}
	reader, ok := m.store.(prDetailsReader)
	if !ok || !rec.AutoInjectReview {
		return out, held, nil
	}
	details, found, err := reader.GetPRDetails(ctx, prURL)
	if err != nil {
		return out, held, errors.Errorf("load conversation comments for %s: %w", prURL, err)
	}
	if !found {
		return out, held, nil
	}
	author := normalizeCommentAuthor(prAuthor)
	for _, comment := range details.Conversation {
		if comment.IsBot || strings.TrimSpace(comment.Body) == "" || comment.CreatedAt.Before(rec.CreatedAt) ||
			(author != "" && normalizeCommentAuthor(comment.Author) == author) {
			continue
		}
		sig := feedbackBodySignature(comment.Body)
		out = append(out, pendingNudge{
			key: "comment:" + prURL + ":" + comment.ID + ":" + sig, sig: "conversation:" + sig,
			msg: formatConversationCommentMessage(comment), maxAttempts: reviewMaxNudge,
			fb: feedbackFacts{eventAt: comment.CreatedAt}, discussion: true,
		})
	}
	return out, held, nil
}

// discussionDue reports whether a needs-input hold is about to drop discussion
// feedback that has not been sent yet.
func (m *Manager) discussionDue(ctx context.Context, prURL string, nudges []pendingNudge) bool {
	for _, n := range nudges {
		if !n.discussion {
			continue
		}
		if due, _, err := m.nudgeDue(ctx, prURL, n.key, n.sig, n.maxAttempts); err != nil || due {
			return true
		}
	}
	return false
}

func (m *Manager) setHeldFeedback(prURL string, held bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !held {
		delete(m.heldFeedback, prURL)
		return
	}
	if m.heldFeedback == nil {
		m.heldFeedback = map[string]bool{}
	}
	m.heldFeedback[prURL] = true
}

// HasHeldFeedback reports whether the last observation of prURL held back a
// conversation comment or comment-only review, because the session needed
// input or AO's review pass on the PR had not recorded its review yet. Nothing else on the PR has to change for it to be sent later, so the
// SCM observer keeps running the lifecycle for the PR until this clears.
func (m *Manager) HasHeldFeedback(prURL string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.heldFeedback[prURL]
}

// aoReviewIDs returns the GitHub reviews AO's reviewer recorded posting on
// prURL for this worker, and whether a pass on it is still running. Reviews
// it posts carry its marker when the reviewer keeps it.
func (m *Manager) aoReviewIDs(ctx context.Context, id domain.SessionID, prURL string) (aoReviews, bool, error) {
	lister, ok := m.store.(reviewRunLister)
	if !ok {
		return nil, false, nil
	}
	runs, err := lister.ListReviewRunsBySession(ctx, id)
	if err != nil {
		return nil, false, err
	}
	var own aoReviews
	running := false
	for _, run := range runs {
		if run.PRURL != prURL {
			continue
		}
		if run.GithubReviewID != "" {
			own = append(own, run.GithubReviewID)
		} else if run.Status.IsActive() {
			running = true
		}
	}
	return own, running, nil
}

type aoReviews []string

func (a aoReviews) matches(review domain.PullRequestReview) bool {
	for _, id := range a {
		if review.ID == id || strings.HasSuffix(review.URL, "#pullrequestreview-"+id) {
			return true
		}
	}
	return false
}

func feedbackBodySignature(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:8])
}

func formatCommentedReviewMessage(review domain.PullRequestReview) string {
	var msg strings.Builder
	fmt.Fprintf(&msg, "A review comment from @%s is on your PR.", feedbackAuthor(review.Author))
	if !review.SubmittedAt.IsZero() {
		fmt.Fprintf(&msg, " Submitted at %s.", providerEventTime(review.SubmittedAt))
	}
	fmt.Fprintf(&msg, "\n\nReview body:\n%s", domain.SanitizeControlChars(review.Body))
	if review.URL != "" {
		fmt.Fprintf(&msg, "\n\nReview URL: %s", domain.SanitizeControlChars(review.URL))
	}
	if review.ID != "" {
		fmt.Fprintf(&msg, "\nReview ID: %s", domain.SanitizeControlChars(review.ID))
	}
	msg.WriteString(discussionFeedbackClosing)
	return msg.String()
}

func formatConversationCommentMessage(comment domain.PullRequestConversationComment) string {
	var msg strings.Builder
	fmt.Fprintf(&msg, "A comment from @%s is on your PR.", feedbackAuthor(comment.Author))
	if !comment.CreatedAt.IsZero() {
		fmt.Fprintf(&msg, " Posted at %s.", providerEventTime(comment.CreatedAt))
	}
	fmt.Fprintf(&msg, "\n\nComment:\n%s", domain.SanitizeControlChars(comment.Body))
	if comment.URL != "" {
		fmt.Fprintf(&msg, "\n\nComment URL: %s", domain.SanitizeControlChars(comment.URL))
	}
	msg.WriteString(discussionFeedbackClosing)
	return msg.String()
}

func feedbackAuthor(login string) string {
	author := domain.SanitizeControlChars(login)
	if strings.TrimSpace(author) == "" {
		return "unknown reviewer"
	}
	return author
}
