package domain

import (
	"encoding/json"
	"slices"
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
type SettledInteraction struct {
	CreatedAt time.Time
	SettledAt time.Time
}

// ChatWork is what a worker's chat says about who its work is for.
type ChatWork struct {
	// Turns are the turns that began, in order.
	Turns []ChatWorkTurn
	// UserWrote is when the user last wrote, or when that reached the worker if later. UserWaits is set while a message of theirs is queued.
	UserWrote time.Time
	UserWaits bool
	// LastWrote is the same for the user or an orchestrator.
	LastWrote time.Time
}

// ChatWorkTurn is who a turn's messages are from. A turn without any goes on with earlier work, as when a background command finishes.
type ChatWorkTurn struct {
	StartedAt    time.Time
	User         bool
	Orchestrator bool
	Automatic    bool
}

// ForOrchestrator reports whether what the worker did at a time was not for the user, who has not written to it since. It is
// false when nothing says so. A turn that goes on with earlier work is for whoever last asked for some.
func (w ChatWork) ForOrchestrator(at time.Time) bool {
	if w.UserWaits || w.UserWrote.After(at) {
		return false
	}
	current := true
	for _, turn := range slices.Backward(w.Turns) {
		if turn.StartedAt.After(at) {
			continue
		}
		if turn.User {
			return false
		}
		if turn.Orchestrator || (turn.Automatic && current) {
			return true
		}
		current = false
	}
	return false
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
