package ports

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

type WatchedPRRead = prwatch.WatchedPRRead

const (
	WatchedPRFound      = prwatch.WatchedPRFound
	WatchedPRNotFound   = prwatch.WatchedPRNotFound
	WatchedPRUnreadable = prwatch.WatchedPRUnreadable
	WatchedCINone       = prwatch.WatchedCINone
	WatchedCIPending    = prwatch.WatchedCIPending
	WatchedCIPassed     = prwatch.WatchedCIPassed
	WatchedCIFailed     = prwatch.WatchedCIFailed
)

type WatchedPR = prwatch.WatchedPR
type WatchedThreads = prwatch.WatchedThreads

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
