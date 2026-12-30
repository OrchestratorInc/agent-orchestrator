package prwatch

import "time"

// PR events a PR watch waits for.
const (
	// PRWatchAddressed fires when every review comment of the user is replied to, resolved or outdated, or a review is requested again.
	PRWatchAddressed = "addressed"
	// PRWatchReviewRequested fires when the user's review is requested.
	PRWatchReviewRequested = "review_requested"
	// PRWatchNewCommits fires when the PR's head commit changes.
	PRWatchNewCommits = "new_commits"
	// PRWatchCIFinished fires when the checks of the PR's head commit have finished.
	PRWatchCIFinished = "ci_finished"
	// PRWatchClosed fires when the PR is merged or closed.
	PRWatchClosed = "closed"
	// PRWatchNeedsUser fires only when a person has to act: the PR is ready for review, ready to merge, or stuck.
	PRWatchNeedsUser = "needs_user"
)

// Watch decision thresholds.
const (
	NoChecksGrace  = 10 * time.Minute
	MaxMisses      = 6
	ThreadsPerPage = 100
)

// Seen is what one watch last saw of its PR.
type Seen struct {
	Head          string `json:"head,omitempty"`
	ReviewRequest string `json:"reviewRequest,omitempty"`
	// ThreadsFor is the PR's updatedAt when its threads were last read, at ThreadsAt.
	ThreadsFor string    `json:"threadsFor,omitempty"`
	ThreadsAt  time.Time `json:"threadsAt,omitzero"`
	Misses     int       `json:"misses,omitempty"`
	// Looked is set once the PR was read, so the rest is something to compare with.
	Looked bool `json:"looked,omitempty"`
	// SawOpen is set once one of the user's threads was seen unanswered after the watch was set. Until then threads
	// answered before it cannot end an addressed watch.
	SawOpen bool `json:"sawOpen,omitempty"`
	// NoChecks is the head that GitHub reported without any check since NoChecksAt.
	NoChecks   string    `json:"noChecks,omitempty"`
	NoChecksAt time.Time `json:"noChecksAt,omitzero"`
	// ReportedCI is the head, CI result and run a ci_finished watch last reported.
	ReportedCI string `json:"reportedCI,omitempty"`
	// Needs is what a needs_user watch told already.
	Needs Attention `json:"needs,omitzero"`
}

// WatchedPRRead is how reading one watched PR went.
type WatchedPRRead string

// Watched PR read results.
const (
	WatchedPRFound WatchedPRRead = "found"
	// WatchedPRNotFound means GitHub says there is no such PR, or this account may not see it.
	WatchedPRNotFound WatchedPRRead = "not_found"
	// WatchedPRUnreadable means GitHub answered without this PR for another reason, such as an organization's access rules.
	WatchedPRUnreadable WatchedPRRead = "unreadable"
)

// CI results of a watched PR's head commit. Empty means unknown, such as while its checks are not all read. None means
// GitHub reports no checks on it at all, which can also be a moment before the first one starts.
const (
	WatchedCINone    = "none"
	WatchedCIPending = "pending"
	WatchedCIPassed  = "passed"
	WatchedCIFailed  = "failed"
)

// WatchedPR is the little a PR watch needs to know of a pull request.
type WatchedPR struct {
	Read    WatchedPRRead
	Merged  bool
	Closed  bool
	HeadSHA string
	CI      string
	// CIRun tells failed runs on one commit apart. Empty while a check still runs, and unless CI failed.
	CIRun     string
	UpdatedAt string
	// ReviewRequestID is the open request for the account's own review, empty without one.
	ReviewRequestID string
	// Needs is what only a needs_user watch looks at.
	Needs Facts
}

// WatchedThreads counts the review threads the account itself started on a PR.
type WatchedThreads struct {
	Mine     int
	Resolved int
	Outdated int
	Replied  int
	// Partial is set when the PR has more threads than were read, so the counts cannot show that all are answered.
	Partial bool
	// Before is the cursor for the preceding page. Read includes other authors' threads.
	Before      string
	Read, Total int
	// Actionable is how many threads of anyone still wait for an answer.
	Actionable int
}

// Open is how many of the account's threads nobody has answered yet.
func (t WatchedThreads) Open() int {
	return t.Mine - t.Resolved - t.Outdated - t.Replied
}

// Verdict makes a watch due, satisfies it, or records what it saw.
type Verdict struct {
	Outcome   string
	Satisfied bool
	Seen      Seen
}
