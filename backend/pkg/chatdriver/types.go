package chatdriver

import (
	"io"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// ConfigOptionController changes native session options.
type ConfigOptionController = ports.ChatConfigOptionController

// Capability identifies an agent conversation feature.
type Capability = ports.ChatCapability

// Capabilities lists supported agent conversation features.
type Capabilities = ports.ChatCapabilities

// ConfigOptionChoice is an advertised session option value.
type ConfigOptionChoice = ports.ChatConfigOptionChoice

// ConfigOption is an advertised native session option.
type ConfigOption = ports.ChatConfigOption

// ConfigOptionValue selects a native session option.
type ConfigOptionValue = ports.ChatConfigOptionValue

// AgentAuthStatus describes provider authentication.
type AgentAuthStatus = ports.AgentAuthStatus

// DeferredTurnStarter starts or discards a prepared turn.
type DeferredTurnStarter = ports.ChatDeferredTurnStarter

// Driver starts and resumes agent conversations.
type Driver = ports.ChatDriver

// Conversation controls an active agent conversation.
type Conversation = ports.ChatConversation

// StartConfig configures a new agent conversation.
type StartConfig = ports.ChatStartConfig

// ResumeConfig configures a resumed agent conversation.
type ResumeConfig = ports.ChatResumeConfig

// UserMessage is an input to an agent turn.
type UserMessage = ports.ChatUserMessage

// TurnSettings selects the model and behavior for a turn.
type TurnSettings = ports.ChatTurnSettings

// Event is a normalized agent conversation event.
type Event = ports.ChatEvent

// TurnRef identifies a provider turn.
type TurnRef = ports.ChatTurnRef

// DecisionOption is an offered native approval choice.
type DecisionOption = ports.ChatDecisionOption

// InputRequest is a structured question from an agent.
type InputRequest = ports.ChatInputRequest

// InputResponse answers a structured question.
type InputResponse = ports.ChatInputResponse

// InputAction selects how a question is resolved.
type InputAction = ports.ChatInputAction

// Steerer delivers input to an active turn.
type Steerer = ports.ChatSteerer

// Model describes an advertised agent model.
type Model = ports.ChatModel

// MCPServer configures a conversation connector.
type MCPServer = ports.ChatMCPServerConfig

// SessionID identifies an Orchestrator session.
type SessionID = domain.SessionID

// PermissionMode selects the conversation permission policy.
type PermissionMode = ports.PermissionMode

// MessageOrigin identifies the source of a turn input.
type MessageOrigin = domain.MessageOrigin

// BackgroundTask describes native work outside the foreground turn.
type BackgroundTask = ports.ChatBackgroundTask

// BackgroundTaskInspector reads native background work.
type BackgroundTaskInspector = ports.ChatBackgroundTaskInspector

// BackgroundTaskWatcher reports native background work changes.
type BackgroundTaskWatcher = ports.ChatBackgroundTaskWatcher

// BackgroundTaskStopper cancels native background work.
type BackgroundTaskStopper = ports.ChatBackgroundTaskStopper

var (
	// ErrBackgroundTasksPartial reports an incomplete native task snapshot.
	ErrBackgroundTasksPartial = ports.ErrBackgroundTasksPartial
	// ErrNoSteerableTurn reports that no active turn can receive steering.
	ErrNoSteerableTurn = ports.ErrChatNoSteerableTurn
	// ErrTurnNotSteerable reports a provider turn that cannot receive steering.
	ErrTurnNotSteerable = ports.ErrChatTurnNotSteerable
	// ErrSteerContentUnsupported reports input the active turn cannot accept.
	ErrSteerContentUnsupported = ports.ErrChatSteerContentUnsupported
	// ErrReplyUnconfirmed reports an input reply with uncertain delivery.
	ErrReplyUnconfirmed = ports.ErrChatReplyUnconfirmed
)

// Transport supplies agent process streams and lifecycle controls.
type Transport struct {
	Input     io.WriteCloser
	Output    io.Reader
	Stop      func() error
	Terminate func() error
}
