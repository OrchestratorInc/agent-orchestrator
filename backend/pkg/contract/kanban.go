package contract

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

// KanbanColumn is the derived delivery-lifecycle placement of a session. It
// answers where the session sits between first commit and merge, and which
// loop is turning it. It is independent of the display SessionStatus and is
// never persisted.
type KanbanColumn string

// KanbanColumn values shown as board lanes by AO clients, in pipeline order:
// working (wire value building), validating, needs attention, ready to merge,
// finished, archive.
const (
	// KanbanBuilding, shown as Working, is a session whose agent is working
	// right now, or has just started and not reported yet, whatever its PRs
	// say.
	KanbanBuilding KanbanColumn = "building"
	// KanbanValidating is an open PR still on its way to ready that no person
	// has to unblock: AO's own loops (its review pass scheduled, running,
	// failed, cancelled, or asking for changes, or AO addressing feedback,
	// fixing CI, or resolving conflicts); CI still running; review threads the
	// agent has not answered yet; or a reviewer's changes request. A draft is
	// placed by the same rules.
	KanbanValidating KanbanColumn = "validating"
	// KanbanNeedsAttention is an open PR with failing CI or merge conflicts
	// that no AO loop is fixing (its "Auto fix PR" switch is off, or its agent
	// was told about the conflict a while ago and stopped without resolving
	// it), an open PR whose failing CI, conflict or
	// review thread the agent left after AO reminded it domain.PRFollowUpLimit
	// times on the same head, review threads the agent answered that are
	// still unresolved, a draft with nothing else left, or a session with no
	// live PR whose agent stopped (idle, waiting on a person, blocked, exited,
	// or silent) without reporting its task done, including one whose output
	// is files waiting on a review. Nothing automated picks these up: a person
	// has to look, and each card's NextStep says what for.
	KanbanNeedsAttention KanbanColumn = "needs_attention"
	// KanbanNeedsReview is no longer emitted: KanbanReady absorbed it. Older
	// daemons placed PRs whose next turn was a person's here, so clients keep
	// accepting the value from them.
	KanbanNeedsReview KanbanColumn = "needs_review"
	// KanbanReady, shown as Ready to merge, is an open PR whose only remaining
	// steps are a person's approval, where the repository still needs one,
	// and the merge: CI finished green (or nothing checks it), no unresolved
	// review threads, no changes requested, no merge conflicts, and no AO loop
	// owns the next step. A clean PR stacked on another open PR is ready too
	// and says Waiting on base PR: it merges once its parent lands.
	KanbanReady KanbanColumn = "ready"
	// KanbanFinished is a session whose PRs all merged or closed, or one with
	// no PR whose stopped agent reported its task done since a person last
	// prompted it.
	KanbanFinished KanbanColumn = "finished"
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
	Interrupted bool
	// OnlySubagentsActive reports that Activity is active because of the
	// session's subagents while its own worker is idle.
	OnlySubagentsActive bool
	HasArtifactOutput   bool
	AutoReview          bool
	AutoInjectReview    bool
	AutoInjectCI        bool
	// AutoInjectConflicts is nil where conflicts follow AutoInjectCI.
	AutoInjectConflicts *bool
	// HumanPromptAt is when a person last prompted the worker. Messages from
	// other sessions (an orchestrator's wrap-up note, a report) and passive
	// changes such as PR polls, CI results, previews and artifact writes never
	// move it. Zero when unknown.
	HumanPromptAt time.Time
	// LastReport is the newest claim the agent made in a report; zero when it
	// never made one.
	LastReport KanbanReport
	// LastHold is the agent's newest question, stuck or blocked report, which a
	// later checkpoint may only restate (see OpenReportHold); zero when it never
	// made one.
	LastHold KanbanReport
	// WaitingOn are the open PRs and live sessions the session declared it
	// waits on (ao session set-blockers). Its PRs' own WaitingOn carry them
	// too once the follow-up sweep has read them, with what holds each.
	WaitingOn []KanbanDependency
	// Blocks are the sessions that declared they wait on this one, or on one
	// of its PRs.
	Blocks []KanbanPRRef
}

// ReportState is the claim a worker's report makes about its task.
type ReportState string

// ReportState values a worker reports.
const (
	ReportCheckpoint ReportState = "checkpoint"
	ReportNeedsInput ReportState = "needs_input"
	ReportStuck      ReportState = "stuck"
	// ReportBlocked is Orchestrator V2's one state for both a question and
	// being stuck.
	ReportBlocked ReportState = "blocked"
	ReportDone    ReportState = "done"
)

// holds reports whether s waits on someone to answer: a question, stuck or
// blocked report.
func (s ReportState) holds() bool {
	return s == ReportNeedsInput || s == ReportStuck || s == ReportBlocked
}

// KanbanReport is a claim the agent made in a report: the state, its note, and
// when.
type KanbanReport struct {
	State ReportState
	Note  string
	At    time.Time
	// Answered marks a question or stuck report a person or another session
	// has messaged the agent since. AO's own nudges and follow-ups do not
	// count.
	Answered bool
	// Audience is who a question or stuck report asks, and AskedSession the
	// orchestrator it asked. EscalatedAt is when that orchestrator handed it
	// to the user.
	Audience     ReportAudience
	AskedSession string
	EscalatedAt  time.Time
}

// ReportAudience is who a question or stuck report asks. Empty asks the user,
// as every report did before audiences.
type ReportAudience string

// Report audiences.
const (
	ReportForUser         ReportAudience = "user"
	ReportForOrchestrator ReportAudience = "orchestrator"
)

