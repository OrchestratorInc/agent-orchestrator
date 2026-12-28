package chatflow

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type Message = ports.ChatUserMessage
type Content = ports.ChatContent
type TurnSettings = ports.ChatTurnSettings
type PermissionMode = ports.PermissionMode
type TurnRef = ports.ChatTurnRef
type ExcerptReference = ports.ChatExcerptReference
type SessionID = domain.SessionID
type ProjectID = domain.ProjectID
type Origin = domain.MessageOrigin
type Turn = domain.ConversationTurn
type QueuedTurn = domain.QueuedTurn
type StoredMessage = domain.ConversationMessage
type Activity = domain.ConversationActivity
type EditDelivery = domain.ConversationQueuedEditDelivery
type SteerDelivery = domain.ConversationSteerDelivery
type SteerRejectionKind = domain.ConversationSteerRejectionKind

type Scope struct {
	ConversationID string
	SessionID      SessionID
	ReviewID       string
	Generation     string
}

const (
	OriginHuman      = domain.MessageOriginHuman
	OriginAutomation = domain.MessageOriginAutomation
	OriginDaemon     = domain.MessageOriginDaemon
	OriginProvider   = domain.MessageOriginProvider
	TurnQueued       = domain.TurnStateQueued
	TurnRunning      = domain.TurnStateRunning
	TurnFailed       = domain.TurnStateFailed
	TurnCancelled    = domain.TurnStateCancelled
	TurnCompleted    = domain.TurnStateCompleted
	TurnInterrupted  = domain.TurnStateInterrupted
)

var (
	ErrNoQueuedTurn               = domain.ErrNoQueuedTurn
	ErrNoConversationTurn         = domain.ErrNoConversationTurn
	ErrClientMessageConflict      = domain.ErrClientMessageConflict
	ErrQueuedEditDeliveryConflict = domain.ErrQueuedEditDeliveryConflict
)
