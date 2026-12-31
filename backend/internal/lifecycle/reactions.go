package lifecycle

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

const reviewMaxNudge = 3

// reviewThreadRereadTimeout bounds the send-time review-thread re-read. It sits
// well under the observer's 30s lifecycle budget so a slow review endpoint
// cannot spend the time the queued CI and merge-conflict nudges need to send.
// A var so tests can shorten it.
var reviewThreadRereadTimeout = 10 * time.Second

type reactionState struct {
	mu       sync.Mutex
	seen     map[string]string
	attempts map[string]int
	// sentAt is when each key's nudge was last sent, so the board can tell a
	// conflict the agent was told about a while ago from a fresh one, and
	// sentHead the PR head it was sent on.
	sentAt   map[string]time.Time
	sentHead map[string]string
	// followUps counts the "still outstanding" reminders per key and head
	// (see SweepPRFollowUps).
	followUps map[string]domain.FollowUp
	// resumes counts the sweep's starts of a stopped agent per key and head,
	// persisted so a restart does not hand the work a fresh budget.
	resumes map[string]domain.FollowUp
	// inherited names, per CI key, the check a PR failed only because its
	// base branch does. No longer written: the verdict is judged afresh each
	// time (see judgeAgainstBase); kept so older records still load and clear.
	inherited map[string]string
	// unpersisted marks PR URLs whose last nudge-record write failed; the PR
	// follow-up sweep writes them again (see retryUnpersistedNudges).
	unpersisted map[string]bool
	// loaded tracks PR URLs whose persisted dedup payload has been merged into
	// seen/attempts during this process. Lazy: we only pay the DB read on the
	// first reaction touching each PR after startup.
	loaded map[string]bool
	// pendingRearm tracks PR URLs whose merge-conflict or dropped-nudge re-arm has been applied
	// in memory but whose durable write failed. The in-memory delete stands (a
	// conflict returning in this process must still nudge), so without this the
	// next re-arm would see nothing armed, take the early return, and never
	// retry the store — leaving the stale "conflicting" signature on disk to
	// suppress the nudge after a restart. Cleared once the write lands.
	pendingRearm map[string]bool
	// sending holds one lock per dedup key, taken across a key's whole
	// check-send-record span, so mu is free while a nudge is written and a
	// send wedged on one session's pane does not hold up other sessions'.
	sending map[string]*sync.Mutex
	// resolvedThreads keeps, per PR URL, the threads a send-time re-read last
	// reported resolved. A later partial re-read can leave a thread out of its
	// window, and the stored rows still say unresolved until the next poll, so
	// the latest explicit status is what keeps that comment from being relayed.
	resolvedThreads map[string]map[string]bool
	// unverified is the persisted record of uncertain steers: a daemon that restarts before the turn's check ran sends
	// them again.
	unverified map[string]string
	// ciResend holds the PR URLs whose CI failure may not have reached the agent and is owed again.
	ciResend map[string]bool
}

func newReactionState() reactionState {
	return reactionState{seen: map[string]string{}, attempts: map[string]int{}, sentAt: map[string]time.Time{}, sentHead: map[string]string{}, followUps: map[string]domain.FollowUp{}, resumes: map[string]domain.FollowUp{}, inherited: map[string]string{}, unpersisted: map[string]bool{}, loaded: map[string]bool{}, pendingRearm: map[string]bool{}, sending: map[string]*sync.Mutex{}, resolvedThreads: map[string]map[string]bool{}, unverified: map[string]string{}, ciResend: map[string]bool{}}
}

