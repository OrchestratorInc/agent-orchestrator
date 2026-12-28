package domain

import (
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type PRSubscriptionEvent string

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

type PRSubscriptionStatus string

const (
	PRSubscriptionPending  PRSubscriptionStatus = "pending"
	PRSubscriptionActive   PRSubscriptionStatus = "active"
	PRSubscriptionFired    PRSubscriptionStatus = "fired"
	PRSubscriptionCanceled PRSubscriptionStatus = "canceled"
)

const (
	PRSubscriptionNoChecksGrace = 2 * time.Minute
	PRSubscriptionReadyGrace    = 45 * time.Second
	MaxPRSubscriptionNoteChars  = 1000
	MaxActivePRSubscriptions    = 25
)

var (
	ErrInvalidPRSubscription      = errors.New("invalid PR subscription")
	ErrPRSubscriptionLimitReached = errors.New("too many active PR subscriptions")
)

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
}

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

func (s PRSubscription) WantsEvent(e PRSubscriptionEvent) bool {
	return slices.Contains(s.Events, e)
}

func (s PRSubscription) WaitsForReadyCI() bool {
	return s.WantsEvent(PREventCIPassed) || s.WantsEvent(PREventCIFinished) || s.WantsEvent(PREventReadyToMerge)
}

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
