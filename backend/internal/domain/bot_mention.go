package domain

import (
	"cmp"
	"strings"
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

// BotMention is one orchestrator mentioned in one message.
type BotMention struct {
	OriginSessionID SessionID
	OriginProjectID ProjectID
	ClientMessageID string
	OriginName      string
	TargetProjectID ProjectID
	TargetSessionID SessionID
	TargetName      string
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
)

// BotReply is a mentioned orchestrator's answer as the chat that mentioned it shows it.
type BotReply struct {
	Name      string         `json:"name"`
	ProjectID ProjectID      `json:"projectId"`
	SessionID SessionID      `json:"sessionId"`
	Status    BotReplyStatus `json:"status"`
	Text      string         `json:"text"`
}

// OrchestratorName is the name the user knows a project's orchestrator by.
func (r ProjectRecord) OrchestratorName() string {
	name := ""
	if r.Config.Identity != nil {
		name = r.Config.Identity.Name
	}
	return cmp.Or(name, strings.TrimSpace(r.DisplayName), r.ID)
}