// OrchestratorAnswerWindow is how long a question for the orchestrator waits
// on it before it becomes the user's question mark.
const OrchestratorAnswerWindow = 30 * time.Minute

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
	// UnresolvedThreads reports any unresolved review thread on the PR,
	// whoever wrote it, AO's and bots' included. (The THREADS count in `ao
	// session ls` leaves out threads only bots wrote.)
	UnresolvedThreads bool
	// ThreadsAnswered reports unresolved threads whose newest comments are all
	// the PR author's: the agent, which posts with that account, answered each
	// one, and nothing AO runs will move them. They wait on a person.
	ThreadsAnswered bool
	// HasChecks reports a check recorded for the PR's CI. Without one the
	// rollup is empty, which is how a repository with no checks reads; a
	// cancelled run still lists its checks.
	HasChecks bool
	// FollowUpDueAt is when AO's follow-up sweep next acts on the PR's open
	// work: a reminder, or first starting a stopped agent. Zero when nothing is
	// scheduled.
	FollowUpDueAt time.Time
	// FollowUpReminders is how often the agent was reminded on the PR's head.
	FollowUpReminders int
	// FollowUpStartsAgent reports that the sweep starts the stopped agent.
	FollowUpStartsAgent bool
	// BaseFailure is set when the PR's failing CI fails on its base branch's
	// current head too: not the PR's to fix, so nothing AO runs follows it up.
	BaseFailure KanbanBaseFailure
	// FollowUpsExhausted reports work on the PR's current head (a conflict,
	// failing CI, a review thread) that AO reminded the agent about as often as
	// it will and the agent still left.
	FollowUpsExhausted bool
	UpdatedAt          time.Time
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
	// StackParentURL and StackParentSession are that PR's URL and the other
	// session that owns it, empty when unknown or this card's own.
	StackParent        int
	StackParentURL     string
	StackParentSession string
	// WaitingOn are the unmerged PRs, and live sessions, this one waits on,
	// outside a stack: its body's "Depends on #N", and the blockers its
	// session declared (ao session set-blockers). AO does not follow it up
	// meanwhile.
	WaitingOn []KanbanDependency
	// Blocks are the open PRs waiting on this one to merge.
	Blocks []KanbanPRRef
	// ParentSettling is set while the PR conflicts with the branch of the PR it
	// is stacked on and that parent is still moving: AO asks for no rebase
	// until it settles.
	ParentSettling KanbanParentSettling
}

// KanbanParentSettling is a stacked PR's parent that is still moving: its
// number, URL, the other session that owns it, and why ("CI running", "just
// pushed").
type KanbanParentSettling struct {
	Number  int
	URL     string
	Session string
	Reason  string
}

// KanbanDependency is an unmerged PR another waits on: its number, URL, the
// session that owns it (empty when none), and what holds it, to follow
// "which" ("needs your approval"). A declared session blocker has no number
// or URL, only Session.
type KanbanDependency struct {
	Number  int
	URL     string
	Session string
	Blocker string
}

// KanbanPRRef names one PR, and the session that owns it when one does. With
// no number it names that session alone.
type KanbanPRRef struct {
	Number  int
	URL     string
	Session string
}

// KanbanLink is something a card's next step names, by its text: a PR ("#N")
// with its URL, or a session, by its id, to open in the app.
type KanbanLink struct {
	Text    string `json:"text"`
	URL     string `json:"url,omitempty"`
	Session string `json:"session,omitempty"`
}

// KanbanBaseFailure is a PR's CI failure its base branch's current head has
// too: the branch, the check, its first failing test when the check names one,
// and the open PR that fixes it when one is known.
type KanbanBaseFailure struct {
	Branch string
	Check  string
	Test   string
	// URL is the page of the base's failing run of Check, when known.
	URL   string
	FixPR int
	// FixURL and FixSession are FixPR's page and the session that owns it,
	// when known.
	FixURL     string
	FixSession string
	// Pending marks a failure the base commit the PR was pushed against had,
	// while the base's head still runs the check; FixPR is then the merged PR
	// that head is. AO tells the agent to rebase once it passes.
	Pending bool
}

// waitsOnStackParent reports a live PR whose base branch belongs to another
// open PR.
func waitsOnStackParent(pr KanbanPRFacts) bool {
	return pr.StackParent > 0 && !pr.Merged && !pr.Closed
}

// derivePRKanbanColumn places one PR. A clean PR stacked on another open PR is
// ready too: it says so on its card, and within a session it speaks after the
// PRs that can merge now.
func derivePRKanbanColumn(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time) KanbanColumn {
	switch {
	case pr.Merged || pr.Closed:
		return KanbanFinished
	// AO reminded the agent as often as it will and the work is still there.
	case followUpsRanOut(pr):
		return KanbanNeedsAttention
	case aoOwnsNextStep(session, pr):
		return KanbanValidating
	// Failing CI or conflicts that no AO loop is fixing: a person's turn.
	case mergeBlockedByPR(pr):
		return KanbanNeedsAttention
	// A reviewer asked for changes: the worker owes a change before anyone
	// can merge, whether or not something is making it yet.
	case reviewerRequestedChanges(pr):
		return KanbanValidating
	// AO's own review holds the PR: a pass that asked for changes, and, while
	// auto review is on, every head its own pass has not approved yet, whether
	// that pass is scheduled, failed, or was cancelled. A cancelled pass holds
	// even if another harness approved the head. A person's approval on the
	// provider overrides AO's review. Auto review skips drafts, so a draft
	// does not wait on it.
	case !externallyApproved(pr) && (pr.ReviewRun.ChangesRequested ||
		session.AutoReview && !pr.Draft && (!approvedByAO(pr) || pr.ReviewRun.Cancelled)):
		return KanbanValidating
	// CI still running: the head may still change, so nobody should approve
	// or merge it yet.
	case !ciFinishedGreen(pr, now):
		return KanbanValidating
	// Unresolved threads the agent has not answered: AO relays and follows
	// them up. Ones it answered wait on the reviewer, a person.
	case pr.UnresolvedThreads && !pr.ThreadsAnswered:
		return KanbanValidating
	case pr.UnresolvedThreads:
		return KanbanNeedsAttention
	// A draft with nothing else left, whose agent stopped: someone has to
	// mark it ready, or tell the agent what is missing.
	case pr.Draft:
		return KanbanNeedsAttention
	// Only a person's approval, where the repository still needs one, and
	// the merge are left.
	default:
		return KanbanReady
	}
}