// lockKey takes key's send lock and returns its unlock.
func (r *reactionState) lockKey(key string) func() {
	r.mu.Lock()
	l, ok := r.sending[key]
	if !ok {
		l = &sync.Mutex{}
		r.sending[key] = l
	}
	r.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// reactionPayload is the JSON document persisted in pr.last_nudge_signature.
// Keeping the schema explicit (and stable) lets the daemon restart and resume
// the existing dedup state without re-nudging an agent.
type reactionPayload = domain.NudgeLog

// pendingNudge is one actionable PR nudge queued by ApplyPRObservation. Queuing
// each condition's nudge (instead of sending inline and returning) keeps the
// conditions independent — none can suppress another — and centralizes the
// send + dedup in a single loop.
type pendingNudge struct {
	key         string
	sig         string
	msg         string
	maxAttempts int
	// urgent routes the send through sessionguard.NudgeUrgent instead of
	// Nudge: it still reaches a session idle at a needs-input prompt instead
	// of being suppressed until the agent resumes. Reserved for the
	// merge-conflict nudge (see ApplyPRObservation) — every other nudge type
	// keeps the ordinary Nudge gate.
	urgent bool
	// threadID is the review thread a review-comment nudge relays; it is
	// re-checked against the provider right before sending.
	threadID string
	// fb carries the nudge's latency facts to ao.pr_feedback.delivered.
	fb       feedbackFacts
	ciChecks []ciCheckRef
	watches  []domain.PRSubscription
	clientID string
}

// ApplyPRObservation reacts to a fetched PR observation after the PR service has
// persisted it. It does not write PR rows; it owns PR-driven lifecycle effects
// and sends actionable agent nudges such as rebase, fix-CI, and
// address-review-feedback prompts.
func (m *Manager) ApplyPRObservation(ctx context.Context, id domain.SessionID, o ports.PRObservation) error {
	return m.applyPRObservation(ctx, id, o, nil)
}

// applyPRObservation is ApplyPRObservation given the SCM observation o was
// projected from, when there is one, so review feedback can be re-checked
// against the provider before it is relayed.
func (m *Manager) applyPRObservation(ctx context.Context, id domain.SessionID, o ports.PRObservation, scm *ports.SCMObservation) error {
	if !o.Fetched {
		return nil
	}
	// A PR observation is this session's earliest opportunity to durably record
	// "this session produced a PR" — reconcile immediately rather than waiting
	// for the artifact-output poller's next tick. A failure here must not
	// swallow the nudge delivery below, so it is logged, not returned.
	if err := m.ReconcileSessionOutputType(ctx, id); err != nil {
		slog.Default().Warn("lifecycle: reconcile session output type", "session", id, "err", err)
	}
	if !o.Merged && !o.Closed {
		m.mu.Lock()
		delete(m.teardownAdmitted, id)
		m.mu.Unlock()
	}
	ident := prIdentity(o)
	ownerSubNudges, otherSubNudges, subErr := m.collectPRSubscriptionNudges(ctx, id, o, scm)
	otherSubErr := m.dispatchOtherPRSubscriptionNudges(ctx, o.URL, ident, otherSubNudges)
	// A PR reaching a terminal state (merged or closed) no longer ends the
	// session on its own: a session may own several PRs. Terminate only when no
	// open PR remains and at least one of them merged. The observer persists the
	// PR row before calling lifecycle, so the store already reflects this
	// transition when sessionComplete reads it.
	if o.Merged || o.Closed {
		if len(ownerSubNudges) > 0 {
			if err := m.queueFeedback(ctx, id, o.URL, ident, ownerSubNudges); err != nil {
				return errors.Join(err, subErr, otherSubErr)
			}
		}
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil || !ok {
			return errors.Join(err, subErr, otherSubErr)
		}
		retry, err := m.archiveMerged(ctx, id, rec.ControllerOwner())
		if retry {
			m.scheduleDeferredMerge(ctx, id, rec.ControllerOwner())
		}
		return errors.Join(err, subErr, otherSubErr)
	}
	if o.CI == domain.CIPassing || o.CI == domain.CIPending {
		m.clearCIResend(ctx, o.URL)
	}
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok {
		return err
	}
	// Re-arm the merge-conflict dedup on a definitively-cleared observation
	// BEFORE the dead-session delivery gate below. Re-arming is non-delivery
	// bookkeeping — it only drops this PR's dedup entry in the store, it writes
	// nothing to a pane — so it must run even for a session that has exited or is
	// terminated. Otherwise conflicting -> agent exits -> mergeable -> agent
	// restored -> conflicting keeps the durable "conflicting" signature and
	// sendOnce swallows the recurrence: exited sessions are still polled, and a
	// terminated session that is later restored resumes polling, so the cleared
	// state must land regardless of current liveness. The error is deferred past
	// the nudge send loop (returned as rearmErr) so a persist failure here cannot
	// discard CI/review nudges an unstable PR still queues below.
	var rearmErr error
	if mergeabilityClearsConflict(o.Mergeability, o.ProviderMergeable, o.ProviderMergeStateStatus) {
		rearmErr = m.rearmMergeConflict(ctx, o.URL)
	}
	// A genuinely dead session — terminated, or its pane already exited to a
	// shell — has nowhere to deliver any nudge, merge-conflict included, so
	// return once the non-delivery re-arm above has run.
	if rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
		m.setHeldFeedback(o.URL, false, heldObservation{})
		return errors.Join(rearmErr, subErr, otherSubErr)
	}
	// cannotNudge's remaining condition, needs-input, defers CI-failure and
	// review-feedback nudges until the agent is active again: both are
	// actionable only by the agent, so re-surfacing them once it resumes loses
	// nothing. A merge conflict is different — the human parked at the
	// needs-input prompt may be exactly who needs to act (rebase it themselves,
	// or redirect the agent), so the merge-conflict nudge below is deliberately
	// exempted from this gate instead of loosening it for every nudge type. It
	// still funnels through sendOnce's urgent path (sessionguard.NudgeUrgent),
	// which refuses while the session is blocked on a live permission dialog and
	// while it sits at a waiting_input prompt on a harness that cannot prove that
	// prompt is a genuine idle composer rather than a masked permission decision
	// (the urgentNudgeWaitingInputSafe gate) — so only a provably-idle needs-input
	// prompt is pasted into unsolicited.
	needsInput := rec.Activity.State.NeedsInput()
	// A single PR can trip several actionable conditions at once (failing CI,
	// unresolved review comments, a merge conflict). Queue every applicable nudge
	// and send them together, so each surfaces independently instead of one
	// returning early and hiding the rest — the bug this reducer had, where a CI
	// failure suppressed review feedback on the same PR. Each nudge self-dedups
	// via sendOnce; a send error short-circuits, and nudges already sent have
	// persisted their own dedup signature so the next poll retries only the rest.
	var nudges []pendingNudge
	nudges = append(nudges, ownerSubNudges...)
	var ciPolicyErr, discussionErr error
	var discussionHeld bool
	// The observation facts every SCM feedback nudge carries to its send.
	var base feedbackFacts
	if scm != nil {
		base.observedAt, base.trigger = scm.ObservedAt, scm.Trigger
	}

	// The CI and review nudges are built even while the session needs input, so
	// a held one can later report how long it waited; the session flush and its
	// guard keep them from being sent. While the session needs input a read failure is
	// ignored, as it was when nothing was built.
	buildErr := func() error {
		reviews, err := m.store.ListPRReviews(ctx, o.URL)
		if err != nil {
			return errors.Errorf("list persisted reviews for %s: %w", o.URL, err)
		}
		comments, err := m.store.ListPRComments(ctx, o.URL)
		if err != nil {
			return errors.Errorf("list persisted comments for %s: %w", o.URL, err)
		}
		// The worker posts with the PR author's account, so its own replies
		// ("Fixed in abc123") come back as review comments; never inject them.
		// Unknown author (no PR row yet): nothing is filtered.
		var prAuthor string
		if pr, ok, err := m.store.GetPR(ctx, o.URL); err == nil && ok {
			prAuthor = pr.Author
		}
		o.Comments = prCommentObservations(withoutPRAuthorReplies(comments, prAuthor))

		if o.CI == domain.CIFailing {
			pr, ok, err := m.store.GetPR(ctx, o.URL)
			switch {
			case err != nil:
				ciPolicyErr = errors.Errorf("load CI injection policy for %s: %w", o.URL, err)
			case !ok:
				ciPolicyErr = errors.Errorf("load CI injection policy for %s: PR not found", o.URL)
			case !pr.AutoInjectCI:
				m.clearCIResend(ctx, o.URL)
			default:
				checks := failedPRChecks(o.Checks)
				// Checks its base branch fails too are not the PR's to fix:
				// each rerun or rebase onto that broken base would otherwise
				// nudge the agent again.
				if len(checks) > 0 {
					switch verdict, _ := m.judgeAgainstBase(ctx, pr, nil); verdict {
					case baseInherited:
						m.clearCIResend(ctx, o.URL)
						checks = nil
					case baseWaiting:
						checks = nil
					}
				}
				if len(checks) > 0 {
					msg := formatCIFailureMessage(checks)
					if ident != "your PR" {
						msg = strings.Replace(msg, "your PR", ident, 1)
					}
					if o.URL != "" {
						msg += "\nPR: " + domain.SanitizeControlChars(o.URL)
					}
					nudges = append(nudges, pendingNudge{key: "ci:" + o.URL, sig: ciFailureSignature(checks), msg: msg, maxAttempts: 0,
						fb:       base.with(deliverytelemetry.FeedbackCIFailed, latestCheckCompletion(checks)),
						ciChecks: ciCheckRefsFromObservations(checks)})
				}
			}
		}

		if hasUnresolvedComments(o.Comments) {
			comments := unresolvedReviewComments(o.Comments)
			for _, comment := range comments {
				if !comment.AutoInjectReview {
					continue
				}
				commentSlice := []ports.PRCommentObservation{comment}
				msg := formatReviewCommentsMessage(commentSlice)
				if ident != "your PR" {
					msg = strings.Replace(msg, "your PR", ident, 1)
				}
				if o.URL != "" {
					msg += "\nPR: " + domain.SanitizeControlChars(o.URL)
				}
				sig := reviewCommentsSignature(commentSlice)
				if sig == "" {
					sig = string(o.Review)
				}
				// Per comment, like the review loop below: a shared key is a
				// shared signature slot and a shared attempt budget.
				nudges = append(nudges, pendingNudge{key: commentNudgeKey(o.URL, comment), sig: sig, msg: msg, maxAttempts: reviewMaxNudge, threadID: comment.ThreadID,
					fb: base.with(deliverytelemetry.FeedbackReviewComment, comment.CreatedAt)})
			}
		}

		if o.Review == domain.ReviewChangesRequest {
			for _, review := range reviews {
				if review.State != domain.ReviewChangesRequest || !review.AutoInjectReview ||
					!contract.IsActionableReview(review.State, review.IsBot, review.Body) {
					continue
				}
				msg := formatReviewChangesRequestedMessage(review)
				if ident != "your PR" {
					msg = strings.Replace(msg, "your PR", ident, 1)
				}
				if o.URL != "" && review.URL == "" {
					msg += "\nPR: " + domain.SanitizeControlChars(o.URL)
				}
				nudges = append(nudges, pendingNudge{key: reviewNudgeKey(o.URL, review.ID), sig: string(review.State), msg: msg, maxAttempts: reviewMaxNudge,
					fb: base.with(deliverytelemetry.FeedbackChangesRequested, review.SubmittedAt)})
			}
		}
		// Deferred like the CI policy error, so a failed discussion read cannot
		// hold back the nudges already queued.
		// The agent posts as the SCM viewer, which is not the PR author on a
		// claimed PR; the author stands in only when the viewer is unknown.
		self := prAuthor
		if scm != nil && strings.TrimSpace(scm.Viewer) != "" {
			self = scm.Viewer
		}
		feedback, held, err := m.discussionFeedbackNudges(ctx, rec, o.URL, self, reviews)
		discussionErr, discussionHeld = err, held
		for _, n := range feedback {
			if ident != "your PR" {
				n.msg = strings.Replace(n.msg, "your PR", ident, 1)
			}
			n.fb = base.with(deliverytelemetry.FeedbackReviewComment, n.fb.eventAt)
			nudges = append(nudges, n)
		}
		return nil
	}()
	// Whether every nudge condition was read, kept before a needs-input session
	// discards the policy error: an unread condition must not prune its hold.
	builtAll := buildErr == nil && ciPolicyErr == nil && discussionErr == nil
	if needsInput {
		ciPolicyErr, discussionErr = nil, nil
	} else if buildErr != nil {
		return buildErr
	}

	// Only the merge-conflict nudge needs a store read (its switch). A read
	// error there must NOT discard the CI/review nudges already queued above —
	// returning early here would re-introduce the "one condition suppresses the
	// others" coupling this queue was built to remove. So on error we skip only
	// the merge-conflict nudge (it self-heals on the next poll) and defer the
	// error past the send loop, still surfacing it so the observer logs and
	// re-polls.
	var blockedCheckErr error
	if o.Mergeability == domain.MergeConflicting {
		// The session's "Automatically fix CI failures" switch also covers merge
		// conflicts, so a session reviewing someone else's PR with the switch off
		// is never told to rebase it. Fail closed: an unreadable policy skips
		// this nudge and is surfaced below.
		//
		// A PR stacked on another open PR is nudged too. The provider judges
		// it against its base, the parent's branch, so a conflict there is one
		// with the parent's current head (usually after the parent rebased),
		// and the parent landing never clears it: rebasing onto that branch
		// does, and the agent can do it now.
		pr, prFound, prErr := m.store.GetPR(ctx, o.URL)
		switch {
		case prErr != nil:
			blockedCheckErr = errors.Errorf("load CI injection policy for %s: %w", o.URL, prErr)
		case !prFound:
			blockedCheckErr = errors.Errorf("load CI injection policy for %s: PR not found", o.URL)
		case pr.AutoInjectCI && m.stackParentMoving(ctx, o.URL):
			// Stacked on a parent still moving: rebasing now would have to be
			// done again. The follow-up sweep tells it once the parent settles.
		case pr.AutoInjectCI:
			nudges = append(nudges, pendingNudge{key: mergeConflictKey(o.URL), sig: mergeConflictSignature(o.Mergeability, pr.HeadSHA), msg: mergeConflictMessage(ident, o.TargetBranch, o.URL), maxAttempts: 0, urgent: true,
				fb: base.with(deliverytelemetry.FeedbackMergeConflict, time.Time{})})
		}
	}
	// nudges now holds every condition this observation shows. A hold whose
	// condition is gone ended its episode; a later one must start its own. A
	// failed read leaves the set incomplete, so nothing is pruned then.
	if builtAll && blockedCheckErr == nil {
		// A conflict ends only when mergeability definitively clears it, not
		// while GitHub is still computing it (UNKNOWN).
		keep := ""
		if !mergeabilityClearsConflict(o.Mergeability, o.ProviderMergeable, o.ProviderMergeStateStatus) {
			keep = mergeConflictKey(o.URL)
		}
		m.fb.pruneHolds(o.URL, nudges, keep)
	}
	if needsInput {
		m.recordInputHolds(ctx, o.URL, nudges, string(rec.Activity.State))
	}
	// A review held for AO's running review pass is not queued, so the observer
	// must run this again once the pass records its review.
	m.setHeldFeedback(o.URL, discussionHeld && !o.Merged && !o.Closed, heldObservation{id: id, o: o, scm: scm})
	// The definitively-cleared re-arm (#4528) runs above the dead-session gate,
	// not here, so an exited/restored session still drops its stale "conflicting"
	// signature; rearmErr is surfaced at the end of this function alongside the
	// other deferred read errors.

	nudges, err = m.dropResolvedThreads(ctx, scm, o.URL, nudges)
	if err != nil {
		return err
	}
	// The session's flush sends these with its other PRs' feedback and any
	// "review done" notice, which goes after the comments it reports on.
	if err := m.queueFeedback(ctx, id, o.URL, ident, nudges); err != nil {
		return err
	}
	// Surface deferred policy/parent-stack read errors only after independent
	// nudges have been sent, so one failed lookup cannot hide another reaction.
	if ciPolicyErr != nil {
		return ciPolicyErr
	}
	if discussionErr != nil {
		return discussionErr
	}
	if blockedCheckErr != nil {
		return errors.Join(blockedCheckErr, subErr, otherSubErr)
	}
	return errors.Join(rearmErr, subErr, otherSubErr)
}

