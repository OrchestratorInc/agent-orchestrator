package prwatchtest

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

// Case is a shared watch input and its expected decision.
type Case struct {
	Name, Event string
	Before      prwatch.Seen
	PR          prwatch.WatchedPR
	Threads     prwatch.WatchedThreads
	ThreadsRead bool
	Now         time.Time
	Outcome     string
	Satisfied   bool
}

// Cases covers watch events and repeated CI results.
func Cases() []Case {
	now := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	return []Case{
		{Name: "reported failure waits", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, ReportedCI: "head:failed:run1"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCIFailed, CIRun: "run1"}, Now: now},
		{Name: "failed rerun fires", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, ReportedCI: "head:failed:run1"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCIFailed, CIRun: "run2"}, Now: now,
			Outcome: "CI finished and failed."},
		{Name: "unfinished failed rerun waits", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, ReportedCI: "head:failed:run1"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCIFailed}, Now: now},
		{Name: "reported pass waits", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, ReportedCI: "head:passed:"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCIPassed}, Now: now},
		{Name: "changed CI result fires", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, ReportedCI: "head:failed:run1"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCIPassed}, Now: now,
			Outcome: "CI finished and passed."},
		{Name: "no checks waits for grace", Event: prwatch.PRWatchCIFinished,
			PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCINone}, Now: now},
		{Name: "no checks after grace fires", Event: prwatch.PRWatchCIFinished,
			Before: prwatch.Seen{Looked: true, NoChecks: "head", NoChecksAt: now.Add(-prwatch.NoChecksGrace)},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: prwatch.WatchedCINone}, Now: now,
			Outcome: "No CI checks ran on the latest commit, so there is no CI to wait for."},
		{Name: "new commit fires", Event: prwatch.PRWatchNewCommits,
			Before: prwatch.Seen{Looked: true, Head: "old"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "new"}, Now: now,
			Outcome: "New commits were pushed; the latest is new."},
		{Name: "existing review request waits", Event: prwatch.PRWatchReviewRequested,
			Before: prwatch.Seen{Looked: true, ReviewRequest: "request1"},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, ReviewRequestID: "request1"}, Now: now},
		{Name: "new review request fires", Event: prwatch.PRWatchReviewRequested,
			Before: prwatch.Seen{Looked: true},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRFound, ReviewRequestID: "request2"}, Now: now,
			Outcome: "The user's review is requested."},
		{Name: "answered comments fire", Event: prwatch.PRWatchAddressed,
			Before: prwatch.Seen{Looked: true, SawOpen: true}, PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound},
			Threads: prwatch.WatchedThreads{Mine: 2, Resolved: 1, Replied: 1, Total: 2}, ThreadsRead: true, Now: now,
			Outcome: "Every review comment of the user is answered (1 resolved, 1 replied to)."},
		{Name: "partial threads wait", Event: prwatch.PRWatchAddressed,
			Before: prwatch.Seen{Looked: true, SawOpen: true}, PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound},
			Threads: prwatch.WatchedThreads{Mine: 1, Resolved: 1, Partial: true, Total: 150}, ThreadsRead: true, Now: now},
		{Name: "merged fires closed watch", Event: prwatch.PRWatchClosed,
			PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound, Merged: true}, Now: now, Outcome: "It was merged."},
		{Name: "closed satisfies other watch", Event: prwatch.PRWatchNewCommits,
			PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound, Closed: true}, Now: now, Satisfied: true},
		{Name: "missing PR waits", Event: prwatch.PRWatchNewCommits,
			Before: prwatch.Seen{Looked: true}, PR: prwatch.WatchedPR{Read: prwatch.WatchedPRNotFound}, Now: now},
		{Name: "repeated missing PR fires", Event: prwatch.PRWatchNewCommits,
			Before: prwatch.Seen{Looked: true, Misses: prwatch.MaxMisses - 1},
			PR:     prwatch.WatchedPR{Read: prwatch.WatchedPRNotFound}, Now: now,
			Outcome: "GitHub does not show this PR to the user's account, so it is no longer watched."},
	}
}