// noChecksSettle is how long a head's CI may read unknown before that is taken
// to mean nothing checks it. The merge action waits the same two minutes:
// checks register within seconds of a push, but until then a fresh head's
// empty rollup looks exactly like a repository with no checks.
const noChecksSettle = 2 * time.Minute

// ciFinishedGreen reports CI that finished and passed on the PR's head. An
// unknown result with no checks at all counts as passing once it has held for
// noChecksSettle since the head's CI last changed (a push changes it), because
// that is how a repository with no checks configured reads; an unknown change
// time cannot show the head is fresh, so it counts too. An unknown result that
// lists checks (a cancelled run, or states AO cannot read) never does, as the
// merge action's own no-checks rule.
func ciFinishedGreen(pr KanbanPRFacts, now time.Time) bool {
	switch pr.CI {
	case CIPassing:
		return true
	case CIUnknown, "":
		return !pr.HasChecks && (pr.CIChangedAt.IsZero() || !now.Before(pr.CIChangedAt.Add(noChecksSettle)))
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
	return pr.Mergeability == MergeConflicting || ciFailsOnPR(pr)
}

// aoOwnsNextStep reports whether an AO loop is turning the PR: its review pass
// on the current head is still running, it is addressing its own review's
// feedback, or it is fixing failing CI or merge conflicts. The lifecycle's
// "Auto fix PR" switches drive those last nudges (aoFixesMergeBlocker), and its
// follow-up sweep reminds an agent that leaves them until FollowUpLimit runs
// out (followUpsRanOut). A person's approval overrides AO's
// settled feedback.
func aoOwnsNextStep(session KanbanSessionFacts, pr KanbanPRFacts) bool {
	if pr.ReviewRun.Running {
		return true
	}
	if session.AutoInjectReview && pr.ReviewRun.ChangesRequested && !externallyApproved(pr) {
		return true
	}
	return aoFixesMergeBlocker(session, pr)
}

// aoFixesMergeBlocker reports whether something that stops the PR merging
// (mergeBlockedByPR) has its automatic fixing switch on.
func aoFixesMergeBlocker(session KanbanSessionFacts, pr KanbanPRFacts) bool {
	conflicts := session.AutoInjectCI
	if session.AutoInjectConflicts != nil {
		conflicts = *session.AutoInjectConflicts
	}
	return session.AutoInjectCI && ciFailsOnPR(pr) || conflicts && pr.Mergeability == MergeConflicting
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

// outranksKanban picks the PR that speaks for a session. One that needs a
// person's attention comes first; otherwise the least ready placement wins: a
// session is only as far along as its furthest-behind live PR, so one PR
// ready to merge must not make a session whose other PRs are still validating
// read as ready. Within a column, a PR something is wrong with (conflicts,
// failing CI, changes requested) speaks before one that is simply waiting,
// a PR waiting on a stack parent speaks last, and one still waiting on a
// person's approval speaks before one that has it or does not need it.
// Remaining ties break on the most recently updated PR and finally on URL so
// the board never flickers between equal PRs.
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
	if a, b := awaitsApproval(pr), awaitsApproval(chosen); a != b {
		return a
	}
	if !pr.UpdatedAt.Equal(chosen.UpdatedAt) {
		return pr.UpdatedAt.After(chosen.UpdatedAt)
	}
	return pr.URL < chosen.URL
}

// kanbanPriority orders the columns a session's PRs can take. Needs attention
// comes first because a person has to act there before anything else moves;
// the rest run from least to most ready.
func kanbanPriority(column KanbanColumn) int {
	switch column {
	case KanbanNeedsAttention:
		return 0
	case KanbanValidating:
		return 1
	case KanbanReady:
		return 2
	case KanbanFinished:
		return 3
	default:
		return 4
	}
}

// awaitsApproval reports a PR a person has not approved and that the provider
// will not merge without one.
func awaitsApproval(pr KanbanPRFacts) bool {
	return !externallyApproved(pr) && pr.Mergeability != MergeMergeable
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
	DisplayCommented          DisplayStatus = "Commented"
	DisplayChangesRequested   DisplayStatus = "Changes requested"
	// DisplayWaitingOnCI is a PR whose checks have not finished on its head.
	DisplayWaitingOnCI DisplayStatus = "Waiting on CI"
	// DisplayWaitingOnBasePR is a PR that is clean against its base, but that
	// base is another open PR's branch, so it lands only after that PR.
	DisplayWaitingOnBasePR DisplayStatus = "Waiting on base PR"
	// DisplayWaitingOnOrchestrator is a worker whose question or stuck report
	// asked its orchestrator, which has not answered or handed it to the user
	// yet. It is not the user's question mark.
	DisplayWaitingOnOrchestrator DisplayStatus = "Waiting on orchestrator"
	// DisplayBaseCIFailing is a PR whose only failing checks fail on its base
	// branch's head too: the base's to fix, not the PR's, so it is not red.
	DisplayBaseCIFailing DisplayStatus = "Base CI failing"
	// Needs attention.
	DisplayCIFailing      DisplayStatus = "CI failing"
	DisplayMergeConflicts DisplayStatus = "Merge conflicts"
	// Ready to merge. "Awaiting review" now only describes a session's
	// artifact output waiting on a person.
	DisplayNeedsApproval   DisplayStatus = "Needs approval"
	DisplayApproved        DisplayStatus = "Approved"
	DisplayMergeable       DisplayStatus = "Mergeable"
	DisplayReviewFailed    DisplayStatus = "Review failed"
	DisplayReviewCancelled DisplayStatus = "Review cancelled"
	DisplayAwaitingReview  DisplayStatus = "Awaiting review"
	// Finished.
	DisplayMerged DisplayStatus = "Merged"
	// DisplayDone is a session with no PR whose agent reported its task done.
	DisplayDone   DisplayStatus = "Done"
	DisplayClosed DisplayStatus = "Closed without merge"
	// Archive.
	DisplayTerminated DisplayStatus = "Terminated"
)

// KanbanPresentation is a session's derived board presentation: the column it
// belongs to and the display status derived inside that column.
type KanbanPresentation struct {
	Column        KanbanColumn
	DisplayStatus DisplayStatus
	// NextStep says, for a session with open PR work whose agent is not
	// working, what happens next and when: AO's next follow-up, CI or a review
	// it waits on, a parent PR, or that a person has to act. Empty when the
	// agent is working or there is nothing to say. Renderable as-is.
	NextStep string
	// NextStepLinks are the PRs NextStep names by number, and the sessions it
	// names as their owners, to link.
	NextStepLinks []KanbanLink
}

// FollowUpLimit is how many times AO's follow-up sweep reminds an agent of an
// item it left on one PR head before a person is asked to look.
const FollowUpLimit = 3

// DeriveKanbanPresentation derives a session's board placement and the phrase
// shown on its card, in that order. A session whose agent is working right
// now is in the working lane whatever its PRs say; otherwise the column comes
// from lifecycle facts. The display status is then derived from the facts that
// column cares about, so a session never shows a phrase belonging to a stage
// it is not in.
//
// With several PRs the column is picked per PR, and a live PR that needs
// attention wins, otherwise the least ready one; its facts are the ones the
// display status reads. A merged or closed PR therefore cannot speak for a
// session that still has live work (the session is finished only once every
// PR is), and a PR ready to merge cannot speak for a session whose other PRs
// are still validating.
// Within a stack, the parent speaks: a child waiting only on it yields.
func DeriveKanbanPresentation(
	session KanbanSessionFacts,
	prs []KanbanPRFacts,
	now time.Time,
	noSignalGrace time.Duration,
) KanbanPresentation {
	if session.IsTerminated {
		return KanbanPresentation{Column: KanbanArchive, DisplayStatus: DisplayTerminated}
	}
	if workingNow(session.SessionFacts, now, noSignalGrace) {
		return KanbanPresentation{Column: KanbanBuilding, DisplayStatus: workingDisplayStatus(session, prs)}
	}
	// With no PR to report on, the agent's own report says where a stopped
	// session stands. Files it wrote count as its output.
	if len(prs) == 0 {
		return stoppedPresentation(session, session.HasArtifactOutput, now, noSignalGrace)
	}
	// A terminal PR must not hide a live one still moving through either loop;
	// merged/closed placements count only once nothing is live.
	pool := liveKanbanPRs(prs)
	if len(pool) == 0 {
		// Prompted again after every PR landed: the session is on its next
		// change, not done, and its agent has stopped, so it is a person's
		// turn as for a session with no PR. Its merged and closed PRs stay on
		// the card as history. HasArtifactOutput is deliberately not consulted
		// here: it says the session has ever written an artifact, not that the
		// resumed work did, so honouring it would park every resumed session
		// with older files in Validating.
		if resumedAfterPRsSettled(session, prs) {
			return stoppedPresentation(session, false, now, noSignalGrace)
		}
		pool = prs
	}
	column := KanbanColumn("")
	var chosen KanbanPRFacts
	for _, pr := range pool {
		candidate := derivePRKanbanColumn(session, pr, now)
		if column == "" || outranksKanban(candidate, pr, column, chosen) {
			column, chosen = candidate, pr
		}
	}
	// An agent waiting on a person's answer leaves its live PR work to that
	// person, whatever the PR says: AO sends it no follow-ups meanwhile.
	if hold, held := heldForPerson(session); held && !chosen.Merged && !chosen.Closed {
		return holdPresentation(session, hold, now)
	}
	presentation := KanbanPresentation{
		Column:        column,
		DisplayStatus: displayStatusInColumn(column, session, chosen, now, noSignalGrace),
	}
	if !chosen.Merged && !chosen.Closed {
		presentation.NextStep = nextStep(column, session, chosen, now)
		presentation.NextStep, presentation.NextStepLinks = withDependencies(presentation.NextStep, session, chosen, pool)
	}
	return presentation
}

// dependencyStep says which PRs a PR waits on to merge, whose they are, and
// what holds each: "Waiting on #11855 (immybot-459), which needs your
// approval".
func dependencyStep(deps []KanbanDependency) string {
	parts := make([]string, len(deps))
	for i, dep := range deps {
		if dep.Number == 0 {
			parts[i] = dep.Session
			if dep.Blocker != "" {
				parts[i] += ", which " + dep.Blocker
			}
			continue
		}
		parts[i] = fmt.Sprintf("#%d", dep.Number) + ownedBy(dep.Session)
		if dep.Blocker == "" {
			parts[i] += " to merge"
		} else {
			parts[i] += ", which " + dep.Blocker
		}
	}
	return "Waiting on " + strings.Join(parts, "; ")
}

// conflictAfterDependencies is a waiting PR's conflict left for the rebase
// once what it waits on merges: "Merge conflicts; rebase after #11855 merges".
func conflictAfterDependencies(deps []KanbanDependency) string {
	var names []string
	for _, dep := range deps {
		if dep.Number > 0 {
			names = append(names, fmt.Sprintf("#%d", dep.Number))
		}
	}
	// Only sessions: no merge to rebase after.
	if len(names) == 0 {
		return "Merge conflicts; " + dependencyStep(deps)
	}
	verb := "merges"
	if len(names) > 1 {
		verb = "merge"
	}
	return "Merge conflicts; rebase after " + strings.Join(names, ", ") + " " + verb
}

// ownedBy names the session that owns a PR the card waits on: " (immybot-497)".
func ownedBy(session string) string {
	if session == "" {
		return ""
	}
	return " (" + session + ")"
}

// waitingOn are what a PR waits on: its own (with what holds each, once the
// follow-up sweep read them) and those its session declared since, each once.
func waitingOn(pr KanbanPRFacts, session KanbanSessionFacts) []KanbanDependency {
	out := pr.WaitingOn
	for _, dep := range session.WaitingOn {
		if !slices.ContainsFunc(out, func(d KanbanDependency) bool {
			return dep.URL != "" && d.URL == dep.URL || dep.URL == "" && d.URL == "" && d.Session == dep.Session
		}) {
			out = append(slices.Clip(out), dep)
		}
	}
	return out
}

// withDependencies adds to a card's next step the open PRs and sessions
// waiting on it ("blocks #11960, immybot-12"), so a person sees what landing
// it unblocks, and links every PR the step names by number, and every session
// it names, to open that session.
func withDependencies(step string, session KanbanSessionFacts, chosen KanbanPRFacts, live []KanbanPRFacts) (string, []KanbanLink) {
	var links []KanbanLink
	seen := map[string]bool{}
	var blocks []string
	// A session waiting on this one is named by its PR when the sweep has
	// read that, by itself otherwise.
	blockedSessions := map[string]bool{}
	var refs []KanbanPRRef
	for _, pr := range live {
		refs = append(refs, pr.Blocks...)
	}
	for _, ref := range refs {
		if ref.Number > 0 && ref.Session != "" {
			blockedSessions[ref.Session] = true
		}
	}
	for _, ref := range session.Blocks {
		if !blockedSessions[ref.Session] {
			refs = append(refs, ref)
		}
	}
	for _, ref := range refs {
		text, link := fmt.Sprintf("#%d", ref.Number), KanbanLink{URL: ref.URL}
		if ref.Number == 0 {
			text, link = ref.Session, KanbanLink{Session: ref.Session}
		}
		if text != "" && !seen[text] {
			seen[text] = true
			blocks = append(blocks, text)
			link.Text = text
			links = append(links, link)
		}
	}
	switch {
	case len(blocks) == 0:
	case step == "":
		step = "Blocks " + strings.Join(blocks, ", ")
	default:
		step += " · blocks " + strings.Join(blocks, ", ")
	}
	// The PRs the card waits on, and the sessions that own them.
	type waited struct {
		number       int
		url, session string
	}
	var waits []waited
	for _, dep := range waitingOn(chosen, session) {
		waits = append(waits, waited{dep.Number, dep.URL, dep.Session})
	}
	if waitsOnStackParent(chosen) {
		waits = append(waits, waited{chosen.StackParent, chosen.StackParentURL, chosen.StackParentSession})
	}
	if s := chosen.ParentSettling; s.Number > 0 {
		waits = append(waits, waited{s.Number, s.URL, s.Session})
	}
	if f := chosen.BaseFailure; inheritsCIFailure(chosen) {
		if what := failingWhat(f); f.URL != "" && what != "" && !seen[what] && strings.Contains(step, what) {
			seen[what] = true
			links = append(links, KanbanLink{Text: what, URL: f.URL})
		}
		if f.FixPR > 0 && f.FixURL != "" {
			waits = append(waits, waited{f.FixPR, f.FixURL, f.FixSession})
		}
	}
	for _, w := range waits {
		if text := fmt.Sprintf("#%d", w.number); w.url != "" && !seen[text] && namesPR(step, text) {
			seen[text] = true
			links = append(links, KanbanLink{Text: text, URL: w.url})
		}
		// A session waited on by itself is named bare; a PR's owner in
		// parentheses.
		named := ownedBy(w.session)
		if w.number == 0 {
			named = w.session
		}
		if w.session != "" && !seen[w.session] && strings.Contains(step, named) {
			seen[w.session] = true
			links = append(links, KanbanLink{Text: w.session, Session: w.session})
		}
	}
	return step, links
}

// namesPR reports step naming the PR "#N" itself, not a longer number it
// starts ("#1199" in "#11991").
func namesPR(step, text string) bool {
	for rest := step; ; {
		i := strings.Index(rest, text)
		if i < 0 {
			return false
		}
		rest = rest[i+len(text):]
		if rest == "" || rest[0] < '0' || rest[0] > '9' {
			return true
		}
	}
}

// nextStep says what happens next to a live PR whose agent is not working,
// and when, so a person can tell work a loop will pick up from work that waits
// on them. The follow-up sweep's plan speaks first: while it will act, the
// card says when.
func nextStep(column KanbanColumn, session KanbanSessionFacts, pr KanbanPRFacts, now time.Time) string {
	switch {
	case session.Activity == ActivityWaitingInput || session.Activity == ActivityBlocked:
		return "Waiting on your answer to the agent"
	// A PR another waits on still has its conflict followed up: while one is
	// scheduled, the card says that. Otherwise its conflict waits for the
	// rebase its dependency's merge asks for.
	case len(waitingOn(pr, session)) > 0 && pr.FollowUpDueAt.IsZero() && !followUpsRanOut(pr):
		if pr.Mergeability == MergeConflicting {
			return conflictAfterDependencies(waitingOn(pr, session))
		}
		return dependencyStep(waitingOn(pr, session))
	case pr.ParentSettling.Number > 0:
		return fmt.Sprintf("Waiting on #%d%s to settle (%s), then rebase", pr.ParentSettling.Number, ownedBy(pr.ParentSettling.Session), pr.ParentSettling.Reason)
	case pr.ReviewRun.Running:
		return "Orchestrator is reviewing it"
	case inheritsCIFailure(pr):
		return inheritedStep(pr)
	case followUpsRanOut(pr):
		return fmt.Sprintf("Reminded %d times, needs you", FollowUpLimit)
	case !pr.FollowUpDueAt.IsZero():
		return followUpStep(pr, now)
	// In Needs attention, a conflict or failing CI is the person's to fix,
	// whatever CI is doing on the head meanwhile.
	case column == KanbanNeedsAttention && mergeBlockedByPR(pr) && !aoFixesMergeBlocker(session, pr):
		return "Auto-fix is off, needs you"
	case !ciFinishedGreen(pr, now) && pr.CI != CIFailing:
		if pr.CIChangedAt.IsZero() {
			return "Waiting on CI"
		}
		return "Waiting on CI since " + clockTime(pr.CIChangedAt, now)
	case mergeBlockedByPR(pr) && !aoFixesMergeBlocker(session, pr):
		return "Auto-fix is off, needs you"
	case mergeBlockedByPR(pr):
		return "Needs you"
	case session.AutoReview && !pr.Draft && !approvedByAO(pr) && !externallyApproved(pr):
		return "Orchestrator review scheduled"
	case pr.ThreadsAnswered:
		return "Agent replied, waiting on the reviewer"
	case pr.UnresolvedThreads && !session.AutoInjectReview:
		return "Auto-address comments is off, needs you"
	case changesRequestedOn(pr) && !externallyApproved(pr):
		return "Changes requested, needs you"
	case pr.Draft && column == KanbanNeedsAttention:
		return "Draft, mark it ready when it is done"
	case column == KanbanReady && waitsOnStackParent(pr):
		return fmt.Sprintf("Waiting on #%d%s to land", pr.StackParent, ownedBy(pr.StackParentSession))
	case column == KanbanReady && (externallyApproved(pr) || pr.Mergeability == MergeMergeable):
		return "Ready to merge"
	case column == KanbanReady:
		return "Waiting on a human approval"
	default:
		return ""
	}
}

// followUpStep reads the sweep's plan: when it next reminds the agent, or
// starts it first, and how often it has reminded it on this head.
func followUpStep(pr KanbanPRFacts, now time.Time) string {
	if pr.FollowUpStartsAgent {
		if !pr.FollowUpDueAt.After(now) {
			return "Agent restarts within a minute"
		}
		return "Agent restarts " + clockTime(pr.FollowUpDueAt, now)
	}
	step := "Follow-up due now"
	if pr.FollowUpDueAt.After(now) {
		step = "Follow-up due " + clockTime(pr.FollowUpDueAt, now)
	}
	if pr.FollowUpReminders > 0 {
		step += fmt.Sprintf(" (reminded %d of %d)", pr.FollowUpReminders, FollowUpLimit)
	}
	return step
}

// clockTime renders t in the daemon's local time: the time of day on now's
// day, with the date otherwise.
func clockTime(t, now time.Time) string {
	t, now = t.Local(), now.Local()
	if t.YearDay() == now.YearDay() && t.Year() == now.Year() {
		return t.Format("15:04")
	}
	return t.Format("Jan 2 15:04")
}

// OpenReportHold returns the question, stuck or blocked report the agent is
// still waiting on someone to answer. Any message from a person or another
// session since answers it (an agent still blocked reports again), and so does
// a newer done report. A newer checkpoint does not: an agent still waiting
// restates its hold in checkpoints too. The PR follow-up sweep sends a held
// session nothing, and its card says what the agent asked.
func OpenReportHold(latest, hold KanbanReport, humanPromptAt time.Time) (KanbanReport, bool) {
	// The newest claim is the hold when it is a question, stuck or blocked report.
	if latest.State.holds() && !latest.At.Equal(hold.At) {
		hold = latest
	}
	if !hold.State.holds() || latest.State == ReportDone || hold.Answered || humanPromptAt.After(hold.At) {
		return KanbanReport{}, false
	}
	return hold, true
}

// heldForPerson is OpenReportHold over the session's facts.
func heldForPerson(session KanbanSessionFacts) (KanbanReport, bool) {
	return OpenReportHold(session.LastReport, session.LastHold, session.HumanPromptAt)
}

// holdStatus is a held agent's display status: Needs input for a question,
// Blocked for what it is stuck or (V2) blocked on. Clients mark both as a
// decision for a person, as they do an agent asking on screen.
func holdStatus(hold KanbanReport) DisplayStatus {
	if hold.State == ReportStuck || hold.State == ReportBlocked {
		return DisplayBlocked
	}
	return DisplayNeedsInput
}

// holdPresentation places a held agent. A question its orchestrator has not
// answered or handed on yet, for up to OrchestratorAnswerWindow, waits quietly
// in Validating; any other, or one the agent now asks on screen, is the
// user's, in Needs attention.
func holdPresentation(session KanbanSessionFacts, hold KanbanReport, now time.Time) KanbanPresentation {
	if hold.Audience == ReportForOrchestrator && hold.EscalatedAt.IsZero() && now.Sub(hold.At) < OrchestratorAnswerWindow && !askingPerson(session) {
		return KanbanPresentation{
			Column:        KanbanValidating,
			DisplayStatus: DisplayWaitingOnOrchestrator,
			NextStep:      "Asked " + hold.AskedSession + " " + ago(hold.At, now) + ": " + shortNote(hold.Note),
		}
	}
	return KanbanPresentation{Column: KanbanNeedsAttention, DisplayStatus: holdStatus(hold), NextStep: holdStep(hold, now)}
}

// holdStep says what a held agent asked, and how long ago.
func holdStep(hold KanbanReport, now time.Time) string {
	switch hold.State {
	case ReportStuck:
		return "Stuck, reported " + ago(hold.At, now) + ": " + shortNote(hold.Note)
	case ReportBlocked:
		return "Blocked, reported " + ago(hold.At, now) + ": " + shortNote(hold.Note)
	}
	return "Asked " + ago(hold.At, now) + ": " + shortNote(hold.Note)
}

// ago says how long before now t was, in its largest whole unit: "just now",
// "5 minutes ago", "3 hours ago", "26 days ago".
func ago(t, now time.Time) string {
	d := now.Sub(t)
	n, unit := int(d/(24*time.Hour)), "day"
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		n, unit = int(d/time.Minute), "minute"
	case d < 24*time.Hour:
		n, unit = int(d/time.Hour), "hour"
	}
	if n != 1 {
		unit += "s"
	}
	return fmt.Sprintf("%d %s ago", n, unit)
}

