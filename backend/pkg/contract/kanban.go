package contract

import (
	"strings"
	"time"
)

// KanbanColumn is the derived delivery-lifecycle placement of a session. It
// answers where the session sits between first commit and merge, and which
// loop is turning it. It is independent of the display SessionStatus and is
// never persisted.
type KanbanColumn string

// KanbanColumn values shown as board lanes by AO clients.
const (
	// KanbanBuilding is a session with no PR yet, or one a person prompted
	// again after all of its PRs merged or closed.
	KanbanBuilding KanbanColumn = "building"
	// KanbanValidating is a PR that is not yet ready for a person's approval:
	// a draft, AO's own review of the current head (scheduled, running,
	// cancelled, failed, or asking for changes), auto review holding the PR
	// until its own pass approves, AO addressing feedback or fixing CI, CI
	// that is still running or failing, unresolved review threads, a
	// change a reviewer requested, or merge conflicts, whether or not anyone
	// is working on it yet.
	KanbanValidating KanbanColumn = "validating"
	// KanbanNeedsReview is a PR whose only remaining step is a person
	// approving and merging it: open, not a draft, CI finished and passed (or
	// nothing checks it), no unresolved review threads, no changes requested,
	// no merge conflicts, not approved yet, and no AO loop owns the next step.
	KanbanNeedsReview KanbanColumn = "needs_review"
	// KanbanReady is a PR merged, closed, mergeable, or approved by a person
	// with no merge conflicts or failing CI in the way. A PR stacked on
	// another open PR is never ready: it can only land after its parent.
	KanbanReady KanbanColumn = "ready"
	// KanbanArchive is a terminated session.
	KanbanArchive KanbanColumn = "archive"
)

// KanbanSessionFacts are the session-level durable facts the Kanban reducers
// read: the worker facts DeriveStatus already reads, plus which follow-up loops
// AO drives on the session's behalf. The inject flags decide whether the
// review-feedback loop is turned by AO or by a person; the embedded worker
// facts are what a session with no PR yet, or a worker that stopped mid-loop,
// has to report.
type KanbanSessionFacts struct {
	SessionFacts
	// Interrupted reports that the worker's latest Chat turn settled as
	// interrupted, the same state the timeline shows. That is usually the
	// person pressing Stop, but an account switch can settle a turn the same
	// way. It only speaks while the worker is idle: a new turn supersedes it.
	Interrupted       bool
	HasArtifactOutput bool
	AutoReview        bool
	AutoInjectReview  bool
	AutoInjectCI      bool
	// HumanPromptAt is when a person last prompted the worker. Messages from
	// other sessions (an orchestrator's wrap-up note, a report) and passive
	// changes such as PR polls, CI results, previews and artifact writes never
	// move it. Zero when unknown.
	HumanPromptAt time.Time
}

// KanbanReviewRunFacts summarize AO's own review passes against one PR's
// current head commit. Passes recorded for an earlier head are excluded before
// this struct is built, so a stale run can never decide the column.
type KanbanReviewRunFacts struct {
	// Present reports that AO recorded at least one pass for the current head.
	Present bool
	// Running reports that a pass for the current head is still in flight.
	Running bool
	// ChangesRequested reports that a pass for the current head asked the
	// worker for changes.
	ChangesRequested bool
	// Outcome reports that a pass for the current head returned a verdict.
	// Present without Outcome is a head AO tried and failed to review, which
	// still owes the PR the pass auto review promised it.
	Outcome bool
	// Failed reports that a pass for the current head ended without producing
	// a verdict.
	Failed bool
	// Cancelled reports that a pass for the current head was cancelled.
	Cancelled bool
	// RetryExhausted reports that auto review will not try a failed pass again
	// on this commit: it reached its retry limit, or an earlier pass on the
	// head was cancelled or returned a verdict.
	RetryExhausted bool
}

// KanbanExternalReviewFacts are the provider review verdicts on one PR that AO
// did not author. AO's own provider reviews are matched by review id and
// excluded, because the aggregate ReviewDecision mixes both sources and cannot
// tell whose turn the review-feedback loop is on.
type KanbanExternalReviewFacts struct {
	Approved         bool
	ChangesRequested bool
	Comments         bool
}

