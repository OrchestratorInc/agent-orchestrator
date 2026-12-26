package domain

import (
	"time"
)

// BotMentionState is where a shared message stands with the orchestrator it mentioned.
type BotMentionState string

// The states a mention moves through.
const (
	BotMentionPending BotMentionState = "pending"
	BotMentionReplied BotMentionState = "replied"
	BotMentionFailed  BotMentionState = "failed"
)

// BotMentionClientIDPrefix starts the client message id of a message the user shared from another orchestrator's chat.
const BotMentionClientIDPrefix = "bot-mention:"

// BotMention is one orchestrator mentioned in one message.
type BotMention struct {
	OriginSessionID SessionID
	OriginProjectID ProjectID
	ClientMessageID string
	OriginName      string
	TargetProjectID ProjectID
	TargetSessionID SessionID
	TargetName      string
	State           BotMentionState
	NeedsInputTold  bool
	Reply           string
	CreatedAt       time.Time
}

// BotReplyStatus is what a chat hears about an orchestrator it mentioned.
type BotReplyStatus string

// The statuses a chat shows.
const (
	BotReplyAnswered   BotReplyStatus = "answered"
	BotReplyFailed     BotReplyStatus = "failed"
	BotReplyNeedsInput BotReplyStatus = "needs_input"
	BotReplyWorking    BotReplyStatus = "working"
)

// BotReplyReason says why a shared message may not have reached the orchestrator.
type BotReplyReason string

// The delivery failures a chat words differently from an unanswered mention.
const (
	BotReplyNotDelivered BotReplyReason = "not_delivered"
	BotReplyUnconfirmed  BotReplyReason = "unconfirmed"
)

// BotReply is what a chat shows about one orchestrator it mentioned.
type BotReply struct {
	Name      string         `json:"name"`
	ProjectID ProjectID      `json:"projectId"`
	SessionID SessionID      `json:"sessionId"`
	Status    BotReplyStatus `json:"status"`
	Text      string         `json:"text"`
	// Mention ties the notices of one mention together: a final one replaces the others.
	Mention string         `json:"mention"`
	Reason  BotReplyReason `json:"reason,omitempty"`
}
