package lifecycle

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// A PR reaction nudge can reach a Chat session long after it was decided on:
// when the agent is mid-turn, Chat queues the message and delivers it once the
// turn ends, which can be many minutes later (#9596). By then the thread may be
// resolved, CI green, the conflict gone, or the PR merged or closed, and the
// agent would act on feedback that no longer applies.
//
// So every PR nudge is sent under a client message id that names its reaction
// key, and Chat asks QueuedNudgeStale right before it dispatches a queued
// message. The answer comes from stored PR facts only: Chat dispatch must not
// wait on the provider, and the SCM observer keeps those facts fresh, including
// re-reading unresolved review threads on a bounded interval.

// uniqueNudgeDiscriminator makes each CI or merge-conflict send its own Chat
// message. Their dedup state can be re-armed (a conflict cleared and came
// back), so a deterministic id could equal an earlier delivered message's and
// Chat would drop the new one as a duplicate.
func uniqueNudgeDiscriminator() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "x"
	}
	return hex.EncodeToString(b[:])
}

// nudgeSigTag is a short, stable tag of a nudge's dedup signature. It leads the
// discriminator of a send-once nudge, so QueuedNudgeDropped can tell whether
// the message Chat dropped is the one the recorded signature stands for.
func nudgeSigTag(sig string) string {
	sum := sha256.Sum256([]byte(sig))
	return hex.EncodeToString(sum[:6])
}

// sendOnceNudgeClientID is the id of a CI, merge-conflict or changes-requested
// nudge: its signature tag, then a random part that keeps re-armed sends apart.
func sendOnceNudgeClientID(key, sig string) string {
	return domain.PRNudgeClientID(key, nudgeSigTag(sig)+"."+uniqueNudgeDiscriminator())
}

// sigTagFromClientID returns the signature tag a sendOnceNudgeClientID carries.
func sigTagFromClientID(clientMessageID string) (string, bool) {
	rest, ok := strings.CutPrefix(clientMessageID, domain.PRNudgeClientIDPrefix)
	if !ok {
		return "", false
	}
	_, discriminator, ok := strings.Cut(rest, ":")
	if !ok {
		return "", false
	}
	tag, _, ok := strings.Cut(discriminator, ".")
	if !ok || tag == "" {
		return "", false
	}
	return tag, true
}

// QueuedNudgeDropped is told when Chat cancelled a queued PR nudge because it
// no longer applied. The nudge never reached the agent, but sending it already
// recorded its signature as seen, so the same condition returning later (CI
// failing again with the same checks after a rerun went pending) would be
// suppressed forever. Forget that dedup state, the same way a cleared merge
// conflict re-arms its nudge, so the condition nudges again if it recurs.
//
// It only forgets the signature the dropped message carried: if a newer nudge
// with another signature was sent for the same key since, that one stands.
// Review-comment nudges are left alone: their Chat delivery is read back by a
// deterministic id, which already treats a cancelled message as settled.
//
// A PR watch that waited on the message is open again, so its PR is read again:
// the change that made the message stale was observed while the watch waited.
//
// Chat can report a drop while it shuts down, which must not cancel the record.
func (m *Manager) QueuedNudgeDropped(ctx context.Context, id domain.SessionID, clientMessageID string) error {
	ctx = context.WithoutCancel(ctx)
	released, err := m.dropQueuedNudge(ctx, id, clientMessageID)
	if released {
		if key, ok := domain.PRNudgeKeyFromClientID(clientMessageID); ok {
			if target, ok := parseNudgeKey(key); ok {
				m.refreshPR(target.prURL)
			}
		}
	}
	return err
}

