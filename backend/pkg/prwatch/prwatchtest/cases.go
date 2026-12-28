package prwatchtest

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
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