// dropResolvedThreads re-reads the PR's review threads from the provider when
// a review-comment nudge is still due, and drops the nudges whose thread was
// resolved after the poll that stored it. A thread a re-read reported resolved
// stays dropped until a later re-read reports it unresolved, even if a partial
// window leaves it out. A failed or timed-out read keeps the stored threads the
// nudges were built from, minus those already seen resolved.
func (m *Manager) dropResolvedThreads(ctx context.Context, scm *ports.SCMObservation, prURL string, nudges []pendingNudge) ([]pendingNudge, error) {
	m.mu.Lock()
	reader := m.reviewThreads
	m.mu.Unlock()
	if reader == nil || scm == nil || m.guard == nil {
		return nudges, nil
	}
	due := false
	for _, n := range nudges {
		if n.threadID == "" {
			continue
		}
		ok, _, err := m.nudgeDue(ctx, prURL, n.key, n.sig, n.maxAttempts)
		if err != nil {
			return nil, err
		}
		if ok {
			due = true
			break
		}
	}
	if !due {
		return nudges, nil
	}
	readCtx, cancel := context.WithTimeout(ctx, reviewThreadRereadTimeout)
	review, err := reader.ReviewThreads(readCtx, *scm)
	cancel()
	if err != nil {
		slog.Default().Warn("lifecycle: re-read review threads before relaying feedback", "pr", prURL, "err", err)
	}
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	resolved := m.react.resolvedThreads[prURL]
	if err == nil {
		for _, th := range review.Threads {
			switch {
			case th.Resolved && resolved == nil:
				resolved = map[string]bool{th.ID: true}
				m.react.resolvedThreads[prURL] = resolved
			case th.Resolved:
				resolved[th.ID] = true
			default:
				delete(resolved, th.ID)
			}
		}
	}
	kept := make([]pendingNudge, 0, len(nudges))
	for _, n := range nudges {
		if n.threadID == "" || !resolved[n.threadID] {
			kept = append(kept, n)
		}
	}
	return kept, nil
}

func canAutoArchiveOnPRMerge(rec domain.SessionRecord) bool {
	return rec.TerminateOnPRMerge && rec.Kind != domain.KindOrchestrator
}

// ArchiveMergedWorkers archives the open, idle workers whose pull requests all
// merged. It runs periodically and when Archive on merge is turned on: merges seen while it was
// off are not reported again for an unchanged PR. Each goes through teardown
// admission, so a worker that resumed after the list was read is left running;
// one still working is archived when it goes idle.
func (m *Manager) ArchiveMergedWorkers(ctx context.Context, sessions []domain.SessionRecord) {
	for _, rec := range sessions {
		if rec.IsTerminated || !canAutoArchiveOnPRMerge(rec) {
			continue
		}
		m.deferredWG.Add(1)
		m.terminateDeferredMerge(ctx, rec.ID, rec.ControllerOwner())
	}
}

func (m *Manager) terminateCompletedSession(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) error {
	if m.sessionMutationInProgress(id) {
		return nil
	}
	m.mu.Lock()
	terminator := m.completionTerminator
	m.mu.Unlock()
	if terminator == nil {
		return errors.Errorf("terminate completed session %s: session terminator is not configured", id)
	}
	before, live := m.liveBeforeEnd(ctx, id)
	var (
		terminated bool
		err        error
	)
	if guarded, ok := terminator.(mergedKillGuard); ok {
		terminated, err = guarded.KillMergedIf(ctx, id, owner, m.mergeArchiveAllowed)
	} else {
		terminated, err = terminator.KillMerged(ctx, id, owner)
	}
	// Cleanup can fail after the terminal write; the row decides whether the
	// session ended (the report is claimed once per termination).
	if terminated {
		m.reportEndIfTerminated(ctx, before, live, err, deliverytelemetry.EndPRMerged)
	}
	if err != nil {
		return errors.Errorf("terminate completed session %s: %w", id, err)
	}
	return nil
}