// KanbanPRFacts are the per-PR facts the column reducer reads.
type KanbanPRFacts struct {
	URL string
	// Host and Repo locate the PR. StackParent is a PR number in the same
	// repository, so a session's PRs in different repositories can share a
	// number without being one another's parent.
	Host string
	Repo string
	// Number is the provider's PR number, which StackParent refers to; 0 when
	// unknown.
	Number int
	Draft  bool
	Merged bool
	Closed bool
	CI     CIState
	// CIChangedAt is when the PR's CI observation last changed, which includes
	// a push moving its head. Zero when unknown.
	CIChangedAt  time.Time
	Review       ReviewDecision
	Mergeability Mergeability
	// UnresolvedThreads reports unresolved review threads from people (not
	// bots) on the PR, AO's own included: the THREADS count `ao session ls`
	// shows is above zero.
	UnresolvedThreads bool
	UpdatedAt         time.Time
	// SettledAt is when the PR merged or closed: the time its current
	// lifecycle state began. Zero while it is open, or when that time is
	// unknown.
	SettledAt      time.Time
	ReviewRun      KanbanReviewRunFacts
	ExternalReview KanbanExternalReviewFacts
	// StackParent is the number of the open PR whose branch this PR targets,
	// or 0 when no open PR owns its base branch. The provider judges a
	// stacked PR's mergeability against that parent branch, so a clean
	// stacked PR still cannot reach the default branch until the parent lands.
	StackParent int
}

// derivePRKanbanColumn places one PR. A PR that would be ready on its own but
// is stacked on an open parent waits in review instead: it is mergeable only
// into the parent's branch, which is not where the work has to land.
func derivePRKanbanColumn(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time) KanbanColumn {
	column := prKanbanColumnOnItsOwn(session, pr, now)
	if column == KanbanReady && waitsOnStackParent(pr) {
		return KanbanNeedsReview
	}
	return column
}

// placeSessionPR places one of a session's PRs. A child stacked on a parent
// the session also owns is placed on its own: the parent is in the same pool
// and speaks for the stack, and landing it is the session's next step, so the
// child waiting on it must not pull the session back into review.
func placeSessionPR(session KanbanSessionFacts, pr KanbanPRFacts, owned map[kanbanPRKey]bool, now time.Time) KanbanColumn {
	if pr.StackParent > 0 && owned[kanbanPRKeyOf(pr, pr.StackParent)] {
		return prKanbanColumnOnItsOwn(session, pr, now)
	}
	return derivePRKanbanColumn(session, pr, now)
}

// kanbanPRKey names a PR by repository and number. Repository names compare
// case-insensitively, like the stack-parent lookup.
type kanbanPRKey struct {
	host, repo string
	number     int
}

func kanbanPRKeyOf(pr KanbanPRFacts, number int) kanbanPRKey {
	return kanbanPRKey{host: pr.Host, repo: strings.ToLower(pr.Repo), number: number}
}

// waitsOnStackParent reports a live PR whose base branch belongs to another
// open PR.
func waitsOnStackParent(pr KanbanPRFacts) bool {
	return pr.StackParent > 0 && !pr.Merged && !pr.Closed
}

func prKanbanColumnOnItsOwn(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time) KanbanColumn {
	switch {
	case pr.Merged || pr.Closed:
		return KanbanReady
	case pr.Draft:
		return KanbanValidating
	// A reviewer asked for changes: the worker owes a change before anyone
	// can approve, whether or not something is making it yet.
	case pr.ExternalReview.ChangesRequested:
		return KanbanValidating
	case externallyApproved(pr) && !mergeBlockedByPR(pr):
		return KanbanReady
	case aoOwnsNextStep(session, pr):
		return KanbanValidating
	// Approved, but conflicts or failing CI keep it from merging and no AO
	// loop is fixing that: it has to be fixed before anyone can merge it.
	case externallyApproved(pr):
		return KanbanValidating
	// Validating holds everything about AO's own review: a pass that asked for
	// changes, and, while auto review is on, every head its own pass has not
	// approved yet, whether that pass is scheduled, failed, or was cancelled.
	// A cancelled pass stays here even if another harness approved the head.
	// In review is reserved for a person's review on the provider.
	case pr.ReviewRun.ChangesRequested:
		return KanbanValidating
	case session.AutoReview && (!approvedByAO(pr) || pr.ReviewRun.Cancelled):
		return KanbanValidating
	// Without auto review nothing will run AO's pass again, so a pass that
	// was cancelled or failed without a verdict hands the PR to a person once
	// nothing else stands in the way.
	case pr.ReviewRun.Cancelled || (pr.ReviewRun.Failed && !pr.ReviewRun.Outcome):
		return inReviewOnceClean(pr, now)
	case pr.Mergeability == MergeMergeable:
		return KanbanReady
	// Fallthrough: no AO loop is turning the PR and nobody has approved it.
	default:
		return inReviewOnceClean(pr, now)
	}
}

