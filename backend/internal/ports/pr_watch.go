package ports

import "time"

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
}

// Open is how many of the account's threads nobody has answered yet.
func (t WatchedThreads) Open() int {
	return t.Mine - t.Resolved - t.Outdated - t.Replied
}

// WatchAllowance is what GitHub said of the account's hourly GraphQL allowance in the same response.
type WatchAllowance struct {
	Cost      int
	Limit     int
	Remaining int
	ResetAt   time.Time
}

// WatchedPRs is one batch's PRs by domain.PRWatchRef.Key.
type WatchedPRs map[string]WatchedPR

// WatchedPRThreads is one batch's thread counts by domain.PRWatchRef.Key.
type WatchedPRThreads map[string]WatchedThreads

// MaxWatchedPRBatch is the most PRs one watch request asks for.
const MaxWatchedPRBatch = 25