// stoppedPresentation places a session whose agent stopped with no live PR to
// report on. Its newest report since a person last prompted it decides: a task
// reported done is finished; anything else waits on a person, and since nothing
// automated picks it up, the card says what the agent left them.
func stoppedPresentation(session KanbanSessionFacts, artifact bool, now time.Time, noSignalGrace time.Duration) KanbanPresentation {
	status := stoppedDisplayStatus(session, now, noSignalGrace)
	if artifact {
		status = artifactDisplayStatus(session, now, noSignalGrace)
	}
	if hold, held := heldForPerson(session); held {
		return holdPresentation(session, hold, now)
	}
	claim, superseded := currentClaim(session)
	if claim.State == ReportDone && !askingPerson(session) {
		return KanbanPresentation{
			Column:        KanbanFinished,
			DisplayStatus: DisplayDone,
			NextStep:      "Done " + claim.At.Local().Format("Jan 2") + ": " + shortNote(claim.Note),
		}
	}
	step := stoppedStep(session, claim, superseded, artifact, now)
	if len(session.WaitingOn) > 0 && !askingPerson(session) {
		step = dependencyStep(session.WaitingOn)
	}
	step, links := withDependencies(step, session, KanbanPRFacts{}, nil)
	return KanbanPresentation{
		Column:        KanbanNeedsAttention,
		DisplayStatus: status,
		NextStep:      step,
		NextStepLinks: links,
	}
}

