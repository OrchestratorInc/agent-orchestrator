package domain

import (
	"slices"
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
	// TargetKind is who the follow-up is about: a worker (the default) or the user.
	TargetKind FollowUpTargetKind
	// MatchEvent is the user event a user follow-up waits for.
	MatchEvent FollowUpEvent
	FireMode   FollowUpFireMode
	// RelatedRef names what a user follow-up is about: a notification, question or digest item.
	RelatedRef  string
	Attempts    int
	MaxAttempts int
	// MatchSource is what an event watch waits on: a worker's reports (the default) or external events.
	MatchSource FollowUpMatchSource
	// MatchKind lists the external change kinds an external watch waits for, comma-separated, or any.
	MatchKind string
	// MatchSubject is the item an external watch is about, such as github:owner/repo#412.
	MatchSubject string
	FiredEventID string
	// ClosedReason says why Orchestrator closed a watch on its own, such as "subject merged".
	ClosedReason string
}

// FollowUpMatchSource is what an event watch waits on.
type FollowUpMatchSource string

// Match sources.
const (
	FollowUpMatchWorkerReport FollowUpMatchSource = "worker_report"
	FollowUpMatchExternal     FollowUpMatchSource = "external"
)

// External reports a watch on external events.
func (f OrchestratorFollowUp) External() bool {
	return f.MatchSource == FollowUpMatchExternal
}

// ExternalKinds are the kinds an external watch waits for, without the connector prefix; nil means any.
func (f OrchestratorFollowUp) ExternalKinds() []string {
	if f.MatchKind == "" || f.MatchKind == ExternalMatchAny {
		return nil
	}
	var out []string
	for _, k := range strings.Split(f.MatchKind, ",") {
		if k = strings.TrimSpace(k); k != "" {
			out = append(out, k)
		}
	}
	return out
}

// MatchesExternal reports whether an open external watch fires for an event.
func (f OrchestratorFollowUp) MatchesExternal(e ExternalEvent) bool {
	if !f.External() || f.Status != FollowUpOpen || f.ProjectID != e.ProjectID || f.MatchSubject != e.Subject {
		return false
	}
	kinds := f.ExternalKinds()
	return kinds == nil || slices.Contains(kinds, e.Change())
}

// FollowUpTargetKind is who a follow-up is about.
type FollowUpTargetKind string

// Follow-up targets.
const (
	FollowUpTargetWorker FollowUpTargetKind = "worker"
	FollowUpTargetUser   FollowUpTargetKind = "user"
)

// FollowUpEvent is a user-side event a follow-up waits for.
type FollowUpEvent string

// User events.
const (
	FollowUpUserReplied      FollowUpEvent = "user_replied"
	FollowUpQuestionAnswered FollowUpEvent = "question_answered"
	FollowUpUserReturned     FollowUpEvent = "user_returned"
)

// ValidFollowUpEvent reports a user event a follow-up can wait for.
func ValidFollowUpEvent(e FollowUpEvent) bool {
	return e == FollowUpUserReplied || e == FollowUpQuestionAnswered || e == FollowUpUserReturned
}

// FollowUpFireMode is when a follow-up fires.
type FollowUpFireMode string

// Fire modes.
const (
	FollowUpOnEvent       FollowUpFireMode = "on_event"
	FollowUpAtTime        FollowUpFireMode = "at_time"
	FollowUpUnlessEventBy FollowUpFireMode = "unless_event_by"
)

// MaxFollowUpAttempts caps how often a user follow-up nudges.
const MaxFollowUpAttempts = 10

// ForUser reports a follow-up with the user rather than a worker.
func (f OrchestratorFollowUp) ForUser() bool {
	return f.TargetKind == FollowUpTargetUser
}