// inReviewOnceClean places an open, unapproved PR no AO loop owns. It is in
// review only when a person approving and merging it is all that is left;
// running or failing CI, unresolved threads, or merge conflicts hold it in
// validating, so nobody approves a head that is about to change.
func inReviewOnceClean(pr KanbanPRFacts, now time.Time) KanbanColumn {
	if ciFinishedGreen(pr, now) && !pr.UnresolvedThreads && pr.Mergeability != MergeConflicting {
		return KanbanNeedsReview
	}
	return KanbanValidating
}

// noChecksSettle is how long a head's CI may read unknown before that is taken
// to mean nothing checks it. The merge action waits the same two minutes:
// checks register within seconds of a push, but until then a fresh head's
// empty rollup looks exactly like a repository with no checks.
const noChecksSettle = 2 * time.Minute

// ciFinishedGreen reports CI that finished and passed on the PR's head. An
// unknown result counts as passing once it has held for noChecksSettle since
// the head's CI last changed (a push changes it), because that is how a
// repository with no checks configured reads; an unknown change time cannot
// show the head is fresh, so it counts too.
// ponytail: CIUnknown also covers checks the provider reports in a state AO
// cannot read; add a check count to the PR facts if those ever matter here.
func ciFinishedGreen(pr KanbanPRFacts, now time.Time) bool {
	switch pr.CI {
	case CIPassing:
		return true
	case CIUnknown, "":
		return pr.CIChangedAt.IsZero() || !now.Before(pr.CIChangedAt.Add(noChecksSettle))
	default:
		return false
	}
}

// approvedByAO reports whether AO's own review pass approved the PR's current
// head. A pass that requested changes, one that has not run yet, and one that
// failed or was cancelled without a verdict are all "not approved."
func approvedByAO(pr KanbanPRFacts) bool {
	return pr.ReviewRun.Outcome && !pr.ReviewRun.ChangesRequested
}

// externallyApproved requires both the provider's aggregate decision (which
// honors dismissed reviews) and a surviving approval AO did not author.
func externallyApproved(pr KanbanPRFacts) bool {
	return pr.Review == ReviewApproved && pr.ExternalReview.Approved
}

// mergeBlockedByPR reports facts on the PR itself that stop it merging and
// that someone has to fix: merge conflicts or failing CI.
func mergeBlockedByPR(pr KanbanPRFacts) bool {
	return pr.Mergeability == MergeConflicting || pr.CI == CIFailing
}

// aoOwnsNextStep reports whether AO itself is turning the PR's review-feedback
// loop: its review pass on the current head is still running, it is addressing
// review feedback, or it is fixing failing CI. When it is not, the same loop
// continues with a person taking the next turn.
func aoOwnsNextStep(session KanbanSessionFacts, pr KanbanPRFacts) bool {
	if pr.ReviewRun.Running {
		return true
	}
	if session.AutoInjectReview && pr.ReviewRun.ChangesRequested {
		return true
	}
	return session.AutoInjectCI && pr.CI == CIFailing
}

func liveKanbanPRs(prs []KanbanPRFacts) []KanbanPRFacts {
	live := make([]KanbanPRFacts, 0, len(prs))
	for _, pr := range prs {
		if !pr.Merged && !pr.Closed {
			live = append(live, pr)
		}
	}
	return live
}

