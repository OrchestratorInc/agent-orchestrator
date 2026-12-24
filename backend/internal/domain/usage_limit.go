package domain

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

// ConversationUsageLimit describes a settled provider quota refusal. A missing
// deadline means the provider did not give AO a reset time it can safely use.
type ConversationUsageLimit struct {
	ResetsAt    *time.Time `json:"resetsAt,omitempty"`
	AutoResume  bool       `json:"autoResume"`
	ResumeError string     `json:"resumeError,omitempty"`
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

// SessionUsageLimit describes an active provider rate or usage limit that
// stopped a session's latest turn. Cleared once a newer turn starts.
type SessionUsageLimit struct {
	Reason    string     `json:"reason" maxLength:"160" description:"Short reason the session stopped on a rate or usage limit."`
	ResetsAt  *time.Time `json:"resetsAt,omitempty" description:"When the provider says the limit resets, when an unambiguous timezone was supplied."`
	ResetText string     `json:"resetText,omitempty" maxLength:"160" description:"Provider-supplied reset clock or wait duration when no unambiguous timezone was supplied."`
}

// Equal reports whether two optional session usage limits carry the same facts.
func (l *SessionUsageLimit) Equal(other *SessionUsageLimit) bool {
	if l == nil || other == nil {
		return l == other
	}
	if l.Reason != other.Reason || l.ResetText != other.ResetText {
		return false
	}
	if (l.ResetsAt == nil) != (other.ResetsAt == nil) {
		return false
	}
	return l.ResetsAt == nil || l.ResetsAt.Equal(*other.ResetsAt)
}

// SessionUsageLimitFromStopLimit converts a parsed usagelimit.StopLimit into
// the session read-model representation.
func SessionUsageLimitFromStopLimit(limit usagelimit.StopLimit) *SessionUsageLimit {
	if limit.Reason == "" {
		return nil
	}
	out := &SessionUsageLimit{
		Reason:    limit.Reason,
		ResetText: limit.ResetText,
	}
	if limit.ResetsAt != nil {
		t := limit.ResetsAt.UTC()
		out.ResetsAt = &t
	}
	return out
}

// FailedLatestTurn carries the latest non-queued failed Chat turn's error and
// limit timing facts for batch session list enrichment. HasQueuedAfter is true
// when a queued prompt is waiting behind that failed turn.
type FailedLatestTurn struct {
	ErrorMessage       string
	CompletedAt        *time.Time
	UsageLimitResetsAt *time.Time
	HasQueuedAfter     bool
}
