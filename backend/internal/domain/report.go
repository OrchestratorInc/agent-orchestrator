package domain

import (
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
	// ReportBatchFallback is the fixed informational-report fallback deadline.
	ReportBatchFallback = time.Hour
	// ReportSettlementWindow is the upper bound a done report waits for other
	// workers of its recipient before its batch is delivered.
	ReportSettlementWindow = 5 * time.Minute
	// ReportEarlyFlushDebounce delays an early done-batch flush after the
	// newest done report or worker stop, so completions within seconds of each
	// other still land in one batch.
	ReportEarlyFlushDebounce = 15 * time.Second
)

// ReportState is an optional worker-originated coordination claim.
type ReportState string

// Supported report states.
const (
	ReportCheckpoint ReportState = "checkpoint"
	ReportNeedsInput ReportState = "needs_input"
	ReportStuck      ReportState = "stuck"
	ReportDone       ReportState = "done"
)

// Valid reports whether s is a supported structured state.
func (s ReportState) Valid() bool {
	switch s {
	case ReportCheckpoint, ReportNeedsInput, ReportStuck, ReportDone:
		return true
	default:
		return false
	}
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

// ReportRecipient names who receives a worker's reports: a project's
// orchestrator or a bot's home session. Report scheduling, batching and
// delivery key everything by it and never look inside; only the inbox that
// owns a recipient kind resolves where its batches go.
type ReportRecipient string

// Report recipient kinds.
const (
	ReportRecipientProject = "project"
	ReportRecipientBot     = "bot"
)

// ProjectReportRecipient is the recipient for a project's workers.
func ProjectReportRecipient(id ProjectID) ReportRecipient {
	return reportRecipient(ReportRecipientProject, string(id))
}

// BotReportRecipient is the recipient for a bot's workers.
func BotReportRecipient(id BotID) ReportRecipient {
	return reportRecipient(ReportRecipientBot, string(id))
}

func reportRecipient(kind, id string) ReportRecipient {
	if id == "" {
		return ""
	}
	return ReportRecipient(kind + ":" + id)
}

// Kind returns the recipient kind, or "" for a malformed recipient.
func (r ReportRecipient) Kind() string {
	kind, _, ok := r.split()
	if !ok {
		return ""
	}
	return kind
}

// ID returns the id within the recipient's kind, or "" when malformed.
func (r ReportRecipient) ID() string {
	_, id, ok := r.split()
	if !ok {
		return ""
	}
	return id
}

// Project returns the project a project recipient names.
func (r ReportRecipient) Project() (ProjectID, bool) {
	kind, id, ok := r.split()
	if !ok || kind != ReportRecipientProject {
		return "", false
	}
	return ProjectID(id), true
}

// Bot returns the bot a bot recipient names.
func (r ReportRecipient) Bot() (BotID, bool) {
	kind, id, ok := r.split()
	if !ok || kind != ReportRecipientBot {
		return "", false
	}
	return BotID(id), true
}

// Valid reports whether r names a known recipient kind and a non-empty id.
func (r ReportRecipient) Valid() bool {
	_, _, ok := r.split()
	return ok
}

func (r ReportRecipient) split() (string, string, bool) {
	kind, id, found := strings.Cut(string(r), ":")
	if !found || id == "" || (kind != ReportRecipientProject && kind != ReportRecipientBot) {
		return "", "", false
	}
	return kind, id, true
}

// ReportRecipientOf returns who receives a worker session's reports. A bot's
// worker reports to its bot, whatever else the session carries; any other
// worker reports to its project. A session with neither has no recipient.
func ReportRecipientOf(s SessionRecord) (ReportRecipient, bool) {
	if s.BotID != "" {
		return BotReportRecipient(s.BotID), true
	}
	if s.ProjectID != "" {
		return ProjectReportRecipient(s.ProjectID), true
	}
	return "", false
}

// ReportRecord is the durable report and outbox persistence shape. State and
// outputs are independent, and neither changes authoritative session state.
type ReportRecord struct {
	ID        string
	SessionID SessionID
	// Recipient is who the report is delivered to. It is fixed when the
	// report is created, from the worker session.
	Recipient ReportRecipient
	// SessionDisplayName is resolved at delivery time for presentation. It is
	// intentionally not persisted with the durable report row.
	SessionDisplayName string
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
}

// ErrInvalidReport reports an invalid report or delivery transition input.
var ErrInvalidReport = errors.New("invalid report")

// Validate checks content, ownership, output, and delivery-state invariants.
func (r ReportRecord) Validate() error {
	if r.ID == "" || r.SessionID == "" || !r.Recipient.Valid() || r.CreatedAt.IsZero() || r.AvailableAt.IsZero() || r.RepeatCount < 1 {
		return ErrInvalidReport
	}
	if err := ValidateReportContent(r.State, r.Note, r.Message, r.Outputs); err != nil {
		return err
	}
	if r.State == ReportDone {
		if r.SettlementDeadline.IsZero() {
			return ErrInvalidReport
		}
	} else if !r.SettlementDeadline.IsZero() {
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
	} else if !state.Valid() || strings.TrimSpace(note) == "" || utf8.RuneCountInString(note) > MaxReportTextCharacters {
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