// NeedsUserCases covers a needs_user watch on a worker's PR.
func NeedsUserCases() []Case {
	now := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	fixing := prwatch.Worker{Fixing: true}
	pr := func(ci string, needs prwatch.Facts) prwatch.WatchedPR {
		return prwatch.WatchedPR{Read: prwatch.WatchedPRFound, HeadSHA: "head", CI: ci, Needs: needs}
	}
	waiting := prwatch.Attention{Worked: true, Problem: "ci:head", ProblemSince: now.Add(-prwatch.StuckAfter)}
	return []Case{
		{Name: "a failure its worker is on waits", Event: prwatch.PRWatchNeedsUser,
			PR: pr(prwatch.WatchedCIFailed, prwatch.Facts{Worker: fixing}), Now: now},
		{Name: "ready for review fires", Event: prwatch.PRWatchNeedsUser,
			PR: pr(prwatch.WatchedCIPassed, prwatch.Facts{Review: prwatch.ReviewRequired, Merge: prwatch.MergeBlocked, Worker: fixing}), Now: now,
			Outcome: "It is ready for review: its checks passed and it needs a person's approval."},
		{Name: "ready to merge fires after ready for review", Event: prwatch.PRWatchNeedsUser,
			Before: prwatch.Seen{Needs: prwatch.Attention{Told: "ready_for_review", Worked: true}},
			PR:     pr(prwatch.WatchedCIPassed, prwatch.Facts{Review: prwatch.ReviewApproved, Merge: prwatch.MergeMergeable, Worker: fixing}), Now: now,
			Outcome: "It is ready to merge: its checks passed, it is approved and nothing blocks it."},
		{Name: "ready to merge is said once", Event: prwatch.PRWatchNeedsUser,
			Before: prwatch.Seen{Needs: prwatch.Attention{Told: "ready_to_merge", Worked: true}},
			PR:     pr(prwatch.WatchedCIPassed, prwatch.Facts{Merge: prwatch.MergeMergeable, Worker: fixing}), Now: now},
		{Name: "stuck fires", Event: prwatch.PRWatchNeedsUser, Before: prwatch.Seen{Needs: waiting},
			PR: pr(prwatch.WatchedCIFailed, prwatch.Facts{Worker: fixing}), Now: now,
			Outcome: "It looks stuck: its checks fail, and its worker has done nothing about it for 30 minutes."},
		{Name: "no checks yet is not ready", Event: prwatch.PRWatchNeedsUser,
			PR: pr(prwatch.WatchedCINone, prwatch.Facts{Merge: prwatch.MergeMergeable}), Now: now},
		{Name: "no checks after grace is ready", Event: prwatch.PRWatchNeedsUser,
			Before: prwatch.Seen{Looked: true, NoChecks: "head", NoChecksAt: now.Add(-prwatch.NoChecksGrace)},
			PR:     pr(prwatch.WatchedCINone, prwatch.Facts{Merge: prwatch.MergeMergeable}), Now: now,
			Outcome: "It is ready to merge: it has no checks and nothing blocks it."},
		{Name: "merged ends a needs_user watch", Event: prwatch.PRWatchNeedsUser,
			PR: prwatch.WatchedPR{Read: prwatch.WatchedPRFound, Merged: true}, Now: now, Satisfied: true},
	}
}

// AttachmentCase describes an attachment decision.
type AttachmentCase struct {
	Name        string
	Watches     []prwatch.NeedsUserWatch
	Own         bool
	Instruction string
	Limit       int
	Want        prwatch.Attachment
}

