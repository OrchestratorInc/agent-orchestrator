package ports

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// ErrSCMPRNotFound is the legacy PR-observation not-found sentinel. It aliases
// the provider-neutral SCM sentinel so old PRObservation callers and new SCM
// callers compose under errors.Is.
var ErrSCMPRNotFound = ErrSCMNotFound

// PRObservation is what the SCM poller reports for one PR. Fetched is the
// failed-fetch guard: when false the rest is meaningless and lifecycle must not
// read it as "PR closed". Checks/Comments are observation DTOs, not persistence
// rows; the PR Manager owns mapping them into stored domain.PullRequest rows.
type PRObservation struct {
	Fetched                  bool
	URL                      string
	Number                   int
	Title                    string
	SourceBranch             string
	TargetBranch             string
	Draft                    bool
	Merged                   bool
	Closed                   bool
	CI                       domain.CIState
	Review                   domain.ReviewDecision
	Mergeability             domain.Mergeability
	ProviderMergeable        string
	ProviderMergeStateStatus string
	Checks                   []PRCheckObservation
	Comments                 []PRCommentObservation
}

// PRCheckObservation is one SCM check result on the observed PR.
type PRCheckObservation struct {
	Name       string
	CommitHash string
	Status     domain.PRCheckStatus
	URL        string
	LogTail    string
	// CompletedAt is the provider's finish time, for latency telemetry only;
	// it is not part of the nudge signature.
	CompletedAt time.Time
}

// PRCommentObservation is one review comment observed on the PR.
type PRCommentObservation struct {
	ID               string
	ThreadID         string
	ReviewID         string
	Author           string
	File             string
	Line             int
	Body             string
	URL              string
	Resolved         bool
	AutoInjectReview bool
	// CreatedAt is when the provider says the comment was written. Zero when
	// the provider did not report it.
	CreatedAt time.Time
}