// sessionComplete reports whether the session has reached the multi-PR
// completion bar: at least one PR merged and no PR still open. A session with no
// PRs, or with any open PR, is not complete.
func (m *Manager) sessionComplete(ctx context.Context, id domain.SessionID) (bool, error) {
	prs, err := m.store.ListPRsBySession(ctx, id)
	if err != nil {
		return false, err
	}
	merged := false
	for _, pr := range prs {
		if !pr.Merged && !pr.Closed {
			return false, nil
		}
		if pr.Merged {
			merged = true
		}
	}
	return merged, nil
}

// commentNudgeKey identifies one review comment's nudge. It must be unique per
// comment, not per thread: the observer expands a thread into one comment row
// each (observer.go), all sharing the thread id, so keying on the thread would
// put several comments with several signatures back in one dedup slot -- the
// rotation this key exists to prevent. A comment with no id falls back to its
// thread, which is still better than colliding with every other comment.
func commentNudgeKey(prURL string, comment ports.PRCommentObservation) string {
	id := strings.TrimSpace(comment.ID)
	if id == "" {
		id = strings.TrimSpace(comment.ThreadID)
	}
	return "comment:" + prURL + ":" + id
}

// mergeConflictKey is the reaction-dedup key for a PR's merge-conflict nudge.
// The send path, the re-arm path and the board's reading of the record share
// it (domain.MergeConflictNudgeKey) so they cannot drift.
func mergeConflictKey(prURL string) string { return domain.MergeConflictNudgeKey(prURL) }

// mergeConflictMessage asks the agent to rebase the PR named ident onto its
// base branch, named when known: for a PR stacked on another, that is the
// parent's branch.
func mergeConflictMessage(ident, base, prURL string) string {
	onto := "the base branch"
	if base != "" {
		onto = "its base branch, " + domain.SanitizeControlChars(base) + ","
	}
	msg := "There are merge conflicts on " + ident + ". Rebase onto " + onto + " and resolve them."
	if prURL != "" {
		msg += "\nPR: " + domain.SanitizeControlChars(prURL)
	}
	return msg
}

// mergeConflictSignature is the conflict on the PR's current head: a conflict
// on a head the agent was never told about is nudged even if the PR was never
// seen mergeable in between, which re-arming alone needs. In a repository that
// requires a review, a clean PR waiting on approval reads blocked, so a rebased
// PR the base then moved under again stayed conflicting with its agent idle.
func mergeConflictSignature(state domain.Mergeability, headSHA string) string {
	return domain.MergeConflictNudgeSignature(state, headSHA)
}

// mergeabilityClearsConflict reports whether an observation positively
// establishes that a PR is no longer conflicting, which is what re-arms its
// merge-conflict nudge (#4528).
//
// `mergeable` and `unstable` both require a computed provider rollup that ruled
// conflicts out. `blocked` (draft, failing CI, review_required, changes_requested,
// branch protection) and `unknown` do not prove a conflict is gone on their own
// because the observer synthesizes `blocked` even while the provider is still
// recomputing mergeability (`UNKNOWN` / `checking`); they clear a conflict only
// when the provider's raw mergeability explicitly confirms a clean merge
// (GitHub `MERGEABLE`, GitLab `can_be_merged` / `mergeable`).
func mergeabilityClearsConflict(state domain.Mergeability, providerMergeable, providerMergeState string) bool {
	if state == domain.MergeConflicting {
		return false
	}
	if state == domain.MergeMergeable || state == domain.MergeUnstable {
		return true
	}
	return providerClearsConflict(providerMergeable) || providerClearsConflict(providerMergeState)
}

func providerClearsConflict(raw string) bool {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "MERGEABLE", "CAN_BE_MERGED":
		return true
	default:
		return false
	}
}

// rearmMergeConflict clears the merge-conflict dedup entry for prURL so a later
// conflicting observation notifies again. sendOnce otherwise keeps the
// "merge-conflict:<url>" = "conflicting" signature forever: a PR rebased clean
// and then made conflicting again by a base-branch advance stayed silent, and
// because the signature is persisted in pr.last_nudge_signature the suppression
// survived daemon restarts (#4528).
//
// Only this PR's merge-conflict key is touched, so the CI and review-feedback
// entries for the same PR keep their signatures and resolving a conflict cannot
// replay unrelated nudges. The persisted payload is loaded first: after a
// restart the in-memory maps are empty, and persisting from them alone would
// erase every other key the PR row still holds.
func (m *Manager) rearmMergeConflict(ctx context.Context, prURL string) error {
	if m.guard == nil || prURL == "" {
		return nil
	}
	key := mergeConflictKey(prURL)
	defer m.react.lockKey(key)()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()

	if !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return err
		}
		m.react.loaded[prURL] = true
	}
	_, seen := m.react.seen[key]
	_, attempted := m.react.attempts[key]
	// The follow-up sweep may have given up on a conflict it never got to
	// raise (the agent would not stay up); that record goes with it too, and
	// so does its resume budget: a conflict that comes back gets a fresh one.
	// Other work on the PR, failing CI included, keeps its budget.
	_, followedUp := m.react.followUps[key]
	_, resumed := m.react.resumes[key]
	if !seen && !attempted && !followedUp && !resumed && !m.react.pendingRearm[prURL] {
		// Nothing is armed and no earlier re-arm is still owed a durable write,
		// so skip the store write: a steadily mergeable PR must not re-persist
		// an unchanged payload on every poll.
		return nil
	}
	delete(m.react.seen, key)
	delete(m.react.attempts, key)
	delete(m.react.sentAt, key)
	delete(m.react.sentHead, key)
	delete(m.react.followUps, key)
	delete(m.react.resumes, key)
	if err := m.persistPRSignaturesLocked(ctx, prURL); err != nil {
		// The in-memory delete deliberately stands: a conflict returning later
		// in this process must still nudge. But disk still holds the stale
		// "conflicting" signature, which a restart would reload and use to
		// suppress that nudge — the exact bug this re-arm exists to fix. Mark
		// the PR so every later non-conflicting observation retries the write
		// until it lands, instead of taking the early return above.
		m.react.pendingRearm[prURL] = true
		return err
	}
	delete(m.react.pendingRearm, prURL)
	return nil
}

// ApplySCMObservation is the provider-neutral lifecycle entrypoint used by the
// SCM observer. The existing reaction logic still operates on PRObservation, so
// lifecycle performs the compatibility projection internally instead of leaking
// the old PR DTO back into the observer/provider boundary.
func (m *Manager) ApplySCMObservation(ctx context.Context, id domain.SessionID, o ports.SCMObservation) error {
	if !o.Fetched {
		return nil
	}
	if err := m.applyPRObservation(ctx, id, scmToPRObservation(o), &o); err != nil {
		return err
	}
	ready, err := m.scmObservationReadyToMerge(ctx, o)
	if err != nil {
		return err
	}
	intent, err := m.notificationIntentForCurrentSCM(ctx, id, o, ready)
	if err != nil {
		return err
	}
	m.emitNotification(ctx, intent)
	m.resolveNotifications(ctx, readyToMergeResolutions(id, o, ready, m.clock())...)
	return nil
}

// readyToMergeResolutions reports the ready-to-merge notification this
// observation made stale. The PR either got merged/closed, or stopped being
// mergeable — either way the "this is ready for you to merge" ping no longer
// describes anything the user can act on.
func readyToMergeResolutions(id domain.SessionID, o ports.SCMObservation, ready bool, now time.Time) []ports.NotificationResolution {
	if ready {
		return nil
	}
	return []ports.NotificationResolution{{
		Type:       domain.NotificationReadyToMerge,
		SessionID:  id,
		PRURL:      firstSCMNonEmpty(o.PR.URL, o.PR.HTMLURL),
		ResolvedAt: timeOr(o.ObservedAt, now),
	}}
}

func (m *Manager) notificationIntentForCurrentSCM(ctx context.Context, id domain.SessionID, o ports.SCMObservation, ready bool) (*ports.NotificationIntent, error) {
	// Serialize the session snapshot with activity transitions so ready-to-merge
	// notifications do not race against a simultaneous waiting_input update.
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, nil
	}
	return m.notificationIntentForSCM(rec, o, ready), nil
}

