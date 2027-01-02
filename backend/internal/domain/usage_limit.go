package domain

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/usagelimit"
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

// ParseConversationUsageLimit recognizes only known quota refusals, never
// assistant prose (usagelimit.Parse).
func ParseConversationUsageLimit(message string, failedAt *time.Time) *ConversationUsageLimit {
	limit, ok := usagelimit.Parse(message, failedAt)
	if !ok {
		return nil
	}
	return &ConversationUsageLimit{ResetsAt: limit.ResetsAt}
}