// currentClaim is the agent's newest report claim, unless a person prompted
// it since: that prompt is new work the claim says nothing about.
func currentClaim(session KanbanSessionFacts) (claim KanbanReport, superseded bool) {
	claim = session.LastReport
	if claim.State == "" {
		return KanbanReport{}, false
	}
	if session.HumanPromptAt.After(claim.At) {
		return KanbanReport{}, true
	}
	return claim, false
}

// askingPerson reports an agent waiting on a person's answer right now.
func askingPerson(session KanbanSessionFacts) bool {
	return session.Activity == ActivityWaitingInput || session.Activity == ActivityBlocked
}

// stoppedStep says what a stopped agent with no live PR and no open question
// left a person: its last checkpoint, or that it stopped without a word.
func stoppedStep(session KanbanSessionFacts, claim KanbanReport, superseded, artifact bool, now time.Time) string {
	switch {
	case askingPerson(session):
		return "Waiting on your answer to the agent"
	case claim.State == ReportCheckpoint:
		return "Stopped mid-task" + whenStopped(session, now) + "; last checkpoint: " + shortNote(claim.Note)
	case superseded:
		return "Stopped" + whenStopped(session, now) + ", no report since your message"
	case artifact:
		return "Files waiting on your review"
	default:
		return "Stopped" + whenStopped(session, now) + " without a report"
	}
}