func (m *Manager) notificationIntentForSCM(rec domain.SessionRecord, o ports.SCMObservation, ready bool) *ports.NotificationIntent {
	prURL := firstSCMNonEmpty(o.PR.URL, o.PR.HTMLURL)
	base := ports.NotificationIntent{
		SessionID:          rec.ID,
		ProjectID:          rec.ProjectID,
		PRURL:              prURL,
		CreatedAt:          timeOr(o.ObservedAt, m.clock()),
		SessionDisplayName: rec.DisplayName,
		PRNumber:           o.PR.Number,
		PRTitle:            o.PR.Title,
		PRSourceBranch:     o.PR.SourceBranch,
		PRTargetBranch:     o.PR.TargetBranch,
		Provider:           o.Provider,
		Repo:               o.Repo,
	}
	// A merge or close happened at a known provider time, which can be well
	// before AO polled it (slow cadence, daemon down). Show that time, not the
	// poll's. Ready-to-merge stays on the observation time: it is a state AO
	// derived from several facts, with no single provider event behind it.
	if o.PR.Merged {
		base.Type = domain.NotificationPRMerged
		base.CreatedAt = timeOr(o.PR.MergedAtProvider, base.CreatedAt)
		return &base
	}
	if o.PR.Closed {
		base.Type = domain.NotificationPRClosedUnmerged
		base.CreatedAt = timeOr(o.PR.ClosedAtProvider, base.CreatedAt)
		return &base
	}
	if rec.IsTerminated || rec.Activity.State.NeedsInput() || !ready {
		return nil
	}
	base.Type = domain.NotificationReadyToMerge
	return &base
}

// scmObservationIsReadyToMerge projects a live observation into the shared
// readiness rule (domain.MergeReadiness). Startup reconciliation applies the
// same rule to the stored facts, so the two paths cannot disagree about what
// "ready to merge" means.
func (m *Manager) scmObservationReadyToMerge(ctx context.Context, o ports.SCMObservation) (bool, error) {
	ready := domain.MergeReadiness{
		Draft:              o.PR.Draft,
		Merged:             o.PR.Merged,
		Closed:             o.PR.Closed,
		CI:                 domain.CIState(o.CI.Summary),
		Review:             domain.ReviewDecision(o.Review.Decision),
		Mergeability:       domain.Mergeability(o.Mergeability.State),
		UnresolvedComments: hasUnresolvedSCMComments(o.Review.Threads),
	}.ReadyToMerge()
	if !ready {
		return false, nil
	}
	prURL := firstSCMNonEmpty(o.PR.URL, o.PR.HTMLURL)
	comments, err := m.store.ListPRComments(ctx, prURL)
	if err != nil {
		return false, errors.Errorf("list persisted comments for %s: %w", prURL, err)
	}
	for _, comment := range comments {
		if contract.IsActionableReviewComment(comment.Resolved, comment.IsBot, comment.File) {
			return false, nil
		}
	}
	return true, nil
}

func hasUnresolvedSCMComments(threads []ports.SCMReviewThreadObservation) bool {
	for _, th := range threads {
		for _, c := range th.Comments {
			if contract.IsActionableReviewComment(th.Resolved, c.IsBot, th.Path) {
				return true
			}
		}
	}
	return false
}

func scmToPRObservation(o ports.SCMObservation) ports.PRObservation {
	pr := ports.PRObservation{
		Fetched:                  o.Fetched,
		URL:                      firstSCMNonEmpty(o.PR.URL, o.PR.HTMLURL),
		Number:                   o.PR.Number,
		Title:                    o.PR.Title,
		SourceBranch:             o.PR.SourceBranch,
		TargetBranch:             o.PR.TargetBranch,
		Draft:                    o.PR.Draft,
		Merged:                   o.PR.Merged,
		Closed:                   o.PR.Closed,
		CI:                       domain.CIState(o.CI.Summary),
		Review:                   domain.ReviewDecision(o.Review.Decision),
		Mergeability:             domain.Mergeability(o.Mergeability.State),
		ProviderMergeable:        o.PR.ProviderMergeable,
		ProviderMergeStateStatus: o.PR.ProviderMergeStateStatus,
	}
	if pr.CI == "" {
		pr.CI = domain.CIUnknown
	}
	if pr.Review == "" {
		pr.Review = domain.ReviewNone
	}
	if pr.Mergeability == "" {
		pr.Mergeability = domain.MergeUnknown
	}
	checkCommit := firstSCMNonEmpty(o.CI.HeadSHA, o.PR.HeadSHA)
	for _, ch := range o.CI.FailedChecks {
		status := domain.PRCheckStatus(ch.Status)
		if status == "" {
			status = domain.PRCheckFailed
		}
		logTail := ch.LogTail
		if logTail == "" {
			logTail = o.CI.FailureLogTail
		}
		pr.Checks = append(pr.Checks, ports.PRCheckObservation{
			Name:        ch.Name,
			CommitHash:  checkCommit,
			Status:      status,
			URL:         ch.URL,
			LogTail:     logTail,
			CompletedAt: ch.CompletedAt,
		})
	}
	return pr
}

// withoutPRAuthorReplies drops the PR author's replies in review threads.
// The worker uses the author's account, so a reply by the author is the
// worker answering feedback (or the author answering it), not feedback for
// the worker. A thread the author starts is kept: that is the author
// reviewing their own PR, which the worker should act on. Comments arrive
// oldest first, so a thread's first comment is its root.
func withoutPRAuthorReplies(comments []domain.PullRequestComment, prAuthor string) []domain.PullRequestComment {
	author := normalizeCommentAuthor(prAuthor)
	if author == "" {
		return comments
	}
	seenThread := make(map[string]bool, len(comments))
	out := make([]domain.PullRequestComment, 0, len(comments))
	for _, comment := range comments {
		thread := strings.TrimSpace(comment.ThreadID)
		reply := thread != "" && seenThread[thread]
		if thread != "" {
			seenThread[thread] = true
		}
		if reply && normalizeCommentAuthor(comment.Author) == author {
			continue
		}
		out = append(out, comment)
	}
	return out
}

// normalizeCommentAuthor compares logins as GitHub does: case-insensitive,
// with a leading "@" ignored. "[bot]" stays, so an app named after the
// author is still a different author.
func normalizeCommentAuthor(login string) string {
	return strings.ToLower(strings.TrimPrefix(strings.TrimSpace(login), "@"))
}

func prCommentObservations(comments []domain.PullRequestComment) []ports.PRCommentObservation {
	out := make([]ports.PRCommentObservation, 0, len(comments))
	for _, comment := range comments {
		if !contract.IsActionableReviewComment(comment.Resolved, comment.IsBot, comment.File) {
			continue
		}
		out = append(out, ports.PRCommentObservation{
			ID:               comment.ID,
			ThreadID:         comment.ThreadID,
			ReviewID:         comment.ReviewID,
			Author:           comment.Author,
			File:             comment.File,
			Line:             comment.Line,
			Body:             comment.Body,
			URL:              comment.URL,
			Resolved:         comment.Resolved,
			AutoInjectReview: comment.AutoInjectReview,
			CreatedAt:        comment.CreatedAt,
		})
	}
	return out
}

