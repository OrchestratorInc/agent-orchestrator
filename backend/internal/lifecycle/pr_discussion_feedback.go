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
// top-level conversation comments. Each is sent once per body, so an edit that
// changes the text is sent again. Bots, feedback from before the session
// started and the session's own writing are skipped. Locally the worker posts
// as the PR author with no mark of its own, so the author's conversation
// comments are skipped; the author's comment-only reviews are kept.
func (m *Manager) discussionFeedbackNudges(ctx context.Context, rec domain.SessionRecord, prURL, prAuthor string, reviews []domain.PullRequestReview) ([]pendingNudge, error) {
	var out []pendingNudge
	var commented []domain.PullRequestReview
	for _, review := range reviews {
		if review.State == domain.ReviewNone && review.AutoInjectReview && !review.SubmittedAt.Before(rec.CreatedAt) &&
			contract.IsActionableReview(review.State, review.IsBot, review.Body) {
			commented = append(commented, review)
		}
	}
	if len(commented) > 0 {
		own, pending, err := m.aoReviewIDs(ctx, rec.ID, prURL)
		if err != nil {
			return nil, err
		}
		for _, review := range commented {
			if pending || own.matches(review) {
				continue
			}
			out = append(out, pendingNudge{
				key: "review:" + prURL + ":" + review.ID, sig: "commented:" + feedbackBodySignature(review.Body),
				msg: formatCommentedReviewMessage(review), maxAttempts: reviewMaxNudge,
				fb: feedbackFacts{eventAt: review.SubmittedAt},
			})
		}
	}
	reader, ok := m.store.(prDetailsReader)
	if !ok || !rec.AutoInjectReview {
		return out, nil
	}
	details, found, err := reader.GetPRDetails(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("load conversation comments for %s: %w", prURL, err)
	}
	if !found {
		return out, nil
	}
	author := normalizeCommentAuthor(prAuthor)
	for _, comment := range details.Conversation {
		if comment.IsBot || strings.TrimSpace(comment.Body) == "" || comment.CreatedAt.Before(rec.CreatedAt) ||
			(author != "" && normalizeCommentAuthor(comment.Author) == author) {
			continue
		}
		out = append(out, pendingNudge{
			key: "comment:" + prURL + ":" + comment.ID, sig: "conversation:" + feedbackBodySignature(comment.Body),
			msg: formatConversationCommentMessage(comment), maxAttempts: reviewMaxNudge,
			fb: feedbackFacts{eventAt: comment.CreatedAt},
		})
	}
	return out, nil
}

// aoReviewIDs returns the GitHub reviews AO's reviewer posted on prURL for
// this worker, and whether a pass on it is still running: its review may be
// on GitHub before the pass records its id, so comment-only reviews wait.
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
	pending := false
	for _, run := range runs {
		if run.PRURL != prURL {
			continue
		}
		if run.Status.IsActive() {
			pending = true
		}
		if run.GithubReviewID != "" {
			own = append(own, run.GithubReviewID)
		}
	}
	return own, pending, nil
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
