package domain

import (
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// OrchestratorFollowUp is something a V2 orchestrator asked to be woken for later.
type OrchestratorFollowUp struct {
	ID              string
	ProjectID       ProjectID
	Kind            FollowUpKind
	TargetSessionID SessionID
	DueAt           time.Time
	// MatchState is the report kind an event watch waits for, or FollowUpMatchAny.
	MatchState         string
	Instruction        string
	Status             FollowUpStatus
	CreatedBySessionID SessionID
	CreatedAt          time.Time
	ClosedAt           time.Time
	FiredReportID      string
}

// FollowUpKind is how a follow-up fires.
type FollowUpKind string

// Follow-up kinds. FollowUpWorkerReminder is reserved and not built.
const (
	FollowUpTimer          FollowUpKind = "timer"
	FollowUpEventWatch     FollowUpKind = "event_watch"
	FollowUpWorkerReminder FollowUpKind = "worker_reminder"
)

// FollowUpStatus is where a follow-up is in its life.
type FollowUpStatus string

// Follow-up statuses.
const (
	FollowUpOpen     FollowUpStatus = "open"
	FollowUpFired    FollowUpStatus = "fired"
	FollowUpCanceled FollowUpStatus = "canceled"
	FollowUpTimedOut FollowUpStatus = "timed_out"
)

// DefaultWatchTimeout is how long a conditional watch waits for its worker to confirm.
const DefaultWatchTimeout = 2 * time.Hour

// FollowUpMatchAny makes an event watch match a report in any state.
const FollowUpMatchAny = "any"

// ErrInvalidFollowUp reports a follow-up that breaks its kind's rules.
var ErrInvalidFollowUp = errors.New("invalid follow-up")

// Validate checks a new follow-up.
func (f OrchestratorFollowUp) Validate() error {
	if f.ID == "" || f.ProjectID == "" || f.CreatedAt.IsZero() || strings.TrimSpace(f.Instruction) == "" ||
		utf8.RuneCountInString(f.Instruction) > MaxReportTextCharacters {
		return ErrInvalidFollowUp
	}
	switch f.Kind {
	case FollowUpTimer:
		if f.DueAt.IsZero() || f.MatchState != "" {
			return ErrInvalidFollowUp
		}
	case FollowUpEventWatch:
		if f.TargetSessionID == "" || !ValidFollowUpMatch(f.MatchState) || (f.Conditional() && f.DueAt.IsZero()) {
			return ErrInvalidFollowUp
		}
	default:
		return ErrInvalidFollowUp
	}
	return nil
}

// ValidFollowUpMatch reports a state an event watch can wait for.
func ValidFollowUpMatch(state string) bool {
	switch ReportState(state) {
	case ReportCheckpoint, ReportNeedsInput, ReportStuck, ReportDone, ReportSilent:
		return true
	}
	return state == FollowUpMatchAny
}

// Conditional reports an event watch whose text is a condition only its worker can confirm.
func (f OrchestratorFollowUp) Conditional() bool {
	return f.Kind == FollowUpEventWatch && (f.MatchState == string(ReportCheckpoint) || f.MatchState == FollowUpMatchAny)
}

// Matches reports whether an event watch fires for a report: a conditional
// watch only for a report that names it, any other watch for its state.
func (f OrchestratorFollowUp) Matches(rec ReportRecord) bool {
	if f.Conditional() {
		return rec.FollowUpID == f.ID
	}
	return f.MatchState == string(ReportEventKind(rec.State))
}