// ApplyTrackerFacts reacts to a fetched Tracker issue observation. It owns the
// issue-driven side of session lifecycle and the initial bot-mention nudge;
// it does NOT persist tracker rows (the future Tracker observer in #35 owns
// the read-side persistence path).
//
// Reactions today:
//   - Issue terminal (state == done or cancelled) → MarkTerminated. The
//     reducer is idempotent — repeat observations on an already-terminated
//     session are no-ops because MarkTerminated skips when IsTerminated.
//   - Assignee changed → log only. No session-state reaction yet; the policy
//     for "assignee changed away from AO" is reserved for the write-side work
//     tracked by #40.
//   - New bot comment → one-time nudge using the same sendOnce + dedup
//     signature pattern as the SCM lane. Dedup is in-memory only for now;
//     cross-restart persistence lands with the Tracker observer (issue #35)
//     when issue-row signature storage is on the table.
func (m *Manager) ApplyTrackerFacts(ctx context.Context, id domain.SessionID, o ports.TrackerObservation) error {
	if !o.Fetched {
		return nil
	}
	if isTerminalTrackerState(o.Issue.State) {
		if m.sessionMutationInProgress(id) {
			return nil
		}
		before, live := m.liveBeforeEnd(ctx, id)
		err := m.MarkTerminated(ctx, id)
		m.reportEndIfTerminated(ctx, before, live, err, deliverytelemetry.EndIssueClosed)
		return err
	}
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok {
		return err
	}
	if cannotNudge(rec) {
		return nil
	}
	if o.Changed.Assignee {
		slog.Default().Info("lifecycle: tracker issue assignee changed",
			"session", id, "issue", o.Issue.URL, "assignee", o.Issue.Assignee)
	}
	if o.Changed.Comments {
		bodies, ids := newBotCommentContent(o.Comments)
		if len(ids) > 0 {
			msg := "A bot left a new comment on your tracker issue. Address it and update the session."
			if joined := strings.Join(bodies, "\n\n"); strings.TrimSpace(joined) != "" {
				msg += "\n\n" + joined
			}
			// Empty prURL routes sendOnce through its in-memory-only branch:
			// the PR-row signature load/persist is skipped, so the dedup
			// survives only for the lifetime of this Manager. Cross-restart
			// persistence ships with #35.
			_, err := m.sendOnce(ctx, id, "", "tracker-bot:"+o.Issue.URL, strings.Join(ids, ","), msg, 0, false, feedbackFacts{})
			return err
		}
	}
	return nil
}

// cannotNudge is the lifecycle entry guard for automated pane delivery. The
// just-in-time sessionguard remains authoritative, but refusing exited agents
// here avoids repeated dedup/store work for a pane that now contains a shell.
//
// ApplyPRObservation does NOT call this helper directly: it needs a narrower
// carve-out so the merge-conflict nudge alone can bypass the needs-input
// condition below (see its needsInput comment), so it inlines the
// terminated/exited half of this check and evaluates needs-input separately.
// Every other nudge path in this package (ApplyTrackerFacts)
// still gates on the full condition here, unchanged.
func cannotNudge(rec domain.SessionRecord) bool {
	return rec.IsTerminated || rec.Activity.State.NeedsInput() || rec.Activity.State == domain.ActivityExited
}

func isTerminalTrackerState(state domain.NormalizedIssueState) bool {
	return state == domain.IssueDone || state == domain.IssueCancelled
}

func newBotCommentContent(comments []ports.TrackerCommentObservation) ([]string, []string) {
	bodies := make([]string, 0, len(comments))
	ids := make([]string, 0, len(comments))
	for _, c := range comments {
		if !c.IsBot {
			continue
		}
		// Both an ID and a body are required: ID anchors the dedup
		// signature (an empty ID collapses to "" which collides with
		// the zero value of m.react.seen[key] and silently suppresses
		// the nudge), and a body is what we actually need to surface
		// to the agent.
		if c.ID == "" || strings.TrimSpace(c.Body) == "" {
			continue
		}
		bodies = append(bodies, c.Body)
		ids = append(ids, c.ID)
	}
	return bodies, ids
}

func firstSCMNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

// prIdentity renders a short, sanitized PR identity ("PR #123 \"Title\"
// (feat/x → main)") for nudge messages so an agent in a multi-PR session can
// tell which PR — and where in a stack — a nudge refers to. Title and branch
// names are provider-controlled and reach the agent's live pane, so both are
// control-char sanitized. Falls back to "your PR" when the number is unknown.
func prIdentity(o ports.PRObservation) string {
	if o.Number <= 0 {
		return "your PR"
	}
	id := fmt.Sprintf("PR #%d", o.Number)
	if o.Title != "" {
		id += fmt.Sprintf(" %q", domain.SanitizeControlChars(o.Title))
	}
	if o.SourceBranch != "" && o.TargetBranch != "" {
		id += fmt.Sprintf(" (%s → %s)", domain.SanitizeControlChars(o.SourceBranch), domain.SanitizeControlChars(o.TargetBranch))
	}
	return id
}

func hasUnresolvedComments(comments []ports.PRCommentObservation) bool {
	for _, c := range comments {
		if !c.Resolved {
			return true
		}
	}
	return false
}

// failedPRChecks selects the checks the CI nudge sends to the agent. Only real
// failures qualify. A current cancelled check still makes CI failing and is
// listed with its link for people (UI-actionable), but it is deliberately not
// agent-actionable: a cancellation, whether by hand or by the system, is not a
// code failure, so the agent has nothing to fix. A cancelled-only failure
// therefore queues no nudge.
func failedPRChecks(checks []ports.PRCheckObservation) []ports.PRCheckObservation {
	failed := make([]ports.PRCheckObservation, 0, len(checks))
	for _, ch := range checks {
		if ch.Status == domain.PRCheckFailed {
			failed = append(failed, ch)
		}
	}
	return failed
}

func ciFailureSignature(checks []ports.PRCheckObservation) string {
	parts := make([]string, 0, len(checks))
	for _, ch := range checks {
		parts = append(parts, strings.Join([]string{ch.Name, ch.CommitHash, string(ch.Status), ch.URL, ch.LogTail}, "\x00"))
	}
	return strings.Join(parts, "\x01")
}

func formatCIFailureMessage(checks []ports.PRCheckObservation) string {
	var msg strings.Builder
	msg.WriteString("CI is failing on your PR.\n")
	for _, ch := range checks {
		name := domain.SanitizeControlChars(ch.Name)
		if strings.TrimSpace(name) == "" {
			name = "unnamed check"
		}
		status := domain.SanitizeControlChars(string(ch.Status))
		if strings.TrimSpace(status) == "" {
			status = "failed"
		}
		fmt.Fprintf(&msg, "\nFailed: %s (%s)", name, status)
		if ch.URL != "" {
			fmt.Fprintf(&msg, "\nFailure URL: %s", domain.SanitizeControlChars(ch.URL))
		}
		if ch.LogTail != "" {
			// LogTail is raw CI job output; sanitize before it reaches the
			// agent's live pane so embedded escape sequences can't drive the
			// terminal (the dedup signature stays on the raw bytes). The fence
			// grows to contain embedded backtick fences without mutating logs.
			tail := domain.SanitizeControlChars(ch.LogTail)
			fence := markdownCodeFence(tail)
			lineCount := len(strings.Split(tail, "\n"))
			lineLabel := "lines"
			if lineCount == 1 {
				lineLabel = "line"
			}
			fmt.Fprintf(&msg, "\n\nLog tail (last %d %s):\n%s\n%s\n%s", lineCount, lineLabel, fence, tail, fence)
		}
		msg.WriteString("\n")
	}
	msg.WriteString("\nUse the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.")
	return msg.String()
}

func unresolvedReviewComments(comments []ports.PRCommentObservation) []ports.PRCommentObservation {
	unresolved := make([]ports.PRCommentObservation, 0, len(comments))
	for _, c := range comments {
		if c.Resolved {
			continue
		}
		unresolved = append(unresolved, c)
	}
	return unresolved
}

func reviewCommentsSignature(comments []ports.PRCommentObservation) string {
	parts := make([]string, 0, len(comments))
	for _, c := range comments {
		id := strings.TrimSpace(c.ID)
		threadID := strings.TrimSpace(c.ThreadID)
		if id == "" && threadID == "" {
			continue
		}
		parts = append(parts, threadID+"\x00"+id)
	}
	sort.Strings(parts)
	return strings.Join(parts, "\x01")
}

