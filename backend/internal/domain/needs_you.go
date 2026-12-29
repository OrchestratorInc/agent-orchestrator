package domain

import (
	"encoding/json"
	"time"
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

// NeedsYouItem is one thing the user has to do for an orchestrator or one of its workers. It is derived, never stored.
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
	// FromOrchestrator marks the orchestrator's own question or permission request, which its chat shows as ActivityID.
	FromOrchestrator bool
	ActivityID       string
	PRURL            string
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
	Sequence  int64
	CreatedAt time.Time
}

// SettledInteraction is when an approval or question that no longer waits opened and settled.
type SettledInteraction struct {
	CreatedAt time.Time
	SettledAt time.Time
}

// FailedTurn is a session's latest chat turn, when it failed.
type FailedTurn struct {
	Error string
	At    time.Time
	// Resumes is set when Orchestrator continues it by itself once a usage limit resets.
	Resumes bool
}

// ChatEntry is a message in a chat, as far as telling what the user replied or reacted to needs it.
type ChatEntry struct {
	ID string
	// TurnID is the turn that answers it. QueuedTurnID is the one it was sent in, when that joined another.
	TurnID       string
	QueuedTurnID string
	Running      bool
	// OffBranch is set for one that an edit or a branch switch took out of the chat.
	OffBranch bool
	Sequence  int64
	CreatedAt time.Time
	Author    ChatEntryAuthor
	// ClientID names one message of the user in every place it is stored.
	ClientID string
	// Links is an orchestrator's text when it may hold a link.
	Links string
	// Quotes are the messages a user's message replies or reacts to.
	Quotes []string
}

// ChatEntryAuthor is who a chat entry is from.
type ChatEntryAuthor string

// Chat entry authors. A told entry is one an orchestrator's wake left for the user; Orchestrator's own prompts are system.
const (
	ChatEntryUser   ChatEntryAuthor = "user"
	ChatEntryAgent  ChatEntryAuthor = "agent"
	ChatEntryTold   ChatEntryAuthor = "told"
	ChatEntrySystem ChatEntryAuthor = "system"
)
