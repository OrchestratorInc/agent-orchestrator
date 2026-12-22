package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/contract"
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

const discussionFeedbackClosing = "\n\nIf this asks for a code change, make it; otherwise reply on the PR. Do not push only to acknowledge it. You should not need to re-fetch it unless you need additional context beyond what Orchestrator has provided here."

// maxDiscussionRevisions is how many revisions of one comment or review are
// sent: an edit after that (a reporter's sticky comment, say) is not.
const maxDiscussionRevisions = 2

// commandOnly matches a body that is only a slash command or a mention with
// at most one word after it ("/retest", "@coderabbitai review"): a request to
// a tool, not feedback for the agent.
var commandOnly = regexp.MustCompile(`^\s*(/\S+|@\S+)(\s+\S+)?\s*$`)

// discussionFeedbackNudges queues the PR feedback that is neither a review
// thread nor a changes-requested review: comment-only reviews with a body and
// top-level conversation comments. Both use "comment:" keys, so a Chat worker
// gets the delivery-aware relay. Keys carry the body's hash, so each revision
// is sent once with its own retry budget and an edit that changes the text is
// sent again. Bots, feedback from before the session
// started, AO's reviewer's reviews and the session's own writing are skipped.
// self is the account the agent posts as (the SCM viewer, or the PR author
// when that is unknown), with no mark of its own, so its conversation
// comments are skipped; its comment-only reviews are kept, except that an
// unmarked one waits while AO's reviewer, which posts as self too, has a pass
// running on the PR: it may be that pass's review, posted before the pass
// records its id. held reports such a review.
func (m *Manager) discussionFeedbackNudges(ctx context.Context, rec domain.SessionRecord, prURL, self string, reviews []domain.PullRequestReview) (out []pendingNudge, held bool, err error) {
	// Feedback older than the first time AO looked at this PR's discussion is
	// history, not news: the cutoff keeps an upgrade or a claim from sending it.
	since, err := m.discussionSince(ctx, prURL)
	if err != nil {
		return nil, false, err
	}
	if rec.CreatedAt.After(since) {
		since = rec.CreatedAt
	}
	var commented []domain.PullRequestReview
	for _, review := range reviews {
		if review.State == domain.ReviewNone && review.AutoInjectReview && !review.SubmittedAt.Before(since) &&
			contract.IsActionableReview(review.State, review.IsBot, review.Body) && !commandOnly.MatchString(review.Body) {
			commented = append(commented, review)
		}
	}
	if len(commented) > 0 {
		own, passRunning, err := m.aoReviewIDs(ctx, rec.ID, prURL)
		if err != nil {
			return nil, false, err
		}
		author := normalizeCommentAuthor(self)
		for _, review := range commented {
			if domain.HasReviewRunMarker(review.Body) || own.matches(review) {
				continue
			}
			if passRunning && (author == "" || normalizeCommentAuthor(review.Author) == author) {
				held = true
				continue
			}
			sig := feedbackBodySignature(review.Body)
			prefix := "comment:" + prURL + ":review:" + review.ID + ":"
			if capped, err := m.revisionsCapped(ctx, prURL, prefix, prefix+sig); err != nil || capped {
				if err != nil {
					return nil, false, err
				}
				continue
			}
			out = append(out, pendingNudge{
				key: prefix + sig, sig: "commented:" + sig,
				msg: formatCommentedReviewMessage(review), maxAttempts: reviewMaxNudge,
				fb: feedbackFacts{eventAt: review.SubmittedAt},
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
	author := normalizeCommentAuthor(self)
	for _, comment := range details.Conversation {
		if comment.IsBot || strings.TrimSpace(comment.Body) == "" || comment.CreatedAt.Before(since) ||
			commandOnly.MatchString(comment.Body) || (author != "" && normalizeCommentAuthor(comment.Author) == author) {
			continue
		}
		sig := feedbackBodySignature(comment.Body)
		if comment.BodyHash != "" {
			sig = comment.BodyHash
		}
		prefix := "comment:" + prURL + ":" + comment.ID + ":"
		capped, err := m.revisionsCapped(ctx, prURL, prefix, prefix+sig)
		if err != nil {
			return out, held, err
		}
		if capped {
			continue
		}
		out = append(out, pendingNudge{
			key: prefix + sig, sig: "conversation:" + sig,
			msg: formatConversationCommentMessage(comment), maxAttempts: reviewMaxNudge,
			fb: feedbackFacts{eventAt: comment.CreatedAt},
		})
	}
	return out, held, nil
}

// discussionSince is when AO first looked at prURL's discussion feedback,
// stamped now on that first look. It is kept in the PR's dedup state and
// persisted with that state's next write, so a quiet poll writes nothing.
func (m *Manager) discussionSince(ctx context.Context, prURL string) (time.Time, error) {
	key := "discussion-since:" + prURL
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return time.Time{}, err
		}
		m.react.loaded[prURL] = true
	}
	if at, err := time.Parse(time.RFC3339Nano, m.react.seen[key]); err == nil {
		return at, nil
	}
	now := m.clock().UTC()
	m.react.seen[key] = now.Format(time.RFC3339Nano)
	return now, nil
}

// revisionsCapped reports whether maxDiscussionRevisions revisions of one
// comment (keys starting with prefix) were already sent and key is not one.
func (m *Manager) revisionsCapped(ctx context.Context, prURL, prefix, key string) (bool, error) {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return false, err
		}
		m.react.loaded[prURL] = true
	}
	if _, sent := m.react.seen[key]; sent {
		return false, nil
	}
	revisions := 0
	for k := range m.react.seen {
		if strings.HasPrefix(k, prefix) {
			revisions++
		}
	}
	return revisions >= maxDiscussionRevisions, nil
}

// heldObservation is what re-running a held PR's lifecycle needs.
type heldObservation struct {
	id  domain.SessionID
	o   ports.PRObservation
	scm *ports.SCMObservation
}

// setHeldFeedback records (held) or forgets prURL's held observation.
func (m *Manager) setHeldFeedback(prURL string, held bool, h heldObservation) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !held {
		delete(m.heldFeedback, prURL)
		return
	}
	if m.heldFeedback == nil {
		m.heldFeedback = map[string]heldObservation{}
	}
	m.heldFeedback[prURL] = h
}

// HasHeldFeedback reports whether the last observation of prURL held back a
// comment-only review because AO's review pass on the PR had not recorded its
// review yet.
func (m *Manager) HasHeldFeedback(prURL string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.heldFeedback[prURL]
	return ok
}

// RelayHeldFeedback re-runs the lifecycle of every PR holding a review for an
// AO review pass, from its last observation and the stored reviews, without
// asking the SCM provider for anything. Each run records or drops the hold.
func (m *Manager) RelayHeldFeedback(ctx context.Context) {
	m.mu.Lock()
	held := make([]heldObservation, 0, len(m.heldFeedback))
	for _, h := range m.heldFeedback {
		held = append(held, h)
	}
	m.mu.Unlock()
	for _, h := range held {
		if err := m.applyPRObservation(ctx, h.id, h.o, h.scm); err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: relay held PR feedback", "session", h.id, "pr", h.o.URL, "err", err)
		}
	}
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
	if comment.BodyTruncated {
		msg.WriteString("\n(truncated, see the link)")
	}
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
