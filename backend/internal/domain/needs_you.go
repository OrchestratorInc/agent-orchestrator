package domain

import (
	"encoding/json"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/needsyou"
)

// NeedsYouKind is why a project's work waits for the user.
type NeedsYouKind string

// Needs-you kinds.
const (
	NeedsYouPermission NeedsYouKind = "permission"
	NeedsYouQuestion   NeedsYouKind = "question"
	NeedsYouReview     NeedsYouKind = "review"
	NeedsYouMerge      NeedsYouKind = "merge"
	NeedsYouFailed     NeedsYouKind = "failed"
	NeedsYouStuck      NeedsYouKind = "stuck"
)

// NeedsYouItem is one thing the user has to do for one of an orchestrator's workers. It is derived, never stored.
type NeedsYouItem struct {
	ID   string
	Kind NeedsYouKind
	// Title is one short line, empty when nothing says more than the kind. Text is all of it.
	Title string
	Text  string
	// More is how many further questions the card has.
	More        int
	SessionID   SessionID
	SessionName string
	// ActivityID is the chat item that shows a question or permission request.
	ActivityID string
	PRURL      string
	// Since is when it began to wait for the user, or zero when that is not known.
	Since time.Time
}

// ReportQuestionPrefix starts the request ID of a question Orchestrator asks the user about a worker's blocked report.
const ReportQuestionPrefix = "ao-ask-report-"

// OpenInteraction is an approval or question the chat of a running session waits on.
type OpenInteraction struct {
	SessionID SessionID
	ID        string
	// RequestID is what an answer names.
	RequestID string
	Kind      ActivityKind
	Summary   string
	Detail    json.RawMessage
	CreatedAt time.Time
}

// ReviewQuestionMetaKey marks a question's schema as asking whether to review pull requests.
const ReviewQuestionMetaKey = "ao/review"

// AsksForReview reports a question whether to review pull requests, which only the user answers.
func (i OpenInteraction) AsksForReview() bool {
	var detail struct {
		Schema struct {
			Meta map[string]json.RawMessage `json:"_meta"`
		} `json:"schema"`
	}
	return json.Unmarshal(i.Detail, &detail) == nil && detail.Schema.Meta[ReviewQuestionMetaKey] != nil
}

// SettledInteraction is when an approval or question that no longer waits opened and settled.
type SettledInteraction = needsyou.SettledInteraction

// FailedTurn is a session's latest chat turn, when it failed.
type FailedTurn struct {
	Error string
	At    time.Time
	// Resumes is set when Orchestrator continues it by itself once a usage limit resets.
	Resumes bool
}

// ChatEntry is a message in a chat, as far as telling what the user replied or reacted to needs it.
type ChatEntry = needsyou.ChatEntry

// ChatWork is what a worker's chat says about who its work is for.
type ChatWork = needsyou.ChatWork

// ChatWorkTurn is who a turn's messages are from.
type ChatWorkTurn = needsyou.ChatWorkTurn