// outranksKanban picks the least ready of two placements: a session is only as
// far along as its furthest-behind live PR, so one mergeable PR must not make
// a session whose other PRs still need review read as ready to merge, and one
// clean PR must not put a session in review while another is still
// validating. Within a column, a PR something is wrong with (conflicts,
// failing CI, changes requested) speaks before one that is simply waiting,
// and a PR waiting on a stack parent speaks last. Remaining ties break on the most recently updated
// PR and finally on URL so the board never flickers between equal PRs.
func outranksKanban(candidate KanbanColumn, pr KanbanPRFacts, current KanbanColumn, chosen KanbanPRFacts) bool {
	if kanbanPriority(candidate) != kanbanPriority(current) {
		return kanbanPriority(candidate) < kanbanPriority(current)
	}
	if a, b := prNeedsFixing(pr), prNeedsFixing(chosen); a != b {
		return a
	}
	if a, b := waitsOnStackParent(pr), waitsOnStackParent(chosen); a != b {
		return b
	}
	if !pr.UpdatedAt.Equal(chosen.UpdatedAt) {
		return pr.UpdatedAt.After(chosen.UpdatedAt)
	}
	return pr.URL < chosen.URL
}

// kanbanPriority orders columns from least to most ready. In review is the
// last step before ready, so validating comes first.
func kanbanPriority(column KanbanColumn) int {
	switch column {
	case KanbanValidating:
		return 0
	case KanbanNeedsReview:
		return 1
	case KanbanReady:
		return 2
	default:
		return 3
	}
}

// prNeedsFixing reports a live PR that something is wrong with, as opposed to
// one that is only waiting on a review, a check, or a parent.
func prNeedsFixing(pr KanbanPRFacts) bool {
	if pr.Merged || pr.Closed {
		return false
	}
	return mergeBlockedByPR(pr) || changesRequestedOn(pr)
}

// DisplayStatus is the short phrase shown inside a session's Kanban column. It
// answers what is happening right now in the column the session already sits
// in, so it changes with CI, review runs, activity, and approvals while the
// column stays put. Values are already renderable: clients print them as-is.
type DisplayStatus string

// DisplayStatus values shown on AO session cards. The worker phrases (Working,
// Blocked, Needs input, Exited, No signal) can appear in any live column.
const (
	// Worker.
	DisplayWorking     DisplayStatus = "Working"
	DisplayBlocked     DisplayStatus = "Blocked"
	DisplayNeedsInput  DisplayStatus = "Needs input"
	DisplayExited      DisplayStatus = "Exited"
	DisplayNoSignal    DisplayStatus = "No signal"
	DisplayInterrupted DisplayStatus = "Interrupted"
	DisplayIdle        DisplayStatus = "Idle"
	// Validating.
	DisplayFixingCI           DisplayStatus = "Fixing CI failures"
	DisplayAddressingComments DisplayStatus = "Addressing comments"
	DisplayReviewScheduled    DisplayStatus = "Review scheduled"
	DisplayReviewing          DisplayStatus = "Reviewing"
	DisplayRetryingReview     DisplayStatus = "Retrying review"
	DisplayDraft              DisplayStatus = "Draft"
	// DisplayWaitingOnCI is a PR whose checks have not finished on its head.
	DisplayWaitingOnCI DisplayStatus = "Waiting on CI"
	// In review.
	DisplayAwaitingReview   DisplayStatus = "Awaiting review"
	DisplayReviewFailed     DisplayStatus = "Review failed"
	DisplayReviewCancelled  DisplayStatus = "Review cancelled"
	DisplayCIFailing        DisplayStatus = "CI failing"
	DisplayMergeConflicts   DisplayStatus = "Merge conflicts"
	DisplayCommented        DisplayStatus = "Commented"
	DisplayChangesRequested DisplayStatus = "Changes requested"
	// DisplayWaitingOnBasePR is a PR that is clean against its base, but that
	// base is another open PR's branch, so it lands only after that PR.
	DisplayWaitingOnBasePR DisplayStatus = "Waiting on base PR"
	// Ready.
	DisplayMergeable DisplayStatus = "Mergeable"
	DisplayApproved  DisplayStatus = "Approved"
	DisplayMerged    DisplayStatus = "Merged"
	DisplayClosed    DisplayStatus = "Closed without merge"
	// Archive.
	DisplayTerminated DisplayStatus = "Terminated"
)

// KanbanPresentation is a session's derived board presentation: the column it
// belongs to and the display status derived inside that column.
type KanbanPresentation struct {
	Column        KanbanColumn
	DisplayStatus DisplayStatus
}

