package ports

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

// WatchedPRRead is how reading one watched PR went.
type WatchedPRRead = prwatch.WatchedPRRead

// Watched PR read and CI results.
const (
	WatchedPRFound      = prwatch.WatchedPRFound
	WatchedPRNotFound   = prwatch.WatchedPRNotFound
	WatchedPRUnreadable = prwatch.WatchedPRUnreadable
	WatchedCINone       = prwatch.WatchedCINone
	WatchedCIPending    = prwatch.WatchedCIPending
	WatchedCIPassed     = prwatch.WatchedCIPassed
	WatchedCIFailed     = prwatch.WatchedCIFailed
)

// WatchedPR is what a watch needs to know of a pull request.
type WatchedPR = prwatch.WatchedPR

// WatchedThreads counts review threads started by the account.
type WatchedThreads = prwatch.WatchedThreads

// TrackedPR is a PR a live worker tracks, as the SCM observer last stored it: watches on it need no request of their own.
type TrackedPR struct {
	Ref domain.PRWatchRef
	PR  WatchedPR
	// Handled is set when the worker is told of the PR's CI failures, review comments and conflicts.
	Handled bool
}

// WorkerPR is a PR a live worker tracks, with its stored row.
type WorkerPR struct {
	Stored  domain.PullRequest
	Watched WatchedPR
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