// whenStopped is " 14:05" for the agent's last activity, or nothing when that
// is unknown.
func whenStopped(session KanbanSessionFacts, now time.Time) string {
	if session.LastActivityAt.IsZero() {
		return ""
	}
	return " " + clockTime(session.LastActivityAt, now)
}

// shortNote fits a report note on a card's line: one line, at most 100
// characters.
func shortNote(note string) string {
	note = strings.Join(strings.Fields(note), " ")
	if runes := []rune(note); len(runes) > 100 {
		return strings.TrimSpace(string(runes[:100])) + "…"
	}
	return note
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
	case KanbanNeedsAttention:
		return needsAttentionDisplayStatus(session, pr, now, noSignalGrace)
	case KanbanReady:
		return readyDisplayStatus(session, pr, now, noSignalGrace)
	case KanbanFinished:
		return finishedDisplayStatus(pr)
	default:
		return stoppedDisplayStatus(session, now, noSignalGrace)
	}
}

// workingNow reports an agent working right now, or one that has just started
// and not reported yet. An agent known to have exited is neither, even inside
// the grace for its first report.
func workingNow(session SessionFacts, now time.Time, noSignalGrace time.Duration) bool {
	if session.Activity == ActivityActive {
		return true
	}
	return session.Activity != ActivityExited && session.SignalExpected && !session.HasSignal && !silentPastGrace(session, now, noSignalGrace)
}