// AttachmentCases covers instruction ownership and replacement.
func AttachmentCases() []AttachmentCase {
	standard := prwatch.NeedsUserInstruction
	own := prwatch.NeedsUserWatch{ID: "own", Own: true, Open: true, Instruction: standard}
	user := prwatch.NeedsUserWatch{ID: "user", Open: true, Instruction: "tell the user"}
	custom := own
	custom.Instruction = "start next"
	due := own
	due.Due = true
	return []AttachmentCase{
		{Name: "create", Own: true, Instruction: standard, Limit: 1000, Want: prwatch.Attachment{Instruction: standard, Fits: true}},
		{Name: "join own", Watches: []prwatch.NeedsUserWatch{own}, Own: true, Instruction: "start next", Limit: 1000, Want: prwatch.Attachment{ExistingID: "own", Instruction: "start next", Fits: true}},
		{Name: "standard yields to user", Watches: []prwatch.NeedsUserWatch{user}, Own: true, Instruction: standard, Limit: 1000, Want: prwatch.Attachment{ExistingID: "user", Instruction: "tell the user", Fits: true}},
		{Name: "user replaces standard", Watches: []prwatch.NeedsUserWatch{own}, Instruction: "tell the user", Limit: 1000, Want: prwatch.Attachment{ReplaceID: "own", Instruction: "tell the user", Fits: true}},
		{Name: "custom stays apart", Watches: []prwatch.NeedsUserWatch{custom}, Instruction: "tell the user", Limit: 1000, Want: prwatch.Attachment{Instruction: "tell the user", Fits: true}},
		{Name: "due standard stays apart", Watches: []prwatch.NeedsUserWatch{due}, Instruction: "tell the user", Limit: 1000, Want: prwatch.Attachment{Instruction: "tell the user", Fits: true}},
		{Name: "overflow preserves instruction", Watches: []prwatch.NeedsUserWatch{custom}, Own: true, Instruction: "another instruction", Limit: 12, Want: prwatch.Attachment{ExistingID: "own", Instruction: "start next"}},
	}
}

// LifecycleCase describes a worker watch rearm decision.
type LifecycleCase struct {
	Name       string
	Fixing     bool
	LastStatus string
	LastSeen   prwatch.Seen
	Required   bool
}

// LifecycleCases covers worker watch rearming.
func LifecycleCases() []LifecycleCase {
	worked := prwatch.Seen{Needs: prwatch.Attention{Worked: true}}
	hidden := worked
	hidden.Misses = 1
	return []LifecycleCase{
		{Name: "fixing", Fixing: true, Required: true},
		{Name: "ended fired", LastStatus: "fired", LastSeen: worked, Required: true},
		{Name: "ended canceled", LastStatus: "canceled", LastSeen: worked},
		{Name: "ended unreadable", LastStatus: "fired", LastSeen: hidden},
		{Name: "never worked", LastStatus: "fired"},
	}
}

// FoldCase describes an intermediate watch folding decision.
type FoldCase struct {
	Name, Event                string
	Own, Handled, Closed, Fold bool
}

// FoldCases covers intermediate watch folding.
func FoldCases() []FoldCase {
	events := append(prwatch.NeedsUserSteps(), prwatch.PRWatchNeedsUser, prwatch.PRWatchClosed)
	out := make([]FoldCase, 0, len(events)+3)
	for _, event := range events {
		out = append(out, FoldCase{Name: event, Event: event, Own: true, Handled: true, Fold: event != prwatch.PRWatchNeedsUser && event != prwatch.PRWatchClosed})
	}
	return append(out, FoldCase{Name: "user event stays", Event: prwatch.PRWatchCIFinished, Handled: true}, FoldCase{Name: "review only stays", Event: prwatch.PRWatchCIFinished, Own: true}, FoldCase{Name: "closed stays", Event: prwatch.PRWatchCIFinished, Own: true, Handled: true, Closed: true})
}

// CapacityCase describes a worker watch identity decision.
type CapacityCase struct {
	Name, Event string
	Own         bool
	Seen        prwatch.Seen
	Follows     bool
}

// CapacityCases covers automatic worker watch identity.
func CapacityCases() []CapacityCase {
	worked := prwatch.Seen{Needs: prwatch.Attention{Worked: true}}
	return []CapacityCase{
		{Name: "automatic outlives worker", Own: true, Event: prwatch.PRWatchNeedsUser, Seen: worked, Follows: true},
		{Name: "user watch counts", Event: prwatch.PRWatchNeedsUser, Seen: worked, Follows: false},
		{Name: "untracked explicit counts", Own: true, Event: prwatch.PRWatchNeedsUser, Follows: false},
		{Name: "other event counts", Own: true, Event: prwatch.PRWatchClosed, Seen: worked, Follows: false},
	}
}
