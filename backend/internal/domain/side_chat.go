package domain

import (
	"encoding/json"
	"time"
)

// SideConversation is one /btw provider conversation. Its provider host and
// transcript are independent of the main conversation.
type SideConversation struct {
	PolicyVersion      int             `json:"-"`
	BoundaryTurnID     string          `json:"-"`
	BoundaryState      string          `json:"-"`
	HasWork            bool            `json:"hasWork"`
	ID                 string          `json:"id"`
	SessionID          SessionID       `json:"sessionId"`
	SourceProviderID   string          `json:"-"`
	MainConversationID string          `json:"mainConversationId"`
	ForceNew           bool            `json:"-"`
	LaunchConfig       json.RawMessage `json:"-"`
	ManualLabel        bool            `json:"manualLabel,omitempty"`
	CreateKey          string          `json:"-"`
	ProviderHostID     string          `json:"-"`
	ProviderForkID     string          `json:"-"`
	AnchorTurnID       string          `json:"anchorTurnId,omitempty"`
	ContextMode        string          `json:"contextMode"`
	NativeAnchorID     string          `json:"-"`
	SourceMessageID    string          `json:"sourceMessageId,omitempty"`
	SourceRevision     int64           `json:"sourceRevision,omitempty"`
	SelectedText       string          `json:"selectedText,omitempty"`
	SeedHistory        string          `json:"-"`
	Harness            AgentHarness    `json:"-"`
	Model              string          `json:"model,omitempty"`
	Effort             string          `json:"effort,omitempty"`
	Generation         string          `json:"-"`
	Label              string          `json:"label"`
	State              string          `json:"state"`
	OpeningTurnID      string          `json:"openingTurnId,omitempty"`
	OpeningStartedAt   *time.Time      `json:"openingStartedAt,omitempty"`
	ErrorMessage       string          `json:"errorMessage,omitempty"`
	RecreateRequired   bool            `json:"recreateRequired,omitempty"`
	CreatedAt          time.Time       `json:"createdAt"`
	UpdatedAt          time.Time       `json:"updatedAt"`
	ClosedAt           *time.Time      `json:"-"`
}

// SideTurn records one question and its execution state in a side conversation.
type SideTurn struct {
	ID               string          `json:"id"`
	SideID           string          `json:"sideId"`
	ClientMessageID  string          `json:"clientMessageId"`
	Text             string          `json:"text"`
	Content          []SideContent   `json:"-"`
	References       []SideReference `json:"references,omitempty"`
	SelectionText    string          `json:"selectionText,omitempty"`
	ReferenceContext string          `json:"referenceContext,omitempty"`
	DispatchAttempt  int             `json:"-"`
	Model            string          `json:"-"`
	Effort           string          `json:"-"`
	SettingsFrozen   bool            `json:"-"`
	ProviderTurnID   string          `json:"-"`
	RetryOfTurnID    string          `json:"retryOfTurnId,omitempty"`
	State            string          `json:"state"`
	ErrorMessage     string          `json:"errorMessage,omitempty"`
	CreatedAt        time.Time       `json:"createdAt"`
	StartedAt        *time.Time      `json:"startedAt,omitempty"`
	CompletedAt      *time.Time      `json:"completedAt,omitempty"`
}

// SideReference carries a captured snapshot or legacy server-verified context.
type SideReference struct {
	ID             string               `json:"id,omitempty"`
	Order          int64                `json:"order,omitempty"`
	Snapshot       *ChatExcerptSnapshot `json:"snapshot,omitempty"`
	ConversationID string               `json:"conversationId"`
	MessageID      string               `json:"messageId"`
	Revision       int64                `json:"revision"`
	Selection      string               `json:"selection"`
	Comment        string               `json:"comment,omitempty"`
	SourceRole     string               `json:"sourceRole"`
	Context        string               `json:"-"`
}

// SideContent records structured input attached to a side turn.
type SideContent struct {
	Type     string `json:"type"`
	MIMEType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
	URI      string `json:"uri,omitempty"`
	Name     string `json:"name,omitempty"`
	Text     string `json:"text,omitempty"`
}

// SideMessage records a visible message produced in a side conversation.
type SideMessage struct {
	ID             string    `json:"id"`
	SideID         string    `json:"sideId"`
	TurnID         string    `json:"turnId"`
	ProviderItemID string    `json:"-"`
	Role           string    `json:"role"`
	Text           string    `json:"text"`
	Sequence       int64     `json:"sequence"`
	Revision       int64     `json:"revision"`
	Streaming      bool      `json:"streaming"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

// SideSnapshot contains a page of side turns and their visible messages.
type SideSnapshot struct {
	Side       SideConversation `json:"side"`
	Turns      []SideTurn       `json:"turns"`
	Messages   []SideMessage    `json:"messages"`
	Activities []SideActivity   `json:"activities"`
	HasMore    bool             `json:"hasMore"`
}

// SideDecision describes an available response to a side approval request.
type SideDecision struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Raw   []byte `json:"-"`
}

// SideActivity records a side turn activity such as a command or approval.
type SideActivity struct {
	ID             string          `json:"id"`
	SideID         string          `json:"sideId"`
	TurnID         string          `json:"turnId"`
	ProviderItemID string          `json:"-"`
	Kind           string          `json:"kind"`
	Status         string          `json:"status"`
	Summary        string          `json:"summary"`
	Text           string          `json:"text,omitempty"`
	Detail         json.RawMessage `json:"detail,omitempty"`
	RequestID      string          `json:"requestId,omitempty"`
	Decisions      []SideDecision  `json:"decisions,omitempty"`
	Input          *SideInput      `json:"input,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
}

// SideInput describes input requested by a side provider.
type SideInput struct {
	Mode    string         `json:"mode"`
	Message string         `json:"message"`
	URL     string         `json:"url,omitempty"`
	Schema  map[string]any `json:"schema,omitempty"`
}

// SideChatRecord is the saved form of a side conversation.
type SideChatRecord struct {
	ID        string
	SessionID SessionID
	Closed    bool
	HasWork   bool
	Body      []byte
}

// SideChatItemKind names what a saved side chat item holds.
type SideChatItemKind string

// The kinds of saved side chat items.
const (
	SideChatItemTurn     SideChatItemKind = "turn"
	SideChatItemMessage  SideChatItemKind = "message"
	SideChatItemActivity SideChatItemKind = "activity"
	SideChatItemDraft    SideChatItemKind = "draft"
)

// SideChatItem is one saved part of a side transcript, or its unsent draft.
type SideChatItem struct {
	Kind     SideChatItemKind
	ID       string
	Position int64
	State    string
	Body     []byte
}