// WithDefaults fills the target kind, fire mode and attempt limit a follow-up has when they are not set.
func (f OrchestratorFollowUp) WithDefaults() OrchestratorFollowUp {
	if f.TargetKind == "" {
		f.TargetKind = FollowUpTargetWorker
	}
	if f.FireMode == "" {
		f.FireMode = FollowUpAtTime
		if f.Kind == FollowUpEventWatch {
			f.FireMode = FollowUpOnEvent
		}
	}
	if f.MaxAttempts == 0 {
		f.MaxAttempts = 1
	}
	if f.MatchSource == "" {
		f.MatchSource = FollowUpMatchWorkerReport
	}
	return f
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
	// FollowUpSatisfied closes a follow-up whose event happened before it had to fire.
	FollowUpSatisfied FollowUpStatus = "satisfied"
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
		utf8.RuneCountInString(f.Instruction) > MaxReportTextCharacters || f.MaxAttempts < 1 || f.MaxAttempts > MaxFollowUpAttempts {
		return ErrInvalidFollowUp
	}
	if f.ForUser() {
		return f.validateUser()
	}
	if f.TargetKind != FollowUpTargetWorker || f.MatchEvent != "" {
		return ErrInvalidFollowUp
	}
	if f.External() {
		return f.validateExternal()
	}
	if f.MatchSource != FollowUpMatchWorkerReport || f.MatchKind != "" || f.MatchSubject != "" {
		return ErrInvalidFollowUp
	}
	switch f.Kind {
	case FollowUpTimer:
		if f.DueAt.IsZero() || f.FireMode != FollowUpAtTime ||
			(f.MatchState != "" && (f.TargetSessionID == "" || !ValidFollowUpMatch(f.MatchState) || f.MatchState == FollowUpMatchAny || f.MatchState == string(ReportCheckpoint))) {
			return ErrInvalidFollowUp
		}
	case FollowUpEventWatch:
		if f.TargetSessionID == "" || f.FireMode != FollowUpOnEvent || !ValidFollowUpMatch(f.MatchState) || (f.Conditional() && f.DueAt.IsZero()) {
			return ErrInvalidFollowUp
		}
	default:
		return ErrInvalidFollowUp
	}
	return nil
}

func (f OrchestratorFollowUp) validateExternal() error {
	if _, _, ok := SplitExternalSubject(f.MatchSubject); !ok || f.Kind != FollowUpEventWatch || f.FireMode != FollowUpOnEvent || f.TargetSessionID != "" || f.MatchState != "" {
		return ErrInvalidFollowUp
	}
	if f.MatchKind != ExternalMatchAny && len(f.ExternalKinds()) == 0 {
		return ErrInvalidFollowUp
	}
	return nil
}

func (f OrchestratorFollowUp) validateUser() error {
	if f.MatchSource == FollowUpMatchExternal || f.MatchKind != "" || f.MatchSubject != "" {
		return ErrInvalidFollowUp
	}
	if f.TargetSessionID != "" || f.MatchState != "" || (f.MatchEvent != "" && !ValidFollowUpEvent(f.MatchEvent)) {
		return ErrInvalidFollowUp
	}
	switch {
	case f.Kind == FollowUpTimer && f.FireMode == FollowUpAtTime:
		if f.DueAt.IsZero() || f.MatchEvent != "" {
			return ErrInvalidFollowUp
		}
	case f.Kind == FollowUpTimer && f.FireMode == FollowUpUnlessEventBy:
		if f.DueAt.IsZero() || f.MatchEvent == "" {
			return ErrInvalidFollowUp
		}
	case f.Kind == FollowUpEventWatch && f.FireMode == FollowUpOnEvent:
		if !f.DueAt.IsZero() || f.MatchEvent == "" {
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

// TimerMatches reports whether a worker timer is satisfied early by a report: a done, or the state it names.
func (f OrchestratorFollowUp) TimerMatches(rec ReportRecord) bool {
	if f.Kind != FollowUpTimer || f.ForUser() || f.TargetSessionID == "" || f.TargetSessionID != rec.SessionID {
		return false
	}
	if f.MatchState == "" {
		return rec.State == ReportDone
	}
	return f.MatchState == string(ReportEventKind(rec.State))
}

// Matches reports whether an event watch fires for a report: a conditional
// watch only for a report that names it, any other watch for its state.
func (f OrchestratorFollowUp) Matches(rec ReportRecord) bool {
	if f.Conditional() {
		return rec.FollowUpID == f.ID
	}
	return f.MatchState == string(ReportEventKind(rec.State))
}