// DeriveKanbanPresentation derives a session's board placement and the phrase
// shown on its card, in that order. The column is chosen first from lifecycle
// facts; the display status is then derived from the facts that column cares
// about, so a session never shows a phrase belonging to a stage it is not in.
//
// With several PRs the column is picked per PR and the least ready live PR
// wins; its facts are the ones the display status reads. A merged or closed
// PR therefore cannot speak for a session that still has live work, and one
// mergeable PR cannot speak for a session whose other PRs are still in review.
// Within a stack the session owns, the parent speaks: a child waiting only on
// it is ranked on its own and, tied, yields to the parent.
func DeriveKanbanPresentation(
	session KanbanSessionFacts,
	prs []KanbanPRFacts,
	now time.Time,
	noSignalGrace time.Duration,
) KanbanPresentation {
	if session.IsTerminated {
		return KanbanPresentation{Column: KanbanArchive, DisplayStatus: DisplayTerminated}
	}
	if len(prs) == 0 && session.HasArtifactOutput {
		return KanbanPresentation{
			Column:        KanbanValidating,
			DisplayStatus: artifactDisplayStatus(session, now, noSignalGrace),
		}
	}
	if len(prs) == 0 {
		return KanbanPresentation{
			Column:        KanbanBuilding,
			DisplayStatus: buildingDisplayStatus(session, now, noSignalGrace),
		}
	}
	// A terminal PR must not hide a live one still moving through either loop;
	// merged/closed placements count only once nothing is live.
	pool := liveKanbanPRs(prs)
	if len(pool) == 0 {
		// Prompted again after every PR landed: the session is building its
		// next change, so it reads as building rather than done. Its merged
		// and closed PRs stay on the card as history. HasArtifactOutput is
		// deliberately not consulted here: it says the session has ever
		// written an artifact, not that the resumed work did, so honouring it
		// would park every resumed session with older files in Validating.
		if resumedAfterPRsSettled(session, prs) {
			return KanbanPresentation{
				Column:        KanbanBuilding,
				DisplayStatus: buildingDisplayStatus(session, now, noSignalGrace),
			}
		}
		pool = prs
	}
	owned := make(map[kanbanPRKey]bool, len(pool))
	for _, pr := range pool {
		if pr.Number > 0 {
			owned[kanbanPRKeyOf(pr, pr.Number)] = true
		}
	}

	column := KanbanColumn("")
	var chosen KanbanPRFacts
	for _, pr := range pool {
		candidate := placeSessionPR(session, pr, owned, now)
		if column == "" || outranksKanban(candidate, pr, column, chosen) {
			column, chosen = candidate, pr
		}
	}
	return KanbanPresentation{
		Column:        column,
		DisplayStatus: displayStatusInColumn(column, session, chosen, now, noSignalGrace),
	}
}

// resumedAfterPRsSettled reports a session whose PRs are all merged or closed
// and that a person prompted again after the last of them settled. A PR whose
// settle time is unknown keeps the session done: without it, a prompt cannot
// be shown to come after the merge.
func resumedAfterPRsSettled(session KanbanSessionFacts, prs []KanbanPRFacts) bool {
	if session.HumanPromptAt.IsZero() || len(prs) == 0 {
		return false
	}
	for _, pr := range prs {
		if pr.SettledAt.IsZero() || !session.HumanPromptAt.After(pr.SettledAt) {
			return false
		}
	}
	return true
}

func displayStatusInColumn(
	column KanbanColumn,
	session KanbanSessionFacts,
	pr KanbanPRFacts,
	now time.Time,
	noSignalGrace time.Duration,
) DisplayStatus {
	switch column {
	case KanbanValidating:
		return validatingDisplayStatus(session, pr, now, noSignalGrace)
	case KanbanNeedsReview:
		return inReviewDisplayStatus(session, pr, now, noSignalGrace)
	case KanbanReady:
		return readyDisplayStatus(session, pr, now, noSignalGrace)
	default:
		return buildingDisplayStatus(session, now, noSignalGrace)
	}
}

// workerNeedsAttention reports a worker that cannot carry on by itself: it is
// blocked, asked a question, exited, or never reported. That outranks whatever
// the column would otherwise say about the PR.
func workerNeedsAttention(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration) (DisplayStatus, bool) {
	switch {
	case session.Activity == ActivityBlocked:
		return DisplayBlocked, true
	case session.Activity == ActivityWaitingInput:
		return DisplayNeedsInput, true
	case session.Activity == ActivityExited:
		return DisplayExited, true
	case silentPastGrace(session.SessionFacts, now, noSignalGrace):
		return DisplayNoSignal, true
	default:
		return "", false
	}
}

