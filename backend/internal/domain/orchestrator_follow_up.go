package domain

import (
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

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
	// TargetKind is who or what the follow-up is about: a worker (the default), the user or a PR.
	TargetKind FollowUpTargetKind
	// MatchEvent is the user event a user follow-up waits for, or the PR event of a PR watch.
	MatchEvent FollowUpEvent
	FireMode   FollowUpFireMode
	// RelatedRef names what a user follow-up is about (a notification, question or digest item), or the PR of a PR watch.
	RelatedRef  string
	Attempts    int
	MaxAttempts int
	// PRSeen is what a PR watch last saw of its PR, as the watcher stores it. Outcome is what happened when it matched.
	PRSeen  string
	Outcome string
	// CreatedTurnID is the orchestrator chat turn that set it up; FiredTurnID the turn its last firing was delivered into.
	CreatedTurnID string
	FiredTurnID   string
	RequestedBy   FollowUpRequester
}

// FollowUpRequester is whose idea a follow-up was. The user sees every one but the orchestrator's own.
type FollowUpRequester string

// Follow-up requesters. The empty value means it was not recorded.
const (
	FollowUpRequestedByUser         FollowUpRequester = "user"
	FollowUpRequestedByOrchestrator FollowUpRequester = "orchestrator"
)

// Valid reports a known requester, or none.
func (r FollowUpRequester) Valid() bool {
	return r == "" || r == FollowUpRequestedByUser || r == FollowUpRequestedByOrchestrator
}

// FollowUpTargetKind is who a follow-up is about.
type FollowUpTargetKind string

// Follow-up targets.
const (
	FollowUpTargetWorker FollowUpTargetKind = "worker"
	FollowUpTargetUser   FollowUpTargetKind = "user"
	FollowUpTargetPR     FollowUpTargetKind = "pr"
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

// NewFollowUpID returns an ID for a new follow-up.
func NewFollowUpID() string {
	return "fu_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
}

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
		utf8.RuneCountInString(f.Instruction) > MaxReportTextCharacters || f.MaxAttempts < 1 || f.MaxAttempts > MaxFollowUpAttempts || !f.RequestedBy.Valid() {
		return ErrInvalidFollowUp
	}
	if f.ForUser() {
		return f.validateUser()
	}
	if f.ForPR() {
		return f.validatePR()
	}
	if f.TargetKind != FollowUpTargetWorker || f.MatchEvent != "" {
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

func (f OrchestratorFollowUp) validateUser() error {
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
	case ReportCheckpoint, ReportNeedsInput, ReportStuck, ReportDone, ReportSilent, ReportBlocked:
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
	if rec.FollowUpID != "" {
		return rec.FollowUpID == f.ID && rec.State.AnswersFollowUp()
	}
	if f.MatchState == "" {
		return rec.State == ReportDone
	}
	return stateMatches(f.MatchState, rec.State)
}

// SilentStopNote distinguishes a stopped turn from an overdue wait.
const SilentStopNote = "Stopped mid-task without reporting"

// Matches reports whether an event watch fires for a report: a conditional
// watch only for a report that names it, any other watch for its state. A report
// that names a follow-up answers only that one.
func (f OrchestratorFollowUp) Matches(rec ReportRecord) bool {
	if f.Conditional() || rec.FollowUpID != "" {
		return rec.FollowUpID == f.ID && rec.State.AnswersFollowUp()
	}
	if rec.State == ReportSilent && f.MatchState == string(ReportDone) {
		return strings.HasPrefix(rec.Note, SilentStopNote)
	}
	return stateMatches(f.MatchState, rec.State)
}

// stateMatches reports a report state a watch or timer state matches. V2's blocked
// stands in for needs_input and stuck, so each matches the other.
func stateMatches(match string, state ReportState) bool {
	if match == string(ReportEventKind(state)) {
		return true
	}
	if match == string(ReportBlocked) {
		return state.Blocking()
	}
	return state == ReportBlocked && (match == string(ReportNeedsInput) || match == string(ReportStuck))
}

// Refusals of a PR watch.
var (
	ErrDuplicatePRWatch = errors.New("this project already watches the PR for that event")
	// ErrPRWatchInstructionLimit refuses to join a watch whose instruction would grow past MaxReportTextCharacters.
	ErrPRWatchInstructionLimit = errors.New("the PR watch's joined instruction is too long")
)