// workingDisplayStatus names what a working agent was handed, when AO handed
// it failing CI or review feedback on one of its live PRs; otherwise, or when
// only its subagents work, it is just working.
func workingDisplayStatus(session KanbanSessionFacts, prs []KanbanPRFacts) DisplayStatus {
	if session.OnlySubagentsActive {
		return DisplayWorking
	}
	live := liveKanbanPRs(prs)
	for _, pr := range live {
		if ciFailsOnPR(pr) && session.AutoInjectCI {
			return DisplayFixingCI
		}
	}
	for _, pr := range live {
		if changesRequestedOn(pr) || (pr.ExternalReview.Comments && session.AutoInjectReview) {
			return DisplayAddressingComments
		}
	}
	return DisplayWorking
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

// stoppedDisplayStatus says why an agent with no live PR to report on is not
// working: it needs a person, was stopped mid-turn, or finished its turn.
func stoppedDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	return noPRDisplayStatus(session, now, noSignalGrace, DisplayIdle)
}

// artifactDisplayStatus is the same reading for a session whose output is
// files rather than a PR: once the worker settles, the files wait on a person.
func artifactDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	return noPRDisplayStatus(session, now, noSignalGrace, DisplayAwaitingReview)
}

// noPRDisplayStatus reads a stopped agent: a working one is in the working
// lane before any of this runs.
func noPRDisplayStatus(session KanbanSessionFacts, now time.Time, noSignalGrace time.Duration, settled DisplayStatus) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	if interruptedWhileIdle(session) {
		return DisplayInterrupted
	}
	return settled
}

