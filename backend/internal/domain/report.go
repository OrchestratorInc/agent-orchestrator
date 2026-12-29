package domain

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const reportDeliveryPrefix = `<ao-report-delivery id="`

// WrapReportDelivery marks an AO-authored report batch so provider prompt
// hooks can correlate semantic acceptance with its durable delivery identity.
func WrapReportDelivery(id, message string) string {
	return fmt.Sprintf("%s%s\">\n%s\n</ao-report-delivery>", reportDeliveryPrefix, id, message)
}

// ReportDeliveryID returns the durable identity from an AO report envelope.
// Delivery ids are generated internally and deliberately restricted so a
// malformed prompt cannot manufacture markup or an unbounded correlation key.
func ReportDeliveryID(message string) (string, bool) {
	return deliveryID(message, reportDeliveryPrefix)
}

func deliveryID(message, prefix string) (string, bool) {
	message = strings.TrimSpace(message)
	if !strings.HasPrefix(message, prefix) {
		return "", false
	}
	rest := strings.TrimPrefix(message, prefix)
	end := strings.Index(rest, `">`)
	if end <= 0 || end > 128 {
		return "", false
	}
	id := rest[:end]
	for _, r := range id {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') &&
			(r < '0' || r > '9') && r != ':' && r != '-' && r != '_' {
			return "", false
		}
	}
	return id, true
}

const (
	// MaxReportTextCharacters is the hard limit for free-form messages and structured notes.
	MaxReportTextCharacters = 1000
	// MaxReportNoteCharacters is what a stored note holds: a subagent's result, which AO writes itself.
	MaxReportNoteCharacters = 4000
	// MinReportWaitingFor is the shortest ao report --waiting --for.
	MinReportWaitingFor = time.Minute
	// MaxReportWaitingFor is the longest ao report --waiting --for.
	MaxReportWaitingFor = 24 * time.Hour
	// ReportBatchFallback is the fixed informational-report fallback deadline.
	ReportBatchFallback = time.Hour
	// ReportSettlementWindow is the upper bound a done report waits for other
	// workers of its project before its batch is delivered.
	ReportSettlementWindow = 5 * time.Minute
	// ReportEarlyFlushDebounce delays an early done-batch flush after the
	// newest done report or worker stop, so completions within seconds of each
	// other still land in one batch.
	ReportEarlyFlushDebounce = 15 * time.Second
	// SubagentFlushDebounce is the same for subagents' results, which AO files once each has settled.
	SubagentFlushDebounce = 2 * time.Second
	// WakeGatherWindow is how long a V2 wake nobody asked for waits, so events landing together go out as one.
	WakeGatherWindow = 20 * time.Second
)

// ReportClaims are what a session's reports say about its task now: the
// newest claim, and the newest question or stuck report (Hold), which a later
// checkpoint may only restate. Either is zero when there is none. Answered
// says a person or another session has messaged the session since Hold; AO's
// own nudges and follow-ups do not count.
type ReportClaims struct {
	Latest   ReportRecord
	Hold     ReportRecord
	Answered bool
}

// ReportState is an optional worker-originated coordination claim.
type ReportState string

// Supported report states.
const (
	ReportCheckpoint ReportState = "checkpoint"
	ReportNeedsInput ReportState = "needs_input"
	ReportStuck      ReportState = "stuck"
	ReportDone       ReportState = "done"
	// ReportWaiting says the worker's quiet spell is expected, such as CI running.
	// Its SettlementDeadline, when set, is when the wait was expected to end (ao report --waiting --for).
	ReportWaiting ReportState = "waiting"
	// ReportBlocked is Orchestrator V2's one state for a worker that has a question or cannot proceed.
	// It replaces needs_input and stuck in V2.
	ReportBlocked ReportState = "blocked"
	// ReportSilent is written by Orchestrator, never a worker: the worker's turn
	// ended mid-task without a report.
	ReportSilent ReportState = "silent"
)

// ReportAudience is who a question or stuck report asks.
type ReportAudience string

// Report audiences. A report with none asks the user, as every report did
// before audiences.
const (
	ReportForUser         ReportAudience = "user"
	ReportForOrchestrator ReportAudience = "orchestrator"
)

// Valid reports whether s is a state a worker can report.
func (s ReportState) Valid() bool {
	switch s {
	case ReportCheckpoint, ReportNeedsInput, ReportStuck, ReportDone, ReportWaiting, ReportBlocked:
		return true
	default:
		return false
	}
}

// ReportReasonGather is the filter reason of a V2 report that wakes after the gather window.
const ReportReasonGather = "wakes after the gather window"

// Blocking reports whether s says the worker has a question or cannot proceed: V2's blocked, or V1's needs_input and stuck.
func (s ReportState) Blocking() bool {
	return s == ReportBlocked || s == ReportNeedsInput || s == ReportStuck
}

// AnswersFollowUp reports a state whose report, naming a follow-up with --follow-up, closes it:
// done or blocked (and V1's checkpoint, needs_input and stuck). A waiting report is not an answer.
func (s ReportState) AnswersFollowUp() bool {
	switch s {
	case ReportDone, ReportBlocked, ReportCheckpoint, ReportNeedsInput, ReportStuck:
		return true
	}
	return false
}

