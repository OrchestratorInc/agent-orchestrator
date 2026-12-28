package chatflow

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Message is the existing desktop chat type.
type Message = ports.ChatUserMessage

// Content is the existing desktop chat type.
type Content = ports.ChatContent

// TurnSettings is the existing desktop chat type.
type TurnSettings = ports.ChatTurnSettings

// PermissionMode is the existing desktop chat type.
type PermissionMode = ports.PermissionMode

// TurnRef is the existing desktop chat type.
type TurnRef = ports.ChatTurnRef

// ExcerptReference is the existing desktop chat type.
type ExcerptReference = ports.ChatExcerptReference

// SessionID is the existing desktop chat type.
type SessionID = domain.SessionID

// ProjectID is the existing desktop chat type.
type ProjectID = domain.ProjectID

// Origin is the existing desktop chat type.
type Origin = domain.MessageOrigin

// Turn is the existing desktop chat type.
type Turn = domain.ConversationTurn

// QueuedTurn is the existing desktop chat type.
type QueuedTurn = domain.QueuedTurn

// StoredMessage is the existing desktop chat type.
type StoredMessage = domain.ConversationMessage

// Activity is the existing desktop chat type.
type Activity = domain.ConversationActivity

// EditDelivery is the existing desktop chat type.
type EditDelivery = domain.ConversationQueuedEditDelivery

// SteerDelivery is the existing desktop chat type.
type SteerDelivery = domain.ConversationSteerDelivery

// SteerRejectionKind is the existing desktop chat type.
type SteerRejectionKind = domain.ConversationSteerRejectionKind

// Scope identifies the conversation and its current writer.
type Scope struct {
	ConversationID string
	SessionID      SessionID
	ReviewID       string
	Generation     string
}

// Desktop chat values retain their existing identities.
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

// Desktop chat values retain their existing identities.
var (
	ErrNoQueuedTurn               = domain.ErrNoQueuedTurn
	ErrNoConversationTurn         = domain.ErrNoConversationTurn
	ErrClientMessageConflict      = domain.ErrClientMessageConflict
	ErrQueuedEditDeliveryConflict = domain.ErrQueuedEditDeliveryConflict
)

// UndeliveredReason is shown when delivery cannot be confirmed.
const UndeliveredReason = "The agent may not have received this message. If it does not answer, send it again."

// TurnState is the existing desktop chat type.
type TurnState = domain.TurnState

// Harness is the existing desktop chat type.
type Harness = domain.AgentHarness

// UsageLimit is the existing desktop chat type.
type UsageLimit = domain.ConversationUsageLimit

// ControllerState is the existing desktop chat type.
type ControllerState = ports.ChatControllerState

// ErrPromptStalled retains the desktop refusal identity.
var ErrPromptStalled = ports.ErrChatPromptStalled

// TurnStart is the existing desktop chat type.
type TurnStart = domain.TurnStart

// SteerHold is the existing desktop chat type.
type SteerHold = domain.SteerHold

// Provider steering outcomes retain their existing error identities.
var (
	ErrProviderNoSteerableTurn         = ports.ErrChatNoSteerableTurn
	ErrProviderTurnNotSteerable        = ports.ErrChatTurnNotSteerable
	ErrProviderSteerContentUnsupported = ports.ErrChatSteerContentUnsupported
)

// SteerDeliveryState is the durable state of a steering receipt.
type SteerDeliveryState = domain.ConversationSteerDeliveryState

// ExcerptContext retains a verified selection and its source reference.
type ExcerptContext = ports.ChatExcerptContext

// Receipt and controller states retain their existing identities.
const (
	SteerReserved        = domain.ConversationSteerReserved
	SteerAccepted        = domain.ConversationSteerAccepted
	SteerRejected        = domain.ConversationSteerRejected
	ControllerConnecting = ports.ChatControllerConnecting
	ControllerReady      = ports.ChatControllerReady
	ControllerBusy       = ports.ChatControllerBusy
	ControllerRecovering = ports.ChatControllerRecovering
	ControllerHibernated = ports.ChatControllerHibernated
	ControllerStopped    = ports.ChatControllerStopped
)

// ErrTurnAlreadyStopped reports a Stop for a turn an earlier Stop ended.
var ErrTurnAlreadyStopped = errors.New("turn already stopped")

// ErrStopNotWanted reports a turn left running because the user's message no longer waits, or a question opened.
var ErrStopNotWanted = errors.New("the running turn no longer keeps the user's message waiting")

// UserHoldLimit is long enough for most commands to end, and short enough that the user is not left waiting.
const UserHoldLimit = 10 * time.Second

// ErrAutoResumeNotDue refuses stale, unverified or premature resume attempts.
var ErrAutoResumeNotDue = domain.ErrConversationAutoResumeNotDue