func formatReviewChangesRequestedMessage(review domain.PullRequestReview) string {
	var msg strings.Builder
	author := domain.SanitizeControlChars(review.Author)
	if strings.TrimSpace(author) == "" {
		author = "unknown reviewer"
	}
	fmt.Fprintf(&msg, "A changes-requested review from @%s is on your PR.", author)
	// When the reviewer submitted it, not when AO delivered it: a nudge held
	// while the session waited on the user can arrive long after. The chat
	// shows this time on the event row. It ends the first line, which older
	// chat clients read only for the PR identity, so they still parse the rest.
	if !review.SubmittedAt.IsZero() {
		fmt.Fprintf(&msg, " Submitted at %s.", providerEventTime(review.SubmittedAt))
	}
	if body := domain.SanitizeControlChars(review.Body); strings.TrimSpace(body) != "" {
		fmt.Fprintf(&msg, "\n\nReview body:\n%s", body)
	}
	if review.URL != "" {
		fmt.Fprintf(&msg, "\n\nReview URL: %s", domain.SanitizeControlChars(review.URL))
	}
	if review.ID != "" {
		fmt.Fprintf(&msg, "\nReview ID: %s", domain.SanitizeControlChars(review.ID))
	}
	msg.WriteString("\n\nAddress the requested changes and push. You should not need to re-fetch the review unless you need additional context beyond what Orchestrator has provided here.")
	return msg.String()
}

func formatReviewCommentsMessage(comments []ports.PRCommentObservation) string {
	if len(comments) == 0 {
		return "A reviewer left feedback on your PR. Address it and push. Fetch the review details only if you need additional context beyond what Orchestrator has provided here."
	}
	var msg strings.Builder
	fmt.Fprintf(&msg, "The following %d unresolved review comment(s) are on your PR as of just now. You should not need to re-fetch this data unless you need additional context.", len(comments))
	// When the newest comment was written, not when AO delivered it; the chat
	// shows this time on the event row. Like the changes-requested nudge, it
	// ends the first line so older chat clients still parse the message.
	if newest := newestCommentTime(comments); !newest.IsZero() {
		fmt.Fprintf(&msg, " Newest comment posted at %s.", providerEventTime(newest))
	}
	msg.WriteString("\n")
	for i, c := range comments {
		location := "(general)"
		if c.File != "" {
			location = domain.SanitizeControlChars(c.File)
			if c.Line > 0 {
				location = fmt.Sprintf("%s:%d", location, c.Line)
			}
		}
		author := domain.SanitizeControlChars(c.Author)
		if strings.TrimSpace(author) == "" {
			author = "unknown reviewer"
		}
		// Comment bodies are attacker-influenced (anyone who can comment on the
		// PR) and get pasted into the agent's live pane; strip control/escape
		// chars before formatting them.
		body := domain.SanitizeControlChars(c.Body)
		fmt.Fprintf(&msg, "\n%d. %s (@%s):\n%s", i+1, location, author, body)
		if c.URL != "" {
			fmt.Fprintf(&msg, "\n   %s", domain.SanitizeControlChars(c.URL))
		}
		if c.ThreadID != "" {
			fmt.Fprintf(&msg, "\n   Thread ID: %s", domain.SanitizeControlChars(c.ThreadID))
		}
		msg.WriteString("\n")
	}
	msg.WriteString("\nAddress each comment and push fixes. Use the thread ID to resolve each thread directly after pushing when available. You should not need to re-fetch review data unless you need additional context beyond what is provided here.")
	return msg.String()
}

func newestCommentTime(comments []ports.PRCommentObservation) time.Time {
	var newest time.Time
	for _, c := range comments {
		if c.CreatedAt.After(newest) {
			newest = c.CreatedAt
		}
	}
	return newest
}

// providerEventTime renders a provider timestamp for nudge text: UTC RFC 3339
// to the second, which both agents and the chat's parser read unambiguously.
func providerEventTime(t time.Time) string {
	return t.UTC().Format(time.RFC3339)
}

func markdownCodeFence(s string) string {
	maxRun := 0
	run := 0
	for _, r := range s {
		if r == '`' {
			run++
			if run > maxRun {
				maxRun = run
			}
			continue
		}
		run = 0
	}
	if maxRun < 3 {
		return "```"
	}
	return strings.Repeat("`", maxRun+1)
}

// sendOnceOutcome tells a caller whether a nudge is accounted for (actually
// sent, or already covered by dedup state) versus suppressed by the just-in-time
// session guard. It matters for review delivery: a suppressed nudge must NOT be
// stamped delivered, or the feedback is lost when the session later unblocks.
type sendOnceOutcome int

const (
	// sendOnceAccounted: the message was sent, or a prior identical send is
	// already recorded (dedup hit) or the attempt budget is spent. In every
	// case the caller may treat the nudge as delivered — nothing more to do.
	sendOnceAccounted sendOnceOutcome = iota
	// sendOnceSuppressed: the just-in-time guard skipped the paste because the
	// session is terminated or awaiting the user (blocked/waiting_input). The
	// message did NOT reach the worker; the caller must not mark it delivered so
	// it re-fires on the next observation once the session is workable again.
	sendOnceSuppressed
)

func (m *Manager) sendOnce(ctx context.Context, id domain.SessionID, prURL, key, sig, msg string, maxAttempts int, urgent bool, fb feedbackFacts) (sendOnceOutcome, error) {
	if m.guard == nil {
		return sendOnceAccounted, nil
	}
	defer m.react.lockKey(key)()
	// The head the nudge is checked against is the one recorded with it: a
	// push during the send must not be credited with an earlier nudge.
	head := m.prHead(ctx, prURL)
	// A conflict nudge built from an older read of the PR (the sweep's) must
	// not replace the record of the head the PR is on now.
	if key == mergeConflictKey(prURL) && head != "" && sig != mergeConflictSignature(domain.MergeConflicting, head) {
		return sendOnceAccounted, nil
	}
	due, attempts, err := m.nudgeDue(ctx, prURL, key, sig, maxAttempts)
	if err != nil {
		return sendOnceAccounted, err
	}
	if strings.HasPrefix(key, "comment:") || strings.HasPrefix(key, "review:") {
		rec, found, err := m.store.GetSession(ctx, id)
		if err != nil {
			return sendOnceSuppressed, err
		}
		if !found {
			return sendOnceSuppressed, nil
		}
		if !rec.AutoInjectReview {
			// Settle the key as seen so re-enabling AutoInjectReview later does
			// not retro-inject suppressed comments or reviews in bulk.
			m.react.mu.Lock()
			defer m.react.mu.Unlock()
			m.react.seen[key] = sig
			if prURL != "" {
				if err := m.persistPRSignaturesLocked(ctx, prURL); err != nil {
					return sendOnceAccounted, err
				}
			}
			return sendOnceAccounted, nil
		}
		if chat, ok := m.store.(reviewNoticeChatStore); ok && strings.HasPrefix(key, "comment:") && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
			// A Chat relay queues a turn rather than pasting into a pane, and
			// it settles a queued attempt before deciding to send. The key
			// lock held above serializes that span; mu guards only the maps.
			return m.sendChatReviewFeedback(ctx, chat, rec, prURL, key, sig, msg, maxAttempts, fb)
		}
	}
	if !due {
		return sendOnceAccounted, nil
	}
	// A PR reaction nudge names its reaction key on the message, so a Chat
	// session that queues it behind a running turn can ask QueuedNudgeStale
	// before delivering it. Other SCM feedback carries its own id. Either id
	// also lets a Chat session report when its agent picked the message up;
	// a terminal session delivers at once and ignores it.
	clientID := ports.ClientMessageIDFromContext(ctx)
	if clientID == "" {
		if _, ok := parseNudgeKey(key); ok {
			clientID = sendOnceNudgeClientID(key, sig)
		} else if fb.kind != "" {
			clientID = scmFeedbackClientID()
		}
		if clientID != "" {
			ctx = ports.WithClientMessageID(ctx, clientID)
		}
	}
	feedbackRec, reportFeedback := m.feedbackSession(ctx, id, clientID, fb)
	// The guard re-reads the session immediately before pasting: the caller's
	// NeedsInput() entry check ran before this function's dedup/persist I/O, so
	// a permission hook could have stored blocked (or the session could have
	// exited/terminated) in the meantime. A suppressed write returns SUPPRESSED (not
	// accounted), so a review caller won't stamp it delivered and it re-fires
	// once the session is workable again. A store failure inside the guard also
	// suppresses (fail closed, nothing was written); a messenger failure means
	// the write was attempted and stays accounted, matching the pre-guard
	// behavior.
	nudge := m.guard.Nudge
	if urgent {
		// Merge-conflict nudges (the only urgent nudge today) must still reach
		// a session idle at a needs-input prompt; NudgeUrgent keeps refusing
		// while a live permission dialog is on screen — including the
		// waiting_input prompts that harnesses without a blocked signal use to
		// represent a masked permission decision (see the urgentNudgeGate
		// predicate). See ApplyPRObservation's needsInput carve-out.
		nudge = func(ctx context.Context, id domain.SessionID, msg string) (sessionguard.Outcome, error) {
			return m.guard.NudgeUrgent(ctx, id, msg, m.urgentNudgeWaitingInputSafe)
		}
	}
	outcome, err := nudge(ctx, id, msg)
	if outcome != sessionguard.Sent {
		m.feedbackNotSent(key, sig, clientID, outcome, fb)
	}
	if outcome == sessionguard.Sent && errors.Is(err, ports.ErrDeliveryUnconfirmed) && m.usesBackgroundCI(ctx, clientID) {
		slog.Default().WarnContext(ctx, "lifecycle: PR feedback delivery unconfirmed", "session", id, "err", err)
		err = nil
	}
	if err != nil {
		if outcome != sessionguard.Sent {
			return sendOnceSuppressed, err
		}
		return sendOnceAccounted, err
	}
	if outcome != sessionguard.Sent {
		return sendOnceSuppressed, nil
	}
	if reportFeedback {
		m.feedbackDelivered(ctx, feedbackRec, key, sig, fb)
	}
	// Order: Send → in-memory mutation → durable persist. Sending first means a
	// transient persist failure does NOT swallow a real send (the agent saw the
	// message; subsequent polls in this process suppress re-sends via the
	// in-memory dedup). A persist failure that survives until a daemon restart
	// degrades to one extra nudge — preferred over the inverse (persist before
	// send, then crash mid-call) which would silently lose a real nudge.
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	m.react.seen[key] = sig
	m.react.attempts[key] = attempts + 1
	m.recordSentLocked(key, head)
	m.react.recordToldLocked(key, id)
	if strings.HasPrefix(key, "ci:") {
		delete(m.react.ciResend, prURL)
	}
	if prURL != "" {
		if err := m.persistPRSignaturesLocked(ctx, prURL); err != nil {
			return sendOnceAccounted, err
		}
	}
	return sendOnceAccounted, nil
}