// validatingDisplayStatus reports what the PR is still waiting on. Its agent is
// not working (a working one is in the working lane), so an idle agent reads
// as the outcome it is sitting on even after AO delivered the feedback. A
// worker that needs a person outranks it, AO's running review comes next, and
// something wrong with the PR speaks before AO's own review, which speaks
// before unresolved threads and CI that has not finished.
func validatingDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	switch {
	case pr.ReviewRun.Running:
		return DisplayReviewing
	case inheritsCIFailure(pr):
		return DisplayBaseCIFailing
	case pr.CI == CIFailing:
		return DisplayCIFailing
	case pr.Mergeability == MergeConflicting:
		return DisplayMergeConflicts
	// A person's approval overrides AO's own request, as it does for the lane.
	case reviewerRequestedChanges(pr) || pr.ReviewRun.ChangesRequested && !externallyApproved(pr):
		return DisplayChangesRequested
	// A person's approval overrides AO's own review, as it does for the lane,
	// so what is left (CI, threads) speaks instead.
	case pr.ReviewRun.Failed && !pr.ReviewRun.Outcome && !externallyApproved(pr):
		if pr.ReviewRun.RetryExhausted {
			return DisplayReviewFailed
		}
		return DisplayRetryingReview
	case pr.ReviewRun.Cancelled && !externallyApproved(pr):
		return DisplayReviewCancelled
	case session.AutoReview && !pr.Draft && !approvedByAO(pr) && !externallyApproved(pr):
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

// needsAttentionDisplayStatus names what broke. A worker that needs a person
// outranks the PR's facts.
func needsAttentionDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	switch {
	case ciFailsOnPR(pr):
		return DisplayCIFailing
	case pr.Mergeability == MergeConflicting:
		return DisplayMergeConflicts
	// Threads the agent answered, or left after AO's follow-ups ran out.
	case pr.UnresolvedThreads:
		return DisplayCommented
	// A draft with nothing else left.
	case pr.Draft:
		return DisplayDraft
	case inheritsCIFailure(pr):
		return DisplayBaseCIFailing
	default:
		return DisplayMergeConflicts
	}
}

// ciFailsOnPR reports failing CI the PR itself has to fix: not a failure its
// base branch's head has too.
func ciFailsOnPR(pr KanbanPRFacts) bool {
	return pr.CI == CIFailing && !inheritsCIFailure(pr)
}

// inheritsCIFailure reports failing CI that fails on the PR's base branch too.
func inheritsCIFailure(pr KanbanPRFacts) bool {
	return pr.CI == CIFailing && pr.BaseFailure.Branch != ""
}

// inheritedStep says the PR's failing CI is its base branch's, and what
// unblocks it: the fixing PR merging, when one is known.
func inheritedStep(pr KanbanPRFacts) string {
	what := failingWhat(pr.BaseFailure)
	if pr.BaseFailure.Pending {
		step := "Waiting on " + pr.BaseFailure.Branch + "'s CI to finish"
		if pr.BaseFailure.FixPR > 0 {
			step += fmt.Sprintf(" (fix #%d merged); rebase notice follows", pr.BaseFailure.FixPR)
		}
		return step
	}
	step := "Fails on " + pr.BaseFailure.Branch + " too (" + what + ")"
	if pr.BaseFailure.FixPR > 0 {
		return step + fmt.Sprintf(", waiting on #%d%s to merge", pr.BaseFailure.FixPR, ownedBy(pr.BaseFailure.FixSession))
	}
	return step + ": not this PR"
}

// failingWhat names a base failure: its test's class, else its check.
func failingWhat(f KanbanBaseFailure) string {
	if f.Test != "" {
		return testClass(f.Test)
	}
	return f.Check
}

// testClass shortens a fully qualified test name to its class, which is what
// the failing tests of one regression share: "LabsServiceTests".
func testClass(test string) string {
	if parts := strings.Split(test, "."); len(parts) >= 2 {
		return parts[len(parts)-2]
	}
	return shortNote(test)
}

// followUpsRanOut reports open work on the PR that AO stopped following up.
func followUpsRanOut(pr KanbanPRFacts) bool {
	return pr.FollowUpsExhausted && (ciFailsOnPR(pr) || pr.Mergeability == MergeConflicting || pr.UnresolvedThreads)
}

// changesRequestedOn reports whether anyone asked the worker for changes on the
// PR, whether that was AO's own pass or a reviewer.
func changesRequestedOn(pr KanbanPRFacts) bool {
	return pr.ReviewRun.ChangesRequested || reviewerRequestedChanges(pr)
}

// reviewerRequestedChanges reports a changes request on the provider: a
// reviewer's own verdict, or the aggregate decision, which is all GitLab
// records when a reviewer asks for changes on a merge request. A GitHub
// request left from an earlier head is cleared from the aggregate before it
// gets here. Review required alone is not a request: only an approval is left.
func reviewerRequestedChanges(pr KanbanPRFacts) bool {
	return pr.ExternalReview.ChangesRequested || pr.Review == ReviewChangesRequest
}

// readyDisplayStatus reports what is left before the merge button: the stack
// parent landing, a person's approval, already given, or not needed because
// nothing blocks the merge. AO's
// own pass that failed or was cancelled with auto review off is named, since
// nothing will run it again.
func readyDisplayStatus(session KanbanSessionFacts, pr KanbanPRFacts, now time.Time, noSignalGrace time.Duration) DisplayStatus {
	if status, ok := workerNeedsAttention(session, now, noSignalGrace); ok {
		return status
	}
	switch {
	// Clean, but its base is another open PR's branch.
	case waitsOnStackParent(pr):
		return DisplayWaitingOnBasePR
	case externallyApproved(pr):
		return DisplayApproved
	case pr.ReviewRun.Failed && !pr.ReviewRun.Outcome:
		return DisplayReviewFailed
	case pr.ReviewRun.Cancelled:
		return DisplayReviewCancelled
	case pr.Mergeability == MergeMergeable:
		return DisplayMergeable
	default:
		return DisplayNeedsApproval
	}
}

// finishedDisplayStatus reports how the PR landed. It is what happened to the
// PR, and nothing the worker does now can override it.
func finishedDisplayStatus(pr KanbanPRFacts) DisplayStatus {
	if pr.Merged {
		return DisplayMerged
	}
	return DisplayClosed
}