// ReportOutputKind identifies a durable output reference attached to a report.
type ReportOutputKind string

// Supported report output kinds.
const (
	ReportOutputArtifact   ReportOutputKind = "artifact"
	ReportOutputPRCreated  ReportOutputKind = "pr_created"
	ReportOutputPRReviewed ReportOutputKind = "pr_reviewed"
)

// Valid reports whether k is a supported output kind.
func (k ReportOutputKind) Valid() bool {
	switch k {
	case ReportOutputArtifact, ReportOutputPRCreated, ReportOutputPRReviewed:
		return true
	default:
		return false
	}
}

// ReportOutput is an ordered reference to work produced by a worker.
type ReportOutput struct {
	Kind      ReportOutputKind
	Reference string
	Label     string
}

// ReportDeliveryState is the durable outbox lifecycle of a report.
type ReportDeliveryState string

// Report delivery states.
const (
	ReportPending      ReportDeliveryState = "pending"
	ReportClaimed      ReportDeliveryState = "claimed"
	ReportAcknowledged ReportDeliveryState = "acknowledged"
	ReportFailed       ReportDeliveryState = "failed"
	ReportAbandoned    ReportDeliveryState = "abandoned"
)

// ReportRecord is the durable report and outbox persistence shape. State and
// outputs are independent, and neither changes authoritative session state.
type ReportRecord struct {
	ID        string
	SessionID SessionID
	ProjectID ProjectID
	// SessionDisplayName is resolved at delivery time for presentation. It is
	// intentionally not persisted with the durable report row.
	SessionDisplayName string
	// SessionHidden marks, at delivery time, a report from a hidden routine worker. Not persisted.
	SessionHidden bool
	// RoutineResult is, at delivery time, the text of a hidden routine worker's reported artifacts. Not persisted.
	RoutineResult      string
	State              ReportState
	Note               string
	Message            string
	Outputs            []ReportOutput
	CreatedAt          time.Time
	DeliveryState      ReportDeliveryState
	AvailableAt        time.Time
	SettlementDeadline time.Time
	RepeatCount        int64
	ClaimToken         string
	ClaimedAt          time.Time
	DeliveryAttempts   int64
	AcknowledgedAt     time.Time
	LastError          string
	DeliveryBatchID    string
	TargetSessionID    SessionID
	DeliveredTurnID    string
	// FromSubagent is resolved at delivery time and not persisted.
	FromSubagent bool
	// Audience is who a question or stuck report asks, and AudienceSessionID
	// the session asked: the report's recipient, the worker's parent or the
	// project's orchestrator. EscalatedAt is when that session handed the
	// question on to the user.
	Audience          ReportAudience
	AudienceSessionID SessionID
	EscalatedAt       time.Time
	// FilterDecision is empty until the V2 wake filter decides.
	FilterDecision ReportFilterDecision
	FilterReason   string
	// FollowUpID is the conditional watch this report answers, sent with ao report --follow-up.
	FollowUpID string
	// WakeKey is the V2 wake that delivered the report.
	WakeKey string
}

// WaitingUntil is when a waiting report expected its wait to end, or zero when it named no duration.
func (r ReportRecord) WaitingUntil() time.Time {
	if r.State != ReportWaiting {
		return time.Time{}
	}
	return r.SettlementDeadline
}

// SubagentOutcome is one of a subagent's turns and the last thing it said in it.
type SubagentOutcome struct {
	TurnID       string
	State        TurnState
	ErrorMessage string
	FinalMessage string
	// FromUser is a turn that a person or a script asked for, not an agent.
	FromUser bool
}

// PendingInteraction is an approval or a question a chat waits on.
type PendingInteraction struct {
	ID      string
	Kind    ActivityKind
	Summary string
	Detail  json.RawMessage
}

// ReportFilterDecision is what the V2 wake filter did with a report.
type ReportFilterDecision string

// Filter decisions.
const (
	ReportFilterWake      ReportFilterDecision = "wake"
	ReportFilterRideAlong ReportFilterDecision = "ride_along"
	ReportFilterHold      ReportFilterDecision = "hold"
)

// ReportReasonUserStarted is why a report of a worker the user started themselves rides along
// on the orchestrator's next turn without waking it or reaching the user's digest.
const ReportReasonUserStarted = "the user started this task; rides along on the next turn"

// ReportReasonUserAsked is the same for a blocked report about what the user asked an orchestrator's worker themselves.
const ReportReasonUserAsked = "the user asked the worker for this themselves; rides along on the next turn"

// UserKnows reports a report that is between the user and its worker, so the orchestrator gets it as context only.
func (r ReportRecord) UserKnows() bool {
	return r.FilterReason == ReportReasonUserStarted || r.FilterReason == ReportReasonUserAsked
}

// ReportLane is the queue a report waits in.
type ReportLane struct {
	ProjectID ProjectID
	Target    SessionID
}