// buildingDisplayStatus explains worker progress, because a session with no PR
// has produced no delivery facts to report yet.
func buildingDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	return noPRDisplayStatus(session, now, noSignalGrace, DisplayIdle)
}

// artifactDisplayStatus is the same reading for a session whose output is
// files rather than a PR: once the worker settles, the files wait on a person.
func artifactDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	return noPRDisplayStatus(session, now, noSignalGrace, DisplayAwaitingReview)
}

func noPRDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration, settled DisplayStatus) DisplayStatus {
	if session.Activity == ActivityActive {
		return DisplayWorking
	}
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	if interruptedWhileIdle(session) {
		return DisplayInterrupted
	}
	return settled
}

// validatingDisplayStatus reports what keeps the PR from a person's approval.
// A worker that needs a person outranks it, and the work AO is doing outranks
// the review pass that asked for it. "Addressing comments" and "Fixing CI"
// mean the worker is busy on them right now, so an idle worker reads as the
// outcome it is sitting on even after AO delivered the feedback. Something
// wrong with the PR speaks before AO's own review, which speaks before
// unresolved threads and CI that has not finished.
func validatingDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	active := session.Activity == ActivityActive
	switch {
	case pr.CI == CIFailing && session.AutoInjectCI && active:
		return DisplayFixingCI
	case changesRequestedOn(pr) && active:
		return DisplayAddressingComments
	case pr.ExternalReview.Comments && session.AutoInjectReview && active:
		return DisplayAddressingComments
	case pr.ReviewRun.Running:
		return DisplayReviewing
	case active:
		return DisplayWorking
	case pr.CI == CIFailing:
		return DisplayCIFailing
	case pr.Mergeability == MergeConflicting:
		return DisplayMergeConflicts
	case changesRequestedOn(pr):
		return DisplayChangesRequested
	case pr.Draft:
		return DisplayDraft
	case pr.ReviewRun.Failed && !pr.ReviewRun.Outcome:
		if pr.ReviewRun.RetryExhausted {
			return DisplayReviewFailed
		}
		return DisplayRetryingReview
	case pr.ReviewRun.Cancelled:
		return DisplayReviewCancelled
	case session.AutoReview && !approvedByAO(pr):
		return DisplayReviewScheduled
	case pr.UnresolvedThreads:
		return DisplayCommented
	case !ciFinishedGreen(pr, now):
		return DisplayWaitingOnCI
	default:
		return DisplayReviewScheduled
	}
}

// interruptedWhileIdle reports a worker the person stopped mid-turn. Without
// it, an idle worker with nothing delivered reads as if it had finished and
// was waiting on its own PR or review.
func interruptedWhileIdle(session KanbanSessionFacts) bool {
	return session.Interrupted && session.Activity == ActivityIdle
}

// inReviewDisplayStatus reports what a person is being asked to approve. CI
// problems, threads, conflicts, and change requests never reach this column,
// so only the worker, AO's abandoned pass, or the stack has anything to add.
func inReviewDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	switch {
	case session.Activity == ActivityActive:
		return DisplayWorking
	case pr.ReviewRun.Failed && !pr.ReviewRun.Outcome:
		return DisplayReviewFailed
	case pr.ReviewRun.Cancelled:
		return DisplayReviewCancelled
	// In review only because of its stack: on its own it would be ready.
	case waitsOnStackParent(pr) && prKanbanColumnOnItsOwn(session, pr, now) == KanbanReady:
		return DisplayWaitingOnBasePR
	default:
		return DisplayAwaitingReview
	}
}

// changesRequestedOn reports whether anyone asked the worker for changes on the
// PR, whether that was AO's own pass or a person.
func changesRequestedOn(pr KanbanPRFacts) bool {
	return pr.ReviewRun.ChangesRequested || pr.ExternalReview.ChangesRequested
}

// readyDisplayStatus reports how the PR landed, or what is left between an
// approval and the merge button. Merged and closed come first: they are what
// happened to the PR, and nothing the worker does now can override them.
func readyDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	switch {
	case pr.Merged:
		return DisplayMerged
	case pr.Closed:
		return DisplayClosed
	}
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	switch {
	case session.Activity == ActivityActive:
		return DisplayWorking
	case pr.Mergeability == MergeMergeable:
		return DisplayMergeable
	default:
		return DisplayApproved
	}
}