// nudgeDue reports whether key still owes a send of sig, and the attempts
// already spent on it, after loading prURL's persisted dedup state.
func (m *Manager) nudgeDue(ctx context.Context, prURL, key, sig string, maxAttempts int) (bool, int, error) {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if prURL != "" && !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return false, 0, err
		}
		m.react.loaded[prURL] = true
	}
	attempts := m.react.attempts[key]
	due := m.react.seen[key] != sig && (maxAttempts <= 0 || attempts < maxAttempts)
	return due, attempts, nil
}

// loadPRSignaturesLocked merges any previously persisted reaction-dedup state
// for prURL into the in-memory maps. Caller must hold m.react.mu.
func (m *Manager) loadPRSignaturesLocked(ctx context.Context, prURL string) error {
	raw, err := m.store.GetPRLastNudgeSignature(ctx, prURL)
	if err != nil {
		return err
	}
	if raw == "" {
		return nil
	}
	// A corrupt persisted payload must not crash the lifecycle write path;
	// the worst case from a swallow is re-firing a nudge once.
	var p reactionPayload
	_ = json.Unmarshal([]byte(raw), &p)
	resend := p.CIResend
	for k, sig := range p.Unverified {
		if p.Seen[k] == sig {
			delete(p.Seen, k)
			delete(p.Attempts, k)
			resend = true
		}
	}
	if resend {
		m.react.ciResend[prURL] = true
	}
	for k, v := range p.Seen {
		if _, ok := m.react.seen[k]; !ok {
			m.react.seen[k] = v
		}
	}
	for k, v := range p.Attempts {
		if cur, ok := m.react.attempts[k]; !ok || v > cur {
			m.react.attempts[k] = v
		}
	}
	for k, v := range p.SentAt {
		if cur, ok := m.react.sentAt[k]; !ok || v.After(cur) {
			m.react.sentAt[k] = v
		}
	}
	for k, v := range p.SentHead {
		if _, ok := m.react.sentHead[k]; !ok {
			m.react.sentHead[k] = v
		}
	}
	for k, v := range p.FollowUps {
		if cur, ok := m.react.followUps[k]; !ok || v.At.After(cur.At) {
			m.react.followUps[k] = v
		}
	}
	for k, v := range p.Resumes {
		if _, ok := m.react.resumes[k]; !ok {
			m.react.resumes[k] = v
		}
	}
	for k, v := range p.Inherited {
		if _, ok := m.react.inherited[k]; !ok {
			m.react.inherited[k] = v
		}
	}
	return nil
}

// recordSentLocked notes when key's nudge went out and on which head. Caller
// holds m.react.mu.
func (m *Manager) recordSentLocked(key, head string) {
	m.react.sentAt[key] = m.clock().UTC()
	if head != "" {
		m.react.sentHead[key] = head
	}
}

// prHead is the PR's stored head commit, or "" when it cannot be read.
func (m *Manager) prHead(ctx context.Context, prURL string) string {
	if prURL == "" {
		return ""
	}
	pr, ok, err := m.store.GetPR(ctx, prURL)
	if err != nil || !ok {
		return ""
	}
	return pr.HeadSHA
}

// persistPRSignaturesLocked serialises every reaction-dedup entry whose key
// references prURL and writes the JSON payload back via the store. Caller must
// hold m.react.mu. A failed persist surfaces upward so the in-memory mutation
// (which the messenger already acted on) is not silently divergent from disk.
func (m *Manager) persistPRSignaturesLocked(ctx context.Context, prURL string) error {
	payload := reactionPayload{Seen: map[string]string{}, Attempts: map[string]int{}, SentAt: map[string]time.Time{}, SentHead: map[string]string{}, FollowUps: map[string]domain.FollowUp{}, Resumes: map[string]domain.FollowUp{}, Inherited: map[string]string{}, Unverified: map[string]string{}, CIResend: m.react.ciResend[prURL]}
	for k, v := range m.react.seen {
		if reactionKeyTargetsPR(k, prURL) {
			payload.Seen[k] = v
		}
	}
	for k, v := range m.react.attempts {
		if reactionKeyTargetsPR(k, prURL) {
			payload.Attempts[k] = v
		}
	}
	for k, v := range m.react.sentAt {
		if reactionKeyTargetsPR(k, prURL) {
			payload.SentAt[k] = v
		}
	}
	for k, v := range m.react.sentHead {
		if reactionKeyTargetsPR(k, prURL) {
			payload.SentHead[k] = v
		}
	}
	for k, v := range m.react.followUps {
		if reactionKeyTargetsPR(k, prURL) {
			payload.FollowUps[k] = v
		}
	}
	for k, v := range m.react.resumes {
		if reactionKeyTargetsPR(k, prURL) {
			payload.Resumes[k] = v
		}
	}
	for k, v := range m.react.inherited {
		if reactionKeyTargetsPR(k, prURL) {
			payload.Inherited[k] = v
		}
	}
	for k, v := range m.react.unverified {
		if reactionKeyTargetsPR(k, prURL) {
			payload.Unverified[k] = v
		}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if err := m.store.UpdatePRLastNudgeSignature(ctx, prURL, string(raw)); err != nil {
		m.react.unpersisted[prURL] = true
		return err
	}
	delete(m.react.unpersisted, prURL)
	return nil
}

// reactionKeyTargetsPR matches the "<type>:<url>[:<extra>]" reaction keys used
// by ApplyPRObservation (see domain.NudgeKeyTargetsPR).
func reactionKeyTargetsPR(key, prURL string) bool { return domain.NudgeKeyTargetsPR(key, prURL) }
