package domain

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

// ConversationUsageLimit describes a settled provider quota refusal. A missing
// deadline means the provider did not give AO a reset time it can safely use.
type ConversationUsageLimit struct {
	ArmVersion           int64      `json:"-"`
	RequiresVerification bool       `json:"-"`
	ResetsAt             *time.Time `json:"resetsAt,omitempty"`
	AutoResume           bool       `json:"autoResume"`
	ResumeError          string     `json:"resumeError,omitempty"`
}

// LatestTurnFacts is what a session's card reads from its Chat turns: whether
// the latest one failed, and any usage-limit resume scheduled.
type LatestTurnFacts struct {
	// Failed reports that the latest turn failed; Error is the provider's
	// error then, "" when it gave none.
	Failed bool
	Error  string
	// LimitResetAt is when the usage limit that failed the latest turn
	// resets, when the provider said; zero otherwise.
	LimitResetAt time.Time
	// UsageLimitResumesAt is when AO resumes a prompt a usage limit refused,
	// whatever turn is latest; zero when no resume is scheduled.
	UsageLimitResumesAt time.Time
}

// ParseConversationUsageLimit recognizes only known quota refusals, never
// assistant prose (usagelimit.Parse).
func ParseConversationUsageLimit(message string, failedAt *time.Time) *ConversationUsageLimit {
	limit, ok := usagelimit.Parse(message, failedAt)
	if !ok {
		return nil
	}
	return &ConversationUsageLimit{ResetsAt: limit.ResetsAt}
}