func (m *Manager) dropQueuedNudge(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, error) {
	released, err := m.releaseWatch(ctx, id, clientMessageID)
	if err != nil {
		return false, err
	}
	m.forgetPreSteerCISnapshot(clientMessageID)
	key, ok := domain.PRNudgeKeyFromClientID(clientMessageID)
	if !ok {
		return released, nil
	}
	target, ok := parseNudgeKey(key)
	if !ok || target.kind == "comment" || m.guard == nil {
		return released, nil
	}
	tag, ok := sigTagFromClientID(clientMessageID)
	if !ok {
		return released, nil
	}
	// Deliberately not the per-key send lock: sendOnce holds it across the
	// Chat send, and that send can drain the queue and call back here for the
	// same key on the same goroutine. react.mu, which no send holds across the
	// relay, is enough to update the maps and the persisted payload.
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if !m.react.loaded[target.prURL] {
		if err := m.loadPRSignaturesLocked(ctx, target.prURL); err != nil {
			return released, err
		}
		m.react.loaded[target.prURL] = true
	}
	seen, ok := m.react.seen[key]
	if !ok || nudgeSigTag(seen) != tag {
		return released, nil
	}
	if m.react.unverified[key] == seen {
		m.react.ciResend[target.prURL] = true
	}
	delete(m.react.seen, key)
	delete(m.react.attempts, key)
	delete(m.react.unverified, key)
	if err := m.persistPRSignaturesLocked(ctx, target.prURL); err != nil {
		m.react.pendingRearm[target.prURL] = true // rearmMergeConflict retries the write on the next observation
		return released, errors.Errorf("re-arm dropped nudge %s: %w", key, err)
	}
	delete(m.react.pendingRearm, target.prURL)
	return released, nil
}

// reviewFeedbackClientID is the deterministic id a review-comment nudge is sent
// under; the comment relay reads that exact message's Chat delivery back.
func reviewFeedbackClientID(key, sig string, attempt int) string {
	sum := sha256.Sum256([]byte(key + "\x00" + sig))
	return domain.PRNudgeClientID(key, fmt.Sprintf("%x:%d", sum[:8], attempt))
}

// legacyReviewFeedbackClientID is the id review-comment nudges were sent under
// before they named their reaction key. It is only read back, so a message an
// older daemon queued is still settled instead of being sent a second time.
func legacyReviewFeedbackClientID(key, sig string, attempt int) string {
	return fmt.Sprintf(domain.ReviewFeedbackClientIDPrefix+"%x:%d", sha256.Sum256([]byte(key+"\x00"+sig)), attempt)
}

// nudgeTarget is a reaction key split into what it reacts to.
type nudgeTarget struct {
	kind   string // "ci", "merge-conflict", "review" or "comment"
	prURL  string
	detail string // the review id for "review", the comment id for "comment"
}

// parseNudgeKey splits the keys applyPRObservation builds: "ci:<url>",
// "merge-conflict:<url>", "review:<url>:<review id>" and
// "comment:<url>:<comment id>". A PR URL contains colons, so the trailing id is
// split off at the last one.
func parseNudgeKey(key string) (nudgeTarget, bool) {
	kind, rest, ok := strings.Cut(key, ":")
	if !ok || rest == "" {
		return nudgeTarget{}, false
	}
	switch kind {
	case "ci", "merge-conflict":
		return nudgeTarget{kind: kind, prURL: rest}, true
	case "review", "comment", "sub":
		i := strings.LastIndex(rest, ":")
		if i <= 0 {
			return nudgeTarget{}, false
		}
		return nudgeTarget{kind: kind, prURL: rest[:i], detail: rest[i+1:]}, true
	}
	return nudgeTarget{}, false
}

// QueuedNudgeStale reports whether a PR reaction nudge Chat queued for session
// id no longer applies, with a short reason, so Chat can drop it instead of
// delivering it. Anything that is not a PR nudge, or a PR AO no longer knows,
// is never stale: an unknown is delivered as before.
func (m *Manager) QueuedNudgeStale(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, string, error) {
	key, ok := domain.PRNudgeKeyFromClientID(clientMessageID)
	if !ok {
		return false, "", nil
	}
	return m.nudgeKeyStale(ctx, id, key, clientMessageID)
}