// Lane returns the report's queue.
func (r ReportRecord) Lane() ReportLane {
	return ReportLane{ProjectID: r.ProjectID, Target: r.TargetSessionID}
}

// ErrInvalidReport reports an invalid report or delivery transition input.
var ErrInvalidReport = errors.New("invalid report")

// Validate checks content, ownership, output, and delivery-state invariants.
func (r ReportRecord) Validate() error {
	if r.ID == "" || r.SessionID == "" || (r.ProjectID == "" && r.TargetSessionID == "") || r.CreatedAt.IsZero() || r.AvailableAt.IsZero() || r.RepeatCount < 1 {
		return ErrInvalidReport
	}
	contentState := r.State
	if contentState == ReportSilent {
		contentState = ReportCheckpoint
	}
	if err := validateReportContent(contentState, r.Note, r.Message, r.Outputs, MaxReportNoteCharacters); err != nil {
		return err
	}
	if r.State == ReportDone {
		if r.SettlementDeadline.IsZero() {
			return ErrInvalidReport
		}
	} else if !r.SettlementDeadline.IsZero() && r.State != ReportWaiting {
		return ErrInvalidReport
	}
	switch r.DeliveryState {
	case ReportPending:
		if r.ClaimToken != "" || !r.ClaimedAt.IsZero() || !r.AcknowledgedAt.IsZero() {
			return ErrInvalidReport
		}
	case ReportClaimed:
		if r.ClaimToken == "" || r.ClaimedAt.IsZero() || !r.AcknowledgedAt.IsZero() {
			return ErrInvalidReport
		}
	case ReportAcknowledged:
		if r.ClaimToken == "" || r.ClaimedAt.IsZero() || r.AcknowledgedAt.IsZero() {
			return ErrInvalidReport
		}
	case ReportFailed, ReportAbandoned:
		if r.ClaimToken != "" || !r.ClaimedAt.IsZero() || !r.AcknowledgedAt.IsZero() {
			return ErrInvalidReport
		}
	default:
		return ErrInvalidReport
	}
	if r.DeliveryAttempts < 0 {
		return ErrInvalidReport
	}
	return nil
}

// ValidateReportContent checks the authoritative report payload contract.
func ValidateReportContent(state ReportState, note, message string, outputs []ReportOutput) error {
	return validateReportContent(state, note, message, outputs, MaxReportTextCharacters)
}

// ValidateRoutineReportContent checks a routine worker's report, whose done note carries its whole result.
func ValidateRoutineReportContent(state ReportState, note, message string, outputs []ReportOutput) error {
	if state != ReportDone {
		return ValidateReportContent(state, note, message, outputs)
	}
	return validateReportContent(state, note, message, outputs, MaxReportNoteCharacters)
}

func validateReportContent(state ReportState, note, message string, outputs []ReportOutput, maxNote int) error {
	if message != "" {
		if state != "" || note != "" || len(outputs) != 0 || strings.TrimSpace(message) == "" || utf8.RuneCountInString(message) > MaxReportTextCharacters {
			return ErrInvalidReport
		}
		return nil
	}
	if state == "" {
		if note != "" || len(outputs) == 0 {
			return ErrInvalidReport
		}
	} else if !state.Valid() || strings.TrimSpace(note) == "" || utf8.RuneCountInString(note) > maxNote {
		return ErrInvalidReport
	}
	for _, output := range outputs {
		if !output.Kind.Valid() || strings.TrimSpace(output.Reference) == "" {
			return ErrInvalidReport
		}
		if output.Kind == ReportOutputPRCreated || output.Kind == ReportOutputPRReviewed {
			if _, err := ParseChangeRequestURL(output.Reference); err != nil {
				return ErrInvalidReport
			}
		}
	}
	return nil
}

// WrapSessionDelivery preserves AO session-origin direction as coordination in
// terminal prompt hooks, without labeling it as a human prompt or worker report.
func WrapSessionDelivery(id, message string) string {
	return fmt.Sprintf("<ao-session-delivery id=%q>\n%s\n</ao-session-delivery>", id, message)
}

// CoordinationDeliveryID recognizes both durable reports and session sends.
func CoordinationDeliveryID(message string) (string, bool) {
	if id, ok := ReportDeliveryID(message); ok {
		return id, true
	}
	return deliveryID(message, `<ao-session-delivery id="`)
}

// IsCoordinationMessage reports a prompt AO wrote itself: a delivery, a handoff
// request, or a continuation kickoff. A report envelope followed by human text
// is not coordination. These stay in provider history but aren't
// the user's latest instruction.
func IsCoordinationMessage(message string) bool {
	message = strings.TrimSpace(message)
	if _, report := ReportDeliveryID(message); report {
		// A report envelope may share a prompt with a human instruction; only
		// the bare envelope is coordination.
		return strings.HasSuffix(message, "</ao-report-delivery>")
	}
	_, delivery := CoordinationDeliveryID(message)
	return delivery || strings.HasPrefix(message, "<ao-handoff-request") ||
		strings.HasPrefix(message, "AO transferred the previous agent's context in hidden system instructions.")
}
