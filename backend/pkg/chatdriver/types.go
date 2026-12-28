package chatdriver

import (
	"io"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type ConfigOptionController = ports.ChatConfigOptionController
type ConfigOptionChoice = ports.ChatConfigOptionChoice
type ConfigOption = ports.ChatConfigOption
type ConfigOptionValue = ports.ChatConfigOptionValue
type AgentAuthStatus = ports.AgentAuthStatus
type DeferredTurnStarter = ports.ChatDeferredTurnStarter
type Driver = ports.ChatDriver
type Conversation = ports.ChatConversation
type StartConfig = ports.ChatStartConfig
type ResumeConfig = ports.ChatResumeConfig
type UserMessage = ports.ChatUserMessage
type TurnSettings = ports.ChatTurnSettings
type Event = ports.ChatEvent
type TurnRef = ports.ChatTurnRef
type Decision = ports.ChatDecision
type DecisionOption = ports.ChatDecisionOption
type InputRequest = ports.ChatInputRequest
type InputResponse = ports.ChatInputResponse
type InputAction = ports.ChatInputAction
type InputResponder = ports.ChatInputResponder
type Steerer = ports.ChatSteerer
type Model = ports.ChatModel
type ModelLister = ports.ChatModelLister
type MCPServer = ports.ChatMCPServerConfig
type SessionID = domain.SessionID
type PermissionMode = ports.PermissionMode
type MessageOrigin = domain.MessageOrigin
type BackgroundTask = ports.ChatBackgroundTask
type BackgroundTaskInspector = ports.ChatBackgroundTaskInspector
type BackgroundTaskWatcher = ports.ChatBackgroundTaskWatcher
type BackgroundTaskStopper = ports.ChatBackgroundTaskStopper

var (
	ErrBackgroundTasksPartial     = ports.ErrBackgroundTasksPartial
	ErrBackgroundTasksUnsupported = ports.ErrBackgroundTasksUnsupported
	ErrBackgroundTaskNotStoppable = ports.ErrBackgroundTaskNotStoppable
	ErrNoSteerableTurn            = ports.ErrChatNoSteerableTurn
	ErrTurnNotSteerable           = ports.ErrChatTurnNotSteerable
	ErrSteerContentUnsupported    = ports.ErrChatSteerContentUnsupported
	ErrReplyUndelivered           = ports.ErrChatReplyUndelivered
	ErrReplyUnconfirmed           = ports.ErrChatReplyUnconfirmed
)

type Transport struct {
	Input     io.WriteCloser
	Output    io.Reader
	Stop      func() error
	Terminate func() error
}