func (m *Manager) nudgeKeyStale(ctx context.Context, id domain.SessionID, key, clientMessageID string) (bool, string, error) {
	target, ok := parseNudgeKey(key)
	if !ok {
		return false, "", nil
	}
	if target.kind == "sub" {
		stale, err := m.subscriptionDeliveryStale(ctx, id, clientMessageID)
		return stale, "PR watch canceled, replaced or superseded", err
	}
	pr, found, err := m.store.GetPR(ctx, target.prURL)
	if err != nil {
		return false, "", errors.Errorf("load %s to revalidate a queued nudge: %w", target.prURL, err)
	}
	if !found {
		return false, "", nil
	}
	switch {
	case pr.Merged:
		return true, "the PR was merged", nil
	case pr.Closed:
		return true, "the PR was closed", nil
	case pr.SessionID != "" && pr.SessionID != id:
		return true, "the PR now belongs to another session", nil
	}
	switch target.kind {
	case "ci":
		if pr.CI != domain.CIFailing {
			return true, "CI on the PR is no longer failing", nil
		}
		if !pr.AutoInjectCI && m.usesBackgroundCI(ctx, clientMessageID) {
			return true, "automatic CI feedback was turned off for the PR", nil
		}
	case "merge-conflict":
		if mergeabilityClearsConflict(pr.Mergeability, pr.ProviderMergeable, pr.ProviderMergeStateStatus) {
			return true, "the PR no longer has merge conflicts", nil
		}
	case "review":
		if pr.Review != domain.ReviewChangesRequest {
			return true, "changes are no longer requested on the PR", nil
		}
		// The aggregate decision stays "changes requested" while any reviewer
		// requests changes, so check the review this nudge names.
		return m.queuedReviewStale(ctx, target)
	case "comment":
		return m.queuedCommentStale(ctx, target)
	}
	return false, "", nil
}

// queuedReviewStale reports a changes-requested nudge stale once the review it
// names no longer asks for changes: its state changed, or its author has since
// submitted a newer approval or change request that replaces it.
//
// A review missing from the stored list is not proof it was dismissed: the
// provider returns only the latest reviews (20 on GitHub), and a complete
// re-read prunes older rows, so a burst of later COMMENTED reviews can push an
// active change request out of the list. Absence is delivered as before; the
// caller's aggregate check still drops the nudge once no change request remains.
func (m *Manager) queuedReviewStale(ctx context.Context, target nudgeTarget) (bool, string, error) {
	reviews, err := m.store.ListPRReviews(ctx, target.prURL)
	if err != nil {
		return false, "", errors.Errorf("load reviews of %s to revalidate a queued nudge: %w", target.prURL, err)
	}
	var named *domain.PullRequestReview
	for i := range reviews {
		if reviews[i].ID == target.detail {
			named = &reviews[i]
			break
		}
	}
	if named == nil {
		return false, "", nil
	}
	if named.State != domain.ReviewChangesRequest {
		return true, "the review no longer requests changes", nil
	}
	author := normalizeCommentAuthor(named.Author)
	for _, r := range reviews {
		if r.ID == named.ID || normalizeCommentAuthor(r.Author) != author {
			continue
		}
		decisive := r.State == domain.ReviewApproved || r.State == domain.ReviewChangesRequest
		if decisive && r.SubmittedAt.After(named.SubmittedAt) {
			return true, "the reviewer submitted a newer review", nil
		}
	}
	return false, "", nil
}

// queuedCommentStale reports a review-comment nudge stale once its thread is
// resolved, or once the comment is no longer stored for the PR (deleted on the
// provider, or its thread pruned by a complete re-read).
func (m *Manager) queuedCommentStale(ctx context.Context, target nudgeTarget) (bool, string, error) {
	comments, err := m.store.ListPRComments(ctx, target.prURL)
	if err != nil {
		return false, "", errors.Errorf("load comments of %s to revalidate a queued nudge: %w", target.prURL, err)
	}
	var match *domain.PullRequestComment
	for i := range comments {
		c := &comments[i]
		if c.ID == target.detail || (strings.TrimSpace(c.ID) == "" && c.ThreadID == target.detail) {
			match = c
			break
		}
	}
	if match == nil {
		// A key built from a thread id (the comment had none) still matches
		// that thread's other comments.
		for i := range comments {
			if comments[i].ThreadID == target.detail {
				match = &comments[i]
				break
			}
		}
	}
	if match == nil {
		return true, "the review comment is no longer on the PR", nil
	}
	// Only the stored row decides. The send-time re-read's in-memory record of
	// resolved threads carries no observation time, so it could be older than a
	// stored reopening, and dropping a reopened thread's feedback would count as
	// delivered. The observer re-reads unresolved threads on a bounded interval,
	// so a resolution reaches the stored row soon enough.
	if match.Resolved {
		return true, "the review thread was resolved", nil
	}
	return false, "", nil
}
