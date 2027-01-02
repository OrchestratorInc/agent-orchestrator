package domain

import (
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// PRSubscriptionEvent names a PR change a watch can wait for.
type PRSubscriptionEvent string

// PR events a watch can fire with. PREventSuperseded is reported, never requested.
const (
	PREventCIPassed         PRSubscriptionEvent = "ci_passed"
	PREventCIFailed         PRSubscriptionEvent = "ci_failed"
	PREventCIFinished       PRSubscriptionEvent = "ci_finished"
	PREventApproved         PRSubscriptionEvent = "approved"
	PREventChangesRequested PRSubscriptionEvent = "changes_requested"
	PREventReviewComment    PRSubscriptionEvent = "review_comment"
	PREventMergeConflict    PRSubscriptionEvent = "merge_conflict"
	PREventReadyToMerge     PRSubscriptionEvent = "ready_to_merge"
	PREventNewCommits       PRSubscriptionEvent = "new_commits"
	PREventMerged           PRSubscriptionEvent = "merged"
	PREventClosed           PRSubscriptionEvent = "closed"
	PREventSuperseded       PRSubscriptionEvent = "superseded"
)

// PRSubscriptionStatus is where a watch is between creation and delivery.
type PRSubscriptionStatus string

// Watch statuses. A pending watch has a reserved delivery not yet acknowledged.
const (
	PRSubscriptionPending  PRSubscriptionStatus = "pending"
	PRSubscriptionActive   PRSubscriptionStatus = "active"
	PRSubscriptionFired    PRSubscriptionStatus = "fired"
	PRSubscriptionCanceled PRSubscriptionStatus = "canceled"
)

// Watch grace periods and limits.
const (
	PRSubscriptionNoChecksGrace = 2 * time.Minute
	PRSubscriptionReadyGrace    = 45 * time.Second
	// PRSubscriptionReviewTextGrace outlasts the observer's review interval, so a verdict and its review wake once.
	PRSubscriptionReviewTextGrace = 3 * time.Minute
	MaxPRSubscriptionNoteChars    = 1000
	MaxActivePRSubscriptions      = 25
)

// Errors returned when a watch cannot be stored.
var (
	ErrInvalidPRSubscription      = errors.New("invalid PR subscription")
	ErrPRSubscriptionLimitReached = errors.New("too many active PR subscriptions")
)

// AllPRSubscriptionEvents returns every event a caller may request.
func AllPRSubscriptionEvents() []PRSubscriptionEvent {
	return []PRSubscriptionEvent{
		PREventCIPassed,
		PREventCIFailed,
		PREventCIFinished,
		PREventApproved,
		PREventChangesRequested,
		PREventReviewComment,
		PREventMergeConflict,
		PREventReadyToMerge,
		PREventNewCommits,
		PREventMerged,
		PREventClosed,
	}
}

// ValidPRSubscriptionEvent reports whether a caller may request e.
func ValidPRSubscriptionEvent(e PRSubscriptionEvent) bool {
	switch e {
	case PREventCIPassed, PREventCIFailed, PREventCIFinished,
		PREventApproved, PREventChangesRequested, PREventReviewComment,
		PREventMergeConflict, PREventReadyToMerge, PREventNewCommits,
		PREventMerged, PREventClosed:
		return true
	}
	return false
}

// NormalizePRSubscriptionEvents cleans and deduplicates events, refusing an empty or unknown one.
func NormalizePRSubscriptionEvents(events []PRSubscriptionEvent) ([]PRSubscriptionEvent, error) {
	if len(events) == 0 {
		return nil, ErrInvalidPRSubscription
	}
	seen := make(map[PRSubscriptionEvent]bool, len(events))
	out := make([]PRSubscriptionEvent, 0, len(events))
	for _, raw := range events {
		e := PRSubscriptionEvent(strings.ToLower(strings.TrimSpace(string(raw))))
		if !ValidPRSubscriptionEvent(e) {
			return nil, ErrInvalidPRSubscription
		}
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	if len(out) == 0 {
		return nil, ErrInvalidPRSubscription
	}
	return out, nil
}

// PRSubscriptionBaseline is the PR state a watch compares new observations against.
type PRSubscriptionBaseline struct {
	HeadSHA                string    `json:"headSha,omitempty"`
	ExplicitHead           bool      `json:"explicitHead,omitempty"`
	SawExpectedHead        bool      `json:"sawExpectedHead,omitempty"`
	Draft                  bool      `json:"draft,omitempty"`
	InitialCI              CIState   `json:"initialCi,omitempty"`
	InitialCheckNames      []string  `json:"initialCheckNames,omitempty"`
	ReadyObservedAt        time.Time `json:"readyObservedAt,omitzero"`
	SawNonPassingCI        bool      `json:"sawNonPassingCi,omitempty"`
	NoChecksHead           string    `json:"noChecksHead,omitempty"`
	NoChecksAt             time.Time `json:"noChecksAt,omitzero"`
	ReviewIDs              []string  `json:"reviewIds,omitempty"`
	CommentIDs             []string  `json:"commentIds,omitempty"`
	ConversationCommentIDs []string  `json:"conversationCommentIds,omitempty"`
	// Known is what the session was already told before the watch began, once KnownRead is set. Reported is what the
	// watch's own delivery tells it.
	KnownRead bool     `json:"knownRead,omitempty"`
	Known     []string `json:"known,omitempty"`
	Reported  []string `json:"reported,omitempty"`
	// ReviewTextWaitAt is when changes were requested before the review itself was read.
	ReviewTextWaitAt time.Time `json:"reviewTextWaitAt,omitzero"`
}

// PRSubscription is a session's one-shot watch on a pull request.
type PRSubscription struct {
	ID           string
	SessionID    SessionID
	PRURL        string
	PRNumber     int
	Events       []PRSubscriptionEvent
	Note         string
	HeadSHA      string
	Baseline     PRSubscriptionBaseline
	Status       PRSubscriptionStatus
	FiredEvent   PRSubscriptionEvent
	FiredSummary string
	DeliveryID   string
	DeliveryHead string
	DeliveryCI   CIState
	CreatedAt    time.Time
	ClosedAt     time.Time
}

// WantsEvent reports whether the watch asked for e.
func (s PRSubscription) WantsEvent(e PRSubscriptionEvent) bool {
	return slices.Contains(s.Events, e)
}

// WaitsForReadyCI reports whether the watch waits for a CI result that draft PRs may not produce.
func (s PRSubscription) WaitsForReadyCI() bool {
	return s.WantsEvent(PREventCIPassed) || s.WantsEvent(PREventCIFinished) || s.WantsEvent(PREventReadyToMerge)
}

// Validate checks the watch's required fields and that ClosedAt matches its status.
func (s PRSubscription) Validate() error {
	if strings.TrimSpace(s.ID) == "" || s.SessionID == "" || strings.TrimSpace(s.PRURL) == "" {
		return ErrInvalidPRSubscription
	}
	if _, err := NormalizePRSubscriptionEvents(s.Events); err != nil {
		return err
	}
	if utf8.RuneCountInString(s.Note) > MaxPRSubscriptionNoteChars {
		return ErrInvalidPRSubscription
	}
	switch s.Status {
	case PRSubscriptionActive, PRSubscriptionPending:
		if !s.ClosedAt.IsZero() {
			return ErrInvalidPRSubscription
		}
	case PRSubscriptionFired, PRSubscriptionCanceled:
		if s.ClosedAt.IsZero() {
			return ErrInvalidPRSubscription
		}
	default:
		return ErrInvalidPRSubscription
	}
	return nil
}
