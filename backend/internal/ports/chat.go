package ports

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/needsyou"
)

// The Chat controller contract.
//
// This is deliberately separate from the Agent/Runtime ports: those describe
// launching a provider's native CLI into a terminal and writing keystrokes at
// it. A Chat driver speaks a machine protocol and reports typed events. Stretching
// one contract over both would make every call site guess which one it has.
//
// Rules this port exists to keep:
//   - provider DTOs never escape the adapter; callers see domain vocabulary;
//   - terminal byte streams are never a source of Chat events;
//   - an empty user message is not "press Enter"; there is no keystroke concept;
//   - shell-terminal lifecycle is unrelated to conversation lifecycle.

// Errors a Chat driver returns. They map to stable API error codes, so a client
// can tell "this harness cannot do Chat" from "Codex is not logged in".
var (
	// ErrChatControllerHandoff and ErrNotChatMode refuse new Chat input
	// before acceptance, so the sender can retry after an interface switch.
	ErrChatControllerHandoff = errors.New("chat controller is switching interfaces")
	ErrNotChatMode           = errors.New("session is not in chat mode")
	// ErrChatUnsupported means the harness has no Chat driver at all.
	ErrChatUnsupported = errors.New("chat mode unsupported for harness")
	// ErrChatDriverUnavailable means the driver exists but its binary or
	// bridge is missing.
	ErrChatDriverUnavailable = errors.New("chat driver unavailable")
	// ErrChatDriverIncompatible means the installed provider speaks a protocol
	// version AO does not support.
	ErrChatDriverIncompatible = errors.New("chat driver incompatible")
	// ErrChatSandboxUnavailable means the provider is installed and speaks the
	// protocol, but its sandbox cannot start on this host. Reviewers run
	// read-only with approvals disabled, so the sandbox is their only route to
	// read the checkout and submit a result; launching one anyway would spend a
	// model turn on commands that can never run.
	ErrChatSandboxUnavailable = errors.New("chat sandbox unavailable")
	// ErrChatAuthRequired means the provider is installed but not authenticated.
	ErrChatAuthRequired = errors.New("chat driver requires authentication")
	// ErrChatResumeFailed means a stored provider conversation could not be
	// resumed. Callers must surface a recovery choice, never silently start a
	// new provider conversation.
	ErrChatResumeFailed = errors.New("chat conversation resume failed")
	// ErrSessionOpenElsewhere means another writer owns the native conversation.
	ErrSessionOpenElsewhere = errors.New("this is open elsewhere; close it there to continue here")
	// ErrChatUsageLimited means a usage limit refused resuming the conversation.
	ErrChatUsageLimited = errors.New("the agent's account is at its usage limit")
	// ErrChatRecoveryInconclusive means a detached provider host may still own
	// live work, but this daemon could not safely attach to it. Startup recovery
	// must preserve the durable session and worktree rather than treating the
	// failed attachment as proof that the provider died.
	ErrChatRecoveryInconclusive = errors.New("chat conversation recovery is inconclusive")
	// ErrChatHostNotRunning is a definitive observation that no provider host exists.
	ErrChatHostNotRunning = errors.New("chat provider host is not running")
	// ErrChatProviderSessionLost means the provider process is still running
	// but answers for this conversation's session as if it does not exist.
	// claude-agent-acp drops a session from memory when the Claude Code process
	// under it dies, while the adapter (and AO's persistent host) live on. That
	// provider can never serve the conversation again, so the driver stops it;
	// the session then reads as exited and resuming reloads the provider's
	// saved transcript in a fresh process.
	ErrChatProviderSessionLost = errors.New("chat provider no longer holds the conversation's session")
	// ErrChatRollbackUnconfirmed means the provider was asked to discard history
	// and may have, but whether it did could not be read back. AO keeps its rows,
	// and the driver refuses new prompts until a rollback of the same turn settles
	// it: rolling back anything else, or sending, against a history of unknown
	// length could drop or keep the wrong turns.
	ErrChatRollbackUnconfirmed = errors.New("the agent may have discarded this turn, but that could not be confirmed")
	// ErrChatRollbackDiverged means a rollback left the provider holding a
	// history that matches neither the timeline before it nor the one after it.
	// The driver refuses prompts until a rollback brings the two back in line.
	ErrChatRollbackDiverged = errors.New("the agent's history no longer matches this chat")
	// ErrChatNoActiveTurn means an interrupt found nothing to cancel — either AO
	// has no turn in flight, or the provider no longer considers the named turn
	// active. A driver must translate its provider's refusal into this rather than
	// letting a protocol error escape: pressing stop a moment too late is an
	// ordinary thing for a person to do, not an internal failure.
	ErrChatNoActiveTurn = errors.New("no active turn to interrupt")
	// ErrChatRequestNotPending means the request a decision names is not waiting
	// for one: already answered, superseded, or from a controller that has been
	// replaced. Two clients looking at the same approval is normal, so one of them
	// arriving second is an ordinary outcome and not a failure.
	ErrChatRequestNotPending = errors.New("chat request is not pending")
	// ErrChatDecisionNotOffered means the decision is not one the provider offered
	// for that request. It must be refused and the request left pending: consent
	// AO invented is not consent, and consuming the request on a bad decision
	// would leave the real answer with nothing to answer.
	ErrChatDecisionNotOffered = errors.New("chat decision was not offered for this request")
	// ErrChatConfigOptionInvalid means a client named an unknown option, sent the
	// wrong value type, or selected a value the provider did not advertise.
	ErrChatConfigOptionInvalid = errors.New("chat config option value is invalid")
	// ErrChatPermissionModeUnsupported means the requested AO approval policy has
	// no enforced mapping in this provider. Drivers must return it instead of
	// silently running with a different permission policy.
	ErrChatPermissionModeUnsupported = errors.New("chat permission mode is unsupported")
	// ErrMCPSignInUnsupported reports a provider that cannot sign in to its own tool servers.
	ErrMCPSignInUnsupported = errors.New("chat driver cannot sign in to MCP servers")
	// ErrMCPToggleUnsupported reports a provider that cannot turn its own tool servers on or off.
	ErrMCPToggleUnsupported = errors.New("chat driver cannot turn MCP servers on or off")
	// ErrChatHistoryUnsettled means the native conversation history is not safe
	// to project as complete. Only a ChatHistoryRefresher promises that another
	// provider observation may make progress; rereading a snapshot need not.
	ErrChatHistoryUnsettled = errors.New("chat conversation history is not settled")
	// ErrChatHistoryUnavailable means the provider can resume its model context
	// but cannot replay that context as typed history. ACP session/resume has this
	// property; session/load is required when a caller needs a transcript replay.
	ErrChatHistoryUnavailable = errors.New("chat conversation history replay is unavailable")
	// ErrChatCapabilityUnavailable means an explicit tuning value was requested
	// but the provider did not advertise the matching live capability.
	ErrChatCapabilityUnavailable = errors.New("chat model capability unavailable")
	// ErrChatHistoryLoadFailed means one provider transcript load did not
	// produce a replay: the ACP session/load answered with a provider-side
	// failure (JSON-RPC -32603 "Internal error"), or a single load attempt ran
	// past AO's per-attempt bound while the overall settle budget still had
	// time left. Neither is an unsettled AO checkpoint, so callers must stop
	// re-sending the same load and report the failure instead of spending the
	// rest of the budget on it.
	ErrChatHistoryLoadFailed = errors.New("chat conversation history load failed")

	// ErrChatPromptStalled means the chat host's watchdog failed a prompt
	// because the adapter sent nothing for the whole stall window. The provider
	// did not answer with an error, so the failure says nothing about whether
	// the next prompt would fail too.
	ErrChatPromptStalled = errors.New("chat provider stopped responding")
)

// ErrOnlyOpenCode2 means OpenCode 1 was asked for and only OpenCode 2 is installed.
var ErrOnlyOpenCode2 = errors.New("only OpenCode 2 is installed")

// OpenCodeHistoryError means an OpenCode 1 session still runs on OpenCode 1.
// Its text is shown to people.
type OpenCodeHistoryError string

func (e OpenCodeHistoryError) Error() string { return string(e) }

const (
	// ErrOpenCodeHistoryNotMoved can be retried.
	ErrOpenCodeHistoryNotMoved OpenCodeHistoryError = "Orchestrator could not bring this OpenCode 1 chat over to OpenCode 2. The chat was not changed. Try again, or install OpenCode 1 to open it there"
	// ErrOpenCodeHistoryGone means the OpenCode 1 store no longer holds the session.
	ErrOpenCodeHistoryGone OpenCodeHistoryError = "This chat's OpenCode 1 history is no longer on this computer, so OpenCode 2 cannot open it. The chat was not changed"
)

// ErrChatLaunchChanged accompanies ErrChatHostNotRunning when AO stopped the
// provider itself because the launch it needs changed (an Orchestrator V2
// orchestrator's fixed permissions): the session should start again rather than
// wait for the user to resume it.
var ErrChatLaunchChanged = errors.New("chat provider launch changed")

// ErrChatRuntimeSettingUnsupported means a live turn-setting change cannot be
// applied to the running provider session and requires restarting Chat.
var ErrChatRuntimeSettingUnsupported = errors.New("chat runtime setting change is unsupported")

// ChatHistoryMismatchDimension identifies the exact durable checkpoint fact a
// provider replay has not reached. Callers may offer provider-history recovery
// only when every dimension is legacy hook text; trusted text and AO high-water
// facts remain hard gates.
type ChatHistoryMismatchDimension string

// Chat history mismatch dimensions.
const (
	ChatHistoryMismatchUntrustedUserText      ChatHistoryMismatchDimension = "untrusted_user_text"
	ChatHistoryMismatchUntrustedAssistantText ChatHistoryMismatchDimension = "untrusted_assistant_text"
	ChatHistoryMismatchTrustedUserText        ChatHistoryMismatchDimension = "trusted_user_text"
	ChatHistoryMismatchTrustedTurn            ChatHistoryMismatchDimension = "trusted_turn_boundary"
	ChatHistoryMismatchTrustedAssistantText   ChatHistoryMismatchDimension = "trusted_assistant_text"
	ChatHistoryMismatchNativeIdentity         ChatHistoryMismatchDimension = "native_identity"
	ChatHistoryMismatchAOHighWater            ChatHistoryMismatchDimension = "ao_high_water"
	ChatHistoryMismatchUnsettledBoundary      ChatHistoryMismatchDimension = "unsettled_turn_boundary"
)

// ChatHistoryUnsettledError preserves mismatch dimensions while unwrapping to
// ErrChatHistoryUnsettled for existing admission and API handling.
type ChatHistoryUnsettledError struct {
	Dimensions []ChatHistoryMismatchDimension
}

func (e *ChatHistoryUnsettledError) Error() string {
	return fmt.Sprintf("%s: checkpoint mismatches %v", ErrChatHistoryUnsettled, e.Dimensions)
}

func (e *ChatHistoryUnsettledError) Unwrap() error { return ErrChatHistoryUnsettled }

// ChatHistoryMismatchDimensions returns a copy of typed checkpoint dimensions.
func ChatHistoryMismatchDimensions(err error) []ChatHistoryMismatchDimension {
	var mismatch *ChatHistoryUnsettledError
	if !errors.As(err, &mismatch) {
		return nil
	}
	return append([]ChatHistoryMismatchDimension(nil), mismatch.Dimensions...)
}

// ChatHistoryMismatchOnlyUntrustedText reports whether an explicit provider-
// history recovery may safely waive every mismatch in err.
func ChatHistoryMismatchOnlyUntrustedText(err error) bool {
	dimensions := ChatHistoryMismatchDimensions(err)
	if len(dimensions) == 0 {
		return false
	}
	for _, dimension := range dimensions {
		if dimension != ChatHistoryMismatchUntrustedUserText &&
			dimension != ChatHistoryMismatchUntrustedAssistantText {
			return false
		}
	}
	return true
}

// ChatCapabilityError reports why a harness cannot satisfy one session's Chat
// admission policy. It unwraps to ErrChatUnsupported so existing callers keep
// their stable error code while typed clients can render a safe recovery action
// without parsing the message.
type ChatCapabilityError struct {
	Harness                domain.AgentHarness
	Missing                []ChatCapability
	AllowedPermissionModes []PermissionMode
}

func (e *ChatCapabilityError) Error() string {
	return fmt.Sprintf("%s: %s lacks %v", ErrChatUnsupported, e.Harness, e.Missing)
}

func (e *ChatCapabilityError) Unwrap() error { return ErrChatUnsupported }

// ChatCapability names something a driver may or may not be able to do. AO gates
// features on these rather than on the harness name.
type ChatCapability string

// The capabilities AO currently checks.
const (
	ChatCapabilityStreaming ChatCapability = "streaming"
	ChatCapabilityTools     ChatCapability = "tools"
	ChatCapabilityApprovals ChatCapability = "approvals"
	// ChatCapabilityAutoApproves means the provider approves its own actions in
	// auto mode, so an auto session needs no AO approval channel.
	ChatCapabilityAutoApproves ChatCapability = "auto_approves"
	ChatCapabilityInterrupt    ChatCapability = "interrupt"
	ChatCapabilitySteer        ChatCapability = "steer"
	ChatCapabilityResume       ChatCapability = "resume"
	ChatCapabilityHistory      ChatCapability = "history"
	ChatCapabilityUsage        ChatCapability = "usage"
	ChatCapabilityDiffs        ChatCapability = "diffs"
	ChatCapabilityPlans        ChatCapability = "plans"
	// ChatCapabilityPlanMode is a plan mode AO switches per turn, for a
	// provider that does not offer one as a session setting of its own.
	ChatCapabilityPlanMode ChatCapability = "plan_mode"
	// ChatCapabilityModels means the provider can enumerate the models it offers
	// and accept one per turn.
	ChatCapabilityModels ChatCapability = "models"
	// ChatCapabilityConfigOptions means the provider advertises live, typed
	// session controls such as model, thought level, mode, fast mode, or an agent
	// persona. The catalog is provider-owned and may change after any selection.
	ChatCapabilityConfigOptions ChatCapability = "config_options"
	// ChatCapabilityCompaction means the provider can summarize earlier history to
	// reclaim context.
	ChatCapabilityCompaction ChatCapability = "compaction"
	// ChatCapabilityRollback means history can be discarded back to a turn.
	ChatCapabilityRollback ChatCapability = "rollback"
	// ChatCapabilityFork means a conversation can be branched at a completed turn.
	ChatCapabilityFork ChatCapability = "fork"
	// ChatCapabilityForkCurrent copies the current provider context only; it
	// must not enable historical edits that require an exact turn cutoff.
	ChatCapabilityForkCurrent ChatCapability = "fork_current"
	// ChatCapabilityPromptReplay means AO can open a fresh provider session with
	// a durable textual transcript supplied as context. This is an approximation
	// of fork for providers whose protocol cannot fork from a historical turn.
	ChatCapabilityPromptReplay ChatCapability = "prompt_replay"
	// ChatCapabilityRename means the thread carries a title AO can set.
	ChatCapabilityRename ChatCapability = "rename"
	// ChatCapabilitySkills means named skills can be enumerated and invoked.
	ChatCapabilitySkills ChatCapability = "skills"
	// ChatCapabilityRateLimits means the account's quota position is readable.
	ChatCapabilityRateLimits  ChatCapability = "rate_limits"
	ChatCapabilityInteractive ChatCapability = "user_input"
	// ChatCapabilityMCPReload means the provider's tool servers can be restarted
	// without restarting the conversation. Named so a client can gate the control
	// rather than offering it and reading the refusal.
	ChatCapabilityMCPReload ChatCapability = "mcp_reload"
	// ChatCapabilityMCPSignIn means the provider can sign in to one of its own tool servers.
	ChatCapabilityMCPSignIn ChatCapability = "mcp_sign_in"
	// ChatCapabilityMCPToggle means the provider can turn one of its own tool servers on or off.
	ChatCapabilityMCPToggle ChatCapability = "mcp_toggle"
	// ChatCapabilityImages means the provider accepts native image content in a
	// prompt. AO may still stage a worktree copy for durable/local context, but it
	// must not reduce an image to a path when this capability is available.
	ChatCapabilityImages ChatCapability = "images"
	// ChatCapabilityEmbeddedContext means the provider accepts embedded resources
	// (for example the contents selected through an @ mention) in a prompt.
	ChatCapabilityEmbeddedContext ChatCapability = "embedded_context"
	// ChatCapabilityResourceLinks means the provider preserves URI/name resource
	// links as native prompt content rather than silently reducing them to text.
	ChatCapabilityResourceLinks ChatCapability = "resource_links"
	// ChatCapabilityElicitation means the provider can stop a turn to request a
	// structured form or an explicitly-consented external URL interaction.
	ChatCapabilityElicitation ChatCapability = "elicitation"
	// ChatCapabilityNestedAgents means child-agent activity carries its parent tool
	// id, allowing clients to preserve the hierarchy instead of flattening it into
	// the top-level command stream.
	ChatCapabilityNestedAgents ChatCapability = "nested_agents"
	// ChatCapabilityTerminalOutput means command results include the provider's
	// terminal identity/output metadata. It is read-only transcript richness, not
	// permission for the provider to execute through AO's terminal runtime.
	ChatCapabilityTerminalOutput ChatCapability = "terminal_output"
)

// ChatCapabilities is the set a driver reports from Probe.
type ChatCapabilities map[ChatCapability]bool

// Has reports whether the capability is present and enabled.
func (c ChatCapabilities) Has(capability ChatCapability) bool { return c[capability] }

// chatProductionFloor is the minimum a driver must support before AO will let a
// session that can mutate a workspace run in Chat mode. Without approvals a
// mutating agent has no gate; without interrupt the user cannot stop it; without
// resume a daemon restart silently loses the conversation.
var chatProductionFloor = []ChatCapability{
	ChatCapabilityStreaming,
	ChatCapabilityApprovals,
	ChatCapabilityInterrupt,
	ChatCapabilityResume,
}

// MissingProductionCapabilities returns the floor capabilities a driver lacks.
// An empty result means the driver is Chat-ready.
func MissingProductionCapabilities(caps ChatCapabilities) []ChatCapability {
	var missing []ChatCapability
	for _, want := range chatProductionFloor {
		if !caps.Has(want) {
			missing = append(missing, want)
		}
	}
	return missing
}

// MissingCapabilitiesForPermissions applies the production floor for a
// specific session permission mode. An explicit bypass-permissions choice does
// not require an approval channel because the user has opted out of approvals,
// nor does auto on a provider that approves its own actions in that mode.
func MissingCapabilitiesForPermissions(caps ChatCapabilities, permissions PermissionMode) []ChatCapability {
	missing := MissingProductionCapabilities(caps)
	mode := NormalizePermissionMode(permissions)
	approvalFree := mode == PermissionModeBypassPermissions ||
		(mode == PermissionModeAuto && caps.Has(ChatCapabilityAutoApproves))
	if !approvalFree {
		return missing
	}
	out := missing[:0]
	for _, capability := range missing {
		if capability != ChatCapabilityApprovals {
			out = append(out, capability)
		}
	}
	return out
}

// PermissionModesStrictestFirst is AO's permission modes from the one that asks
// before every action to the one that never asks.
var PermissionModesStrictestFirst = []PermissionMode{
	PermissionModeDefault, PermissionModeAcceptEdits, PermissionModeAuto, PermissionModeBypassPermissions,
}

// SkillsOf returns the session whose shared skills a provider gets.
func SkillsOf(sessionID, skillSessionID domain.SessionID) domain.SessionID {
	if skillSessionID != "" {
		return skillSessionID
	}
	return sessionID
}

// ChatStartConfig is what a driver needs to open a new provider conversation.
type ChatStartConfig struct {
	SessionID domain.SessionID
	// DataDir is AO's state root. Provider bindings may write process-scoped
	// configuration beneath it, but must never use the worktree or an OS-default
	// application-data directory for AO-owned state.
	DataDir string
	// WorkspacePath is the session worktree. Always absolute: app-server-style
	// drivers resolve a relative path against their own process directory.
	WorkspacePath string
	// Env is the environment for the driver process and, transitively, for the
	// shell commands the agent runs. AO passes a HookPATH-augmented copy so the
	// agent can invoke `ao` — that is how an orchestrator delegates.
	Env map[string]string
	// PrepareEnv rotates launch-only credentials. Persistent drivers defer it
	// until they know a new provider process is required; live adoption must keep
	// the verifier for the bearer already held by the surviving process.
	PrepareEnv func(context.Context) (map[string]string, error)
	// AcquireForkSource locks a current-context source immediately before the
	// provider copies it. Fork drivers release it before loading the child.
	AcquireForkSource func(context.Context) (copyCtx context.Context, release func(), err error)
	// RecordFork records an independent child before loading or activating it.
	RecordFork func(context.Context, string) error
	// Model is optional; empty defers to the provider's configured default.
	Model string
	// Effort is an optional provider-advertised model tuning value; empty
	// defers to the provider's configured default.
	Effort string
	// Permissions is AO's existing per-session approval policy. Drivers map it
	// onto their provider's native approval and sandbox settings.
	Permissions PermissionMode
	// ReadOnly requires a provider-enforced sandbox that cannot modify the
	// workspace. It is used for review-owned conversations.
	ReadOnly bool
	// NoFileEdits keeps a session from changing a repo or its workspace, or
	// publishing. Orchestrator V2 sets it for its orchestrators, which leave that
	// to workers. Claude denies its edit tools in the workspace; Codex runs in its
	// read-only sandbox; ACP agents run ask-first. Each call then reaches AO, which
	// refuses those (localshell.Policy) and runs the rest under the user's mode,
	// without asking. A driver that can do none of these refuses the start.
	NoFileEdits bool
	// DisableNetwork requests tool network isolation for read-only background
	// conversations. Supporting drivers must not inherit reviewer network access.
	DisableNetwork bool
	// DisableTools requests text-only generation for background tasks from
	// providers that expose a native tool-selection option.
	DisableTools bool
	// SystemPrompt carries AO's standing instructions for the session.
	SystemPrompt string
	// ProviderScopeID identifies the AO ownership boundary for opaque provider
	// identifiers. Fresh approximate branches receive a new value.
	ProviderScopeID string
	// ProviderIDsScoped matches the branch's persisted ID format. False preserves
	// legacy projections written before scoped IDs were supported.
	ProviderIDsScoped bool
	// Ephemeral asks supporting providers not to persist this conversation.
	Ephemeral bool
	// AdditionalDirectories are extra absolute workspace roots the provider may
	// access alongside WorkspacePath. Workspace projects use this for child repo
	// worktrees; it is not a replacement for AO's worktree ownership.
	AdditionalDirectories []string
	// SkillSessionID is the session whose shared skills the provider gets, when
	// that is not SessionID: a side conversation runs in a provider host of its
	// own but uses its session's skills. Empty means SessionID.
	SkillSessionID domain.SessionID
	// MCPServers are client-supplied tool servers for this provider conversation.
	// User/provider configuration still loads normally; these are additive.
	MCPServers []ChatMCPServerConfig
	// PromptSuggestions asks a provider that writes its own next-message
	// suggestion after each turn to report it as ChatEventPromptSuggestion.
	PromptSuggestions bool
}

// ChatResumeConfig reattaches to a provider conversation after a restart.
type ChatResumeConfig struct {
	// ReconnectOnly forbids launching a replacement provider during a health check.
	ReconnectOnly bool
	// See ChatStartConfig.ProviderIDsScoped.
	ProviderIDsScoped      bool
	SessionID              domain.SessionID
	ProviderConversationID string
	// FreshIfMissing lets a driver that had to reload ProviderConversationID
	// start a fresh provider conversation when the provider reports it does not
	// exist. Callers set it only with durable proof that the conversation never
	// started. The returned conversation then reports the new id.
	FreshIfMissing bool
	DataDir        string
	WorkspacePath  string
	Env            map[string]string
	// See ChatStartConfig.PrepareEnv.
	PrepareEnv func(context.Context) (map[string]string, error)
	// Model is optional; empty keeps the provider conversation's current model.
	Model string
	// Effort is optional; empty keeps the provider conversation's current effort.
	Effort         string
	Permissions    PermissionMode
	ReadOnly       bool
	DisableNetwork bool
	// See ChatStartConfig.NoFileEdits.
	NoFileEdits bool
	// SystemPrompt is recomputed by the session manager on restore and reapplied
	// to the provider process. It is not persisted in the conversation transcript.
	SystemPrompt string
	// HasPriorTurns indicates whether the conversation already contains turns
	// (durable or provider history), so reconnection/restore does not re-send
	// standing instructions or session preamble intended only for the first turn.
	HasPriorTurns bool
	// ProviderScopeID identifies AO's provider ownership boundary. A fresh
	// approximate branch must never inherit the parent's opaque-id scope.
	ProviderScopeID       string
	AdditionalDirectories []string
	// See ChatStartConfig.SkillSessionID.
	SkillSessionID domain.SessionID
	MCPServers     []ChatMCPServerConfig
	// See ChatStartConfig.PromptSuggestions.
	PromptSuggestions bool
	RequireHistory    bool
}

// ChatMCPServerConfig is the provider-neutral session-setup shape for a tool
// server supplied by AO. Exactly one transport is meaningful according to Type.
// Secrets stay in Env/Headers and are sent only to the local provider process;
// this value is never part of a conversation snapshot.
type ChatMCPServerConfig struct {
	Name    string
	Type    string
	Command string
	Args    []string
	Env     map[string]string
	URL     string
	Headers map[string]string
	Relay   *ChatMCPServerConfig
}

// ChatInternalReplayResourceURI is reserved for AO's reconstructed edit context.
const ChatInternalReplayResourceURI = "ao://conversation/edit-replay"

// ChatExcerptResourceURIPrefix identifies legacy AO-verified transcript excerpts.
// Captured snapshots carry user-supplied context without resolving this URI.
const ChatExcerptResourceURIPrefix = "ao://conversation-excerpt/"

// ChatExcerptReference carries captured user input when Snapshot is present.
// Without Snapshot it is a legacy reference requiring source validation.
type ChatExcerptReference struct {
	Snapshot       *domain.ChatExcerptSnapshot `json:"snapshot,omitempty"`
	ID             string                      `json:"id,omitempty"`
	Order          int64                       `json:"order,omitempty"`
	ConversationID string                      `json:"conversationId"`
	MessageID      string                      `json:"messageId"`
	Revision       int64                       `json:"revision"`
	Text           string                      `json:"text"`
	Comment        string                      `json:"comment,omitempty"`
}

// ChatExcerptContext carries a frozen selection. Captured context lives in
// Reference.Snapshot; UserMessage and AssistantMessage retain the legacy
// server-resolved paired turn for compatibility.
type ChatExcerptContext struct {
	Reference        ChatExcerptReference `json:"reference"`
	SelectedText     string               `json:"selectedText"`
	UserMessage      string               `json:"userMessage"`
	AssistantMessage string               `json:"assistantMessage"`
}

// ChatContent is structured prompt context. Text remains on ChatUserMessage so
// the durable transcript has an ordinary readable message; these blocks enrich
// what the provider receives without leaking protocol DTOs above the adapter.
type ChatContent struct {
	Type          string              `json:"type"`
	Data          string              `json:"data,omitempty"`
	MIMEType      string              `json:"mimeType,omitempty"`
	URI           string              `json:"uri,omitempty"`
	Name          string              `json:"name,omitempty"`
	Text          string              `json:"text,omitempty"`
	Excerpt       *ChatExcerptContext `json:"excerpt,omitempty"`
	FileReference *ChatFileReference  `json:"fileReference,omitempty"`
	// Internal distinguishes AO-owned prompt context from a user attachment.
	// Public request DTOs never expose this bit; it is durable so edit/retry and
	// snapshot reconstruction can hide only content AO actually synthesized.
	Internal    bool `json:"internal,omitempty"`
	StagedImage bool `json:"stagedImage,omitempty"`
}

// IsInternalReplayContent reports whether content is AO's reconstructed-history
// seed rather than a resource supplied by the user.
func IsInternalReplayContent(content ChatContent) bool {
	return content.Internal && content.Type == "resource" && content.URI == ChatInternalReplayResourceURI
}

// ChatUserMessage is one inbound request to the agent.
type ChatUserMessage struct {
	// UploadedFiles marks a multipart request whose temporary file leases
	// are settled separately from its steer idempotency record.
	UploadedFiles   bool   `json:"-"`
	ExpectedOwnerID string `json:"-"`
	// InteractionAt preserves initial acceptance across transition outbox replay.
	InteractionAt time.Time
	Text          string
	// SpawnOpeningPrompt excludes the task brief delivered during session creation
	// from direct Chat message usage, regardless of who requested the spawn.
	SpawnOpeningPrompt bool
	// AgentNote travels to the agent with the message, hidden from the chat.
	AgentNote string
	// MentionedProjectIDs is part of the request's identity, so a retry cannot change who it is shared with.
	MentionedProjectIDs []domain.ProjectID
	// SenderSessionID identifies the AO session that authored an automation steer.
	// It is presentation metadata only and is never sent to the provider.
	SenderSessionID string
	// SenderProjectID and SenderDisplayName are resolved from SenderSessionID when
	// the source session is available. They are persisted on steer activities so
	// the renderer can show a stable label and safe AO session link.
	SenderProjectID   string
	SenderDisplayName string
	SenderHost        domain.SenderHost
	// Content carries native images and resources for providers that negotiated
	// them. Drivers must reject an unsupported block rather than silently discard
	// context the user believed they sent.
	Content []ChatContent
	// ClientMessageID makes delivery idempotent: a retry with the same key must
	// not produce a second provider turn.
	ClientMessageID string
	// ClientPayloadHash identifies the original request before AO adds reports
	// or other server-owned context. It is internal, never supplied by a client.
	ClientPayloadHash string
	// Excerpts are verified transcript selections attached to this user message.
	Excerpts []ChatExcerptReference
	// Origin records the timeline attribution and delivery source. Automation
	// shares the queue with the user and can never resolve an approval.
	Origin domain.MessageOrigin
	// AuthoredByUser distinguishes user-written content carried through AO's
	// automation delivery path from content authored by automation itself.
	AuthoredByUser bool
	// Settings are the per-turn provider choices for this message. Zero means the
	// conversation's own defaults.
	Settings ChatTurnSettings
	// Parked queues the message without starting a turn: it waits for the user's
	// next message or Service.ReleaseQueued (see ports.WithParked).
	Parked bool
	// Continuation marks the user's one-click "continue" after stopping a turn,
	// so the timeline can show a marker instead of a message bubble.
	Continuation bool
	// ContinueTurnID optionally targets an explicit interrupted turn to continue
	// ahead of any preserved queued messages during switch-and-continue.
	ContinueTurnID string `json:"-"`
	// QueuedProviderSwitch is the switch this message waits for in the queue: it
	// was sent to another agent while the current one was working. It is internal,
	// never supplied by a client.
	QueuedProviderSwitch string
}

// PromptSender is who wrote a session's opening prompt: another session's agent, an
// automation run, or the user when it is empty.
type PromptSender struct {
	Content         []ChatContent
	SessionID       domain.SessionID
	AutomationRunID domain.AutomationRunID
	AutomationName  string
	// UserTask keeps a brief SessionID wrote delivered and queued as the user's task.
	UserTask bool
}

// MessageDeliveryOptions describes facts about the message independent of the
// mechanism AO uses to deliver it.
type MessageDeliveryOptions struct {
	ClientMessageID string
	Content         []ChatContent
	ExpectedOwnerID string `json:"-"`
	InteractionAt   time.Time
	// SenderSessionID is cooperative local identity, resolved from stored metadata.
	SenderSessionID string
	SenderName      string
	SenderHost      domain.SenderHost
	AuthoredByUser  bool
}

// MessageDeliveryState is what AO knows about a message it accepted for a
// session, at the moment the send returns. Each value names the fact AO holds;
// none of them means the agent acted on the message.
type MessageDeliveryState string

const (
	// MessageDeliverySeenActive means a terminal agent was seen taking up this
	// message: confirmation ran and the agent's prompt-submit hook recorded
	// the coordination checkpoint naming this delivery's id. Session activity
	// and the shared latest-prompt time never reach it, since another send can
	// explain both, so a user-authored send reports at most accepted. Only
	// harnesses that report both prompt-submit and blocked signals run
	// confirmation.
	MessageDeliverySeenActive MessageDeliveryState = "seen_active"
	// MessageDeliveryDispatched means a Chat session started a new turn with the
	// message. Some providers take the turn asynchronously and can still refuse
	// it, so this does not say the provider has it.
	MessageDeliveryDispatched MessageDeliveryState = "dispatched"
	// MessageDeliveryQueued means AO holds the message durably behind a running
	// turn, a sleeping session, or an interface handoff. Delivery is not confirmed.
	MessageDeliveryQueued MessageDeliveryState = "queued"
	// MessageDeliveryAccepted means AO wrote or recorded the message but has no
	// signal that the agent took it up.
	MessageDeliveryAccepted MessageDeliveryState = "accepted"
)

// ChatTurnSettings are the per-turn choices a provider accepts alongside the
// message text.
//
// Per turn, not per session: the provider takes these on every turn/start, so a
// user can change model or approval posture between messages without restarting
// the agent. Empty fields mean "use whatever the conversation was started with",
// which is what makes this additive — a caller that sets nothing behaves exactly
// as before.
type ChatTurnSettings struct {
	// Model is the provider's model id, from ChatModel.ID.
	Model string
	// Effort is how much reasoning to spend, from ChatModel.Efforts.
	Effort string
	// Approval is AO's permission mode for this turn. The driver maps it onto
	// whatever approval policy and sandbox its provider understands.
	Approval PermissionMode
	// Fast asks for the provider's faster tier, on models that offer one.
	Fast bool
	// Plan asks the provider to plan the work rather than carry it out.
	Plan bool
	// ApprovalRevision orders this snapshot against live SetApprovalMode updates.
	ApprovalRevision uint64
}

// IsZero reports whether nothing was chosen, so a dispatch can omit the fields
// entirely rather than sending empty strings the provider would have to interpret.
func (s ChatTurnSettings) IsZero() bool {
	return s.Model == "" && s.Effort == "" && s.Approval == ""
}

// ChatModel is one model the provider offers for a conversation.
//
// The list comes from the provider, never from a table in AO. A hardcoded catalog
// is wrong within a week: models are added, renamed, hidden per account, and
// gated by entitlement the provider knows about and AO does not.
type ChatModel struct {
	Inputs      []string
	ID          string
	DisplayName string
	Description string
	// Default marks the model the provider would pick on its own.
	Default bool
	// Efforts are the reasoning levels this model supports, in the provider's
	// order. Empty means the model does not take one.
	Efforts []string
	// DefaultEffort is the level the provider uses when none is chosen.
	DefaultEffort string
	// FastTier is the provider's id for this model's faster tier. Empty means
	// the model has none.
	FastTier string
}

// ChatModelLister is implemented by drivers whose provider can enumerate models.
// Optional: a driver without it simply offers no choice, and the UI shows none.
type ChatModelLister interface {
	ListModels(ctx context.Context) ([]ChatModel, error)
}

// ChatModelVariantResolver is implemented by conversations whose model option
// lists base models with the reasoning level in a separate option, so a model
// id that folds the level in (gemini-3.8-flash-low) runs as its base model plus
// that level. ModelVariantBase reports the offered base model such an id runs
// as. Optional: without it, a model id runs only as itself.
type ChatModelVariantResolver interface {
	ModelVariantBase(model string) (base string, ok bool)
}

// ChatModelSwitchValidator is implemented by drivers that check whether the
// current conversation can safely switch to a target model before stopping
// active work.
type ChatModelSwitchValidator interface {
	ValidateModelSwitch(ctx context.Context, model string) error
}

// ChatTurnWorkStopper is implemented by drivers whose agent keeps a turn's
// subagents working after Interrupt. StopTurn interrupts the turn and ends them.
type ChatTurnWorkStopper interface {
	StopTurn(ctx context.Context, providerTurnID string) error
}

// ChatUnfinishedStop is implemented by a resumed conversation whose host may
// remember a Stop of a turn that never settled. UnfinishedStop returns that
// turn's provider id, or "", and whether its work has ended. On a live host,
// ActivateLiveReconnect with the same id finishes it; a replaced host has no
// result left, so the caller settles the turn.
type ChatUnfinishedStop interface {
	UnfinishedStop() (providerTurnID string, workEnded bool)
}

// ChatStoppedTurnError is a failed Resume that had already ended the host
// remembering a Stop, so the stopped turn has no other record.
type ChatStoppedTurnError struct {
	ProviderTurnID string
	Err            error
}

func (e *ChatStoppedTurnError) Error() string { return e.Err.Error() }
func (e *ChatStoppedTurnError) Unwrap() error { return e.Err }

// ChatTurnIdleWaiter is implemented by drivers whose active turn may still be
// unwinding briefly after Interrupt returns ErrChatNoActiveTurn.
type ChatTurnIdleWaiter interface {
	WaitTurnIdle(ctx context.Context) error
}

// ChatConfigOptionType is the interaction an advertised provider setting needs.
// ACP currently standardizes selects and is incubating booleans; keeping both in
// AO's vocabulary prevents protocol DTOs from leaking out of the adapter.
type ChatConfigOptionType string

const (
	// ChatConfigOptionSelect offers one value from provider-owned choices.
	ChatConfigOptionSelect ChatConfigOptionType = "select"
	// ChatConfigOptionBoolean offers a native on/off control.
	ChatConfigOptionBoolean ChatConfigOptionType = "boolean"
)

// ChatConfigOptionValue is the current or requested value for one provider
// setting. Exactly one field is meaningful according to the option's Type.
type ChatConfigOptionValue struct {
	Select  string
	Boolean *bool
}

// ChatConfigOptionChoice is one value in a select. Group fields preserve an
// agent's organization without making grouped menus a protocol concern above
// the adapter.
type ChatConfigOptionChoice struct {
	PermissionMode    PermissionMode
	Value             string
	Name              string
	Description       string
	Group             string
	GroupName         string
	UnavailableReason string
}

// ChatConfigOption is one live provider-owned session control.
//
// Category is a presentation hint (model, thought_level, mode, or a provider
// extension), never a correctness discriminator. Unknown categories must still
// render: that is how a newly released agent feature reaches AO without an AO
// release adding a new hardcoded setting.
type ChatConfigOption struct {
	ID          string
	Name        string
	Description string
	Category    string
	Type        ChatConfigOptionType
	Current     ChatConfigOptionValue
	Choices     []ChatConfigOptionChoice
}

// ChatConfigOptionController is implemented by conversations whose provider
// exposes session configuration. Set returns the complete post-change catalog:
// changing a model can add or remove effort and fast-mode choices, so callers
// must replace rather than patch their cached list.
type ChatConfigOptionController interface {
	ListConfigOptions(ctx context.Context) ([]ChatConfigOption, error)
	SetConfigOption(ctx context.Context, id string, value ChatConfigOptionValue) ([]ChatConfigOption, error)
}

// ChatUsage is token accounting for a conversation.
//
// ContextWindow and ContextUsed are what make a "how full is this conversation"
// readout possible; without the window the used figure is a number with no scale.
type ChatUsage struct {
	InputTokens  int64
	OutputTokens int64
	CachedTokens int64
	TotalTokens  int64
	// ContextUsed and ContextWindow are the conversation's position in the model's
	// context, not a running total of the session's spend.
	ContextUsed   int64
	ContextWindow int64
	// Providers may report context occupancy and cumulative accounting in
	// separate notifications. These flags distinguish an omitted group from a
	// meaningful zero (for example, context immediately after compaction).
	ContextKnown bool
	TotalsKnown  bool
	// Cost is cumulative provider-reported spend in Currency. Nil means the
	// provider did not report money (common for subscription-backed sessions).
	Cost     *float64
	Currency string
}

// ChatRateLimits is the account's quota position.
//
// Modelled because it explains a class of failure the user cannot otherwise
// diagnose: a turn that fails for a reason unrelated to what they asked.
type ChatRateLimits struct {
	// PrimaryUsedPercent and SecondaryUsedPercent are the provider's own windows
	// (typically a short and a long one). Negative means not reported.
	PrimaryUsedPercent   float64
	SecondaryUsedPercent float64
	// PrimaryResetsInSeconds is how long until the tighter window refills.
	PrimaryResetsInSeconds   int64
	SecondaryResetsInSeconds int64
	// PlanLabel is the provider's name for the account tier, when it says.
	PlanLabel string
	// CodexCapacity carries the normalized full/sparse provider observation to
	// the daemon-owned account coordinator. It is never persisted with the
	// conversation quota projection.
	CodexCapacity *CodexCapacityObservation
}

// ChatTurnDiff is the running diff of what a turn changed on disk.
type ChatTurnDiff struct {
	Files       []ChatDiffFile
	UnifiedDiff string `json:"-"`
}

// ChatDiffFile is one changed path in a turn diff.
type ChatDiffFile struct {
	Path      string
	Additions int
	Deletions int
	// Status is the provider's change kind: added, modified, deleted, renamed.
	Status string
	// OldPath is set for a rename.
	OldPath string
	// Patch is the unified diff for this file when the provider sends one.
	Patch string
}

// ChatModelReroute is the provider answering with a model other than the one that
// was asked for.
type ChatModelReroute struct {
	FromModel string
	ToModel   string
	// Reason is the provider's own word for why, carried verbatim.
	Reason string
}

// ChatAccount is what the provider says about the account a conversation runs
// under.
type ChatAccount struct {
	AuthMode  string
	PlanLabel string
	// ReauthRequired means the provider asked for credentials the client is
	// expected to supply. AO does not hold provider credentials, so this is
	// reported to the user rather than answered.
	ReauthRequired bool
	// ReauthRecovered reports provider recovery intent. The daemon requires a
	// correlated authoritative turn completion before clearing a demand; an
	// uncorrelated account report alone is not authentication evidence.
	ReauthRecovered bool
	// ReauthReason is the provider's stated reason, e.g. "unauthorized".
	ReauthReason string
}

// ChatThreadState is the provider's lifecycle view of the thread.
type ChatThreadState struct {
	// Status is AO's neutral spelling of the provider's state.
	Status domain.ThreadStatus
	// WaitingOn are the provider's active flags in AO's spelling.
	WaitingOn []string
	// Archived is tri-state: nil means this report says nothing about archiving,
	// which is different from saying it is not archived.
	Archived *bool
	// Closed is set only by a report that the thread was closed.
	Closed bool
}

// ChatMCPServer is one tool server's startup state.
type ChatMCPServer struct {
	Name          string
	Status        string
	Error         string
	FailureReason string
	// Origin is a remote server's scheme and host, when the provider reports it.
	Origin string
}

// ChatMCPReloadResult distinguishes a complete post-reload inventory from a
// reload whose inventory could not be read. An authoritative empty inventory is
// meaningful: it says every previously known server was disabled or removed.
type ChatMCPReloadResult struct {
	Servers       []ChatMCPServer
	Authoritative bool
}

// ChatSkill is one capability the provider exposes to the agent, which a user can
// invoke by name.
type ChatSkill struct {
	Name        string
	DisplayName string
	Description string
	// InputHint is the provider's short argument placeholder, for example
	// "<issue-number>". It is presentation only; invocation remains ordinary
	// message text beginning with /Name.
	InputHint string
	// Source says where it came from (built-in, a plugin, the project), so a user
	// can tell an AO-provided skill from one the provider ships.
	Source string
}

// ChatRollbackTarget names the turn a rollback discards, together with
// everything after it.
type ChatRollbackTarget struct {
	ProviderTurnID string
	// ClientMessageID is the id AO sent with the turn's user message. Empty when
	// the turn has no user message of its own, which a message-anchored provider
	// must refuse rather than guess at.
	ClientMessageID string
	// UserMessages is the text of every user message the provider was sent from
	// the turn's opening message on, in delivery order: the turn's own first,
	// then its steers and every later turn's. Steers are marked MaybeUndelivered:
	// an agent may record one as its own user input or fold it into the turn. A provider that records neither
	// AO's ids nor its own per turn finds the turn by lining this up with the
	// end of its history. Empty when the turn has no user message.
	UserMessages []string
	// MaybeUndelivered marks, index for index with UserMessages, a message whose
	// turn failed: the provider may never have recorded it (a prompt sent to a
	// session the provider had lost) or may have (a reply that failed partway).
	// A provider lining messages up must allow for either and refuse when that
	// leaves more than one place the turn could start. Nil when every message
	// was delivered.
	MaybeUndelivered []bool
}

// ChatRollbackPending names the turn of a rollback the provider has not
// settled, or that left its history apart from AO's, so a client that did not
// start it can tell which turn to roll back again. It wraps
// ErrChatRollbackUnconfirmed or ErrChatRollbackDiverged.
type ChatRollbackPending struct {
	Target ChatRollbackTarget
	Err    error
}

func (e *ChatRollbackPending) Error() string { return e.Err.Error() }
func (e *ChatRollbackPending) Unwrap() error { return e.Err }

// SupportsRollback reports whether conv can discard history. A ChatRollbacker
// can. A ChatMessageRollbacker can only while it advertises the capability: a
// shared transport implements that interface for every agent it carries, and
// only some of them can actually roll back.
func SupportsRollback(conv ChatConversation) bool {
	if conv == nil {
		return false
	}
	if _, ok := conv.(ChatRollbacker); ok {
		return true
	}
	if _, ok := conv.(ChatMessageRollbacker); !ok {
		return false
	}
	return conv.Capabilities().Has(ChatCapabilityRollback)
}

// ChatCompactionResult reports what a compaction did.
type ChatCompactionResult struct {
	// TokensBefore and TokensAfter bracket the reclaim, so the UI can say what was
	// gained rather than only that something happened.
	TokensBefore int64
	TokensAfter  int64
}

// Optional driver interfaces. Each is feature-detected, so a driver that cannot do
// one of these simply does not offer it and AO hides the affordance rather than
// showing a control that fails.
type (
	// ChatCompactor summarizes earlier history to reclaim context. Without it a
	// long conversation eventually cannot accept another turn at all.
	ChatCompactor interface {
		Compact(ctx context.Context) (ChatCompactionResult, error)
	}
	// ChatRollbacker discards history back to a turn, provider-side. This is undo:
	// it changes what the agent remembers, which is why it is a provider call and
	// not a UI filter.
	ChatRollbacker interface {
		Rollback(ctx context.Context, providerTurnID string) error
	}
	// ChatMessageRollbacker is ChatRollbacker for a provider that names turns by
	// the user message that opened them rather than by AO's provider turn id. AO
	// sends its durable client message id with every prompt, so the target
	// carries it; the provider turn id alone is a per-process handle such a
	// provider never saw.
	ChatMessageRollbacker interface {
		RollbackToMessage(ctx context.Context, target ChatRollbackTarget) error
	}
	// ChatRollbackRecorder is told when AO has recorded a rollback the provider
	// made. Until then a provider that keeps its own record of the rollback must
	// keep it, so a retry after AO's write failed finishes the same rollback
	// instead of lining its target up with a history that already lost it.
	ChatRollbackRecorder interface {
		RollbackRecorded(ctx context.Context, target ChatRollbackTarget)
	}
	// ChatSendGate refuses a send before AO records it, while the provider can
	// take no prompt for a reason only it knows, such as a rollback it has not
	// settled. A refusal at dispatch would come after AO had recorded the
	// message, leaving a failed turn beside the draft the user still holds.
	ChatSendGate interface {
		SendBlocked() error
	}
	// ChatForker branches a conversation, so an alternative approach can be tried
	// without destroying the original. A nil anchor copies the whole thread; a
	// non-nil provider turn id copies through that turn, inclusive.
	ChatForker interface {
		Fork(ctx context.Context, lastProviderTurnID *string) (providerConversationID string, err error)
	}
	// ChatIsolatedForker creates the fork in the destination provider host. The
	// source host and its active writer remain untouched. An empty turn id
	// copies current context; the caller must keep the source quiescent.
	ChatIsolatedForker interface {
		ForkIntoHost(ctx context.Context, sourceProviderConversationID, lastProviderTurnID string, cfg ChatStartConfig) (ChatConversation, error)
	}
	// ChatWorkspaceForker copies a provider conversation into a new one that
	// opens from another workspace, without starting a provider host. Session
	// forks use it for agents whose native sessions are keyed by folder. A
	// non-empty upToMessageID is the provider's id for the last message to
	// keep; empty copies the whole conversation.
	ChatWorkspaceForker interface {
		ForkIntoWorkspace(ctx context.Context, sourceProviderConversationID, sourceWorkspace, upToMessageID string, cfg ChatStartConfig) (providerConversationID string, err error)
	}
	// ChatNativeTurnID resolves a completed provider turn to its native turn ID.
	ChatNativeTurnID interface {
		NativeTurnID(providerTurnID string) string
	}
	// ChatPromptSampler asks the provider for a one-off answer after a settled
	// turn without adding anything to the conversation.
	ChatPromptSampler interface {
		SamplePrompt(ctx context.Context, providerTurnID, prompt string) (string, error)
	}
	// ChatForkDeleter removes only a provider fork ID positively registered to
	// an AO side conversation. The caller must never pass a main thread ID.
	ChatForkDeleter interface {
		DeleteFork(ctx context.Context, providerConversationID string) error
	}
	// ChatInheritedHistory proves native ancestry and expresses the supplied
	// replay in an ancestor's ID namespace. Nil means ancestry is unverified.
	// Event order and content must be preserved; callers still verify each copy.
	ChatInheritedHistory interface {
		InheritedHistory(ctx context.Context, ancestor domain.ConversationBranch, events []ChatEvent) ([]ChatEvent, error)
	}
	// ChatRenamer sets or reads a human title the provider derived for the thread.
	ChatRenamer interface {
		SetTitle(ctx context.Context, title string) error
	}
	// ChatSkillLister enumerates the named skills a user can invoke.
	ChatSkillLister interface {
		ListSkills(ctx context.Context) ([]ChatSkill, error)
	}
	// ChatSandboxNetwork is implemented by a conversation whose provider runs
	// the agent in a sandbox that can withhold network access. AO's own tools
	// that load agent pages must not give the agent more network than that.
	ChatSandboxNetwork interface {
		// SandboxAllowsNetwork reports whether the agent can reach the network
		// under the turn's permission mode; empty means the mode it launched with.
		SandboxAllowsNetwork(turnMode PermissionMode) bool
	}
	// ChatUsageReporter reads the account's quota position on demand, for the
	// cases where waiting for the next notification is too late to be useful.
	ChatUsageReporter interface {
		ReadRateLimits(ctx context.Context) (ChatRateLimits, error)
	}
	// ChatMCPReloader restarts the provider's tool servers. It exists because the
	// failure it addresses is not the agent's: a server that failed to start, or
	// whose config changed on disk, leaves the agent short of tools for the rest of
	// the conversation, and the only alternative is throwing the session away.
	ChatMCPReloader interface {
		ReloadMCPServers(ctx context.Context) (ChatMCPReloadResult, error)
	}
	// ChatMCPSigner starts the provider's own sign-in for one of its tool servers
	// and returns the page the user opens.
	ChatMCPSigner interface {
		SignInMCPServer(ctx context.Context, name string) (string, error)
	}
	// ChatMCPToggler turns one of the provider's own tool servers on or off the
	// way the provider's own settings do.
	ChatMCPToggler interface {
		SetMCPServerEnabled(ctx context.Context, name string, enabled bool) error
	}
)

// ChatTurnRef identifies a turn the provider accepted.
type ChatTurnRef struct {
	ProviderTurnID string
	// Taken reports a steer the agent had already read when the call returned, not only queued.
	Taken bool
}

// ChatDeferredTurnStarter is implemented by protocols whose prompt call is the
// whole lifetime of a turn rather than a quick "accepted" request. SendTurn
// prepares such a turn and returns its id; the controller calls StartDeferredTurn
// only after that id is durably bound to AO's turn row. This prevents a fast
// provider notification from racing ahead of the correlation record needed to
// project it.
//
// Drivers whose SendTurn already receives a provider acknowledgement (Codex's
// app-server, for example) do not implement this interface.
type ChatDeferredTurnStarter interface {
	StartDeferredTurn(providerTurnID string) error
	// DiscardDeferredTurn releases a prepared turn when AO could not persist its
	// correlation id. No provider request has started at this point.
	DiscardDeferredTurn(providerTurnID string)
}

// ChatDecisionOption is one choice the provider says is valid for a pending
// request. Providers vary the offered set per request — some do not offer a
// plain decline — so clients render from this list rather than a fixed enum.
type ChatDecisionOption struct {
	// ID is the stable identifier, e.g. "accept" or "acceptForSession".
	ID string
	// Label is a human-readable form when the provider supplies one.
	Label string
	// Kind is the provider-neutral consent meaning. Provider IDs and labels may
	// be opaque or localized, so clients must not infer approval semantics from
	// either one.
	Kind ChatDecisionKind
	// Raw is the provider's own encoding, preserved so a structured decision
	// (one carrying a policy amendment, say) can be echoed back exactly.
	Raw []byte
}

// ChatDecisionKind is the semantic effect of a provider-owned decision.
type ChatDecisionKind string

// Provider-neutral decision kinds exposed to chat clients.
const (
	ChatDecisionAllowOnce    ChatDecisionKind = "allow_once"
	ChatDecisionAllowAlways  ChatDecisionKind = "allow_always"
	ChatDecisionRejectOnce   ChatDecisionKind = "reject_once"
	ChatDecisionRejectAlways ChatDecisionKind = "reject_always"
)

// ChatDecision is the answer to a pending request.
type ChatDecision struct {
	ID string
	// Raw, when set, is sent verbatim instead of ID. Used for the object-shaped
	// decisions some providers offer.
	Raw []byte
}

// ChatInputAction is the provider-neutral disposition of a structured input
// request. Keeping it typed makes the HTTP boundary and every driver share one
// vocabulary instead of validating repeated string literals independently.
type ChatInputAction string

const (
	// ChatInputActionAccept accepts a provider structured input request.
	ChatInputActionAccept ChatInputAction = "accept"
	// ChatInputActionDecline declines a provider structured input request.
	ChatInputActionDecline ChatInputAction = "decline"
	// ChatInputActionCancel cancels a provider structured input request.
	ChatInputActionCancel ChatInputAction = "cancel"
)

// Valid reports whether the action can cross the Chat port boundary.
func (a ChatInputAction) Valid() bool {
	return a == ChatInputActionAccept || a == ChatInputActionDecline || a == ChatInputActionCancel
}

// ChatInputMode distinguishes the two ACP elicitation shapes AO supports.
type ChatInputMode string

const (
	// ChatInputModeForm represents an ACP form elicitation.
	ChatInputModeForm ChatInputMode = "form"
	// ChatInputModeURL represents an ACP URL elicitation.
	ChatInputModeURL ChatInputMode = "url"
)

// Valid reports whether the mode has a defined provider-neutral representation.
func (m ChatInputMode) Valid() bool {
	return m == ChatInputModeForm || m == ChatInputModeURL
}

// ChatInputResponse answers a structured user-input request. Content is only
// meaningful for accept and must match the provider-supplied restricted schema.
type ChatInputResponse struct {
	Action  ChatInputAction
	Content map[string]any
}

// ChatInputRequest is a provider-neutral structured question. Schema is a flat,
// restricted JSON Schema object for form mode. URL is only present for url mode
// and must never be opened without the user's explicit consent.
type ChatInputRequest struct {
	Mode          ChatInputMode
	Message       string
	Schema        map[string]any
	URL           string
	ElicitationID string
}

// ChatInputResponder is optional because not every machine protocol supports
// structured user input. AO gates the route/UI on the negotiated capability.
type ChatInputResponder interface {
	ResolveInput(ctx context.Context, requestID string, response ChatInputResponse) error
}

// ChatInputAnswerMessage is what ResolveInput returns for a question the agent
// asked without waiting. The caller reports whether the message was sent or queued.
type ChatInputAnswerMessage struct {
	Text       string
	Attempt    int
	FinishSend func(error)
}

func (m *ChatInputAnswerMessage) Error() string {
	return "the answer goes to the agent as the next message"
}

// ChatInputAnswerPrefix starts the client message ID of an answer sent as the
// user's next message.
const ChatInputAnswerPrefix = needsyou.AnswerPrefix

// UserMessage is the answer as the user's next message, once per submission.
func (m *ChatInputAnswerMessage) UserMessage(requestID string) ChatUserMessage {
	id := ChatInputAnswerPrefix + requestID
	if m.Attempt > 0 {
		id = fmt.Sprintf("%sretry:%d:%s", ChatInputAnswerPrefix, m.Attempt, requestID)
	}
	return ChatUserMessage{Text: m.Text, Origin: domain.MessageOriginHuman, ClientMessageID: id}
}

// ErrChatReplyUndelivered means the answer was committed locally but the
// provider transport refused the write. The saved answer must still be kept in
// history, and the caller is told the delivery failed.
var ErrChatReplyUndelivered = errors.New("chat reply was not delivered to the provider")

// ErrChatReplyUnconfirmed means the answer was committed locally and the caller
// stopped waiting before the transport reported the write outcome. Delivery may
// still have succeeded; the saved answer must be kept either way.
var ErrChatReplyUnconfirmed = errors.New("chat reply delivery was not confirmed")

// ChatEventKind discriminates ChatEvent. These are provider-neutral: a driver
// translates its native notifications into this set and drops what has no
// meaning here rather than inventing semantics.
type ChatEventKind string

// The event kinds a driver emits.
const (
	ChatEventTurnStarted   ChatEventKind = "turn.started"
	ChatEventTurnCompleted ChatEventKind = "turn.completed"
	// ChatEventUserMessageCompleted is a settled user message recovered from the
	// provider's native history. Live sends are already durable before dispatch and
	// therefore never emit this event; history readers use it to reconstruct turns
	// AO did not originally render (for example, work completed in the TUI).
	ChatEventUserMessageCompleted ChatEventKind = "message.user.completed"
	ChatEventMessageDelta         ChatEventKind = "message.delta"
	ChatEventMessageCompleted     ChatEventKind = "message.completed"
	ChatEventActivityStarted      ChatEventKind = "activity.started"
	ChatEventActivityCompleted    ChatEventKind = "activity.completed"
	ChatEventApprovalRequested    ChatEventKind = "approval.requested"
	ChatEventApprovalResolved     ChatEventKind = "approval.resolved"
	ChatEventInputRequested       ChatEventKind = "input.requested"
	ChatEventInputResolved        ChatEventKind = "input.resolved"
	ChatEventControllerState      ChatEventKind = "controller.state"
	ChatEventError                ChatEventKind = "error"

	// Kinds below carry provider signal AO previously discarded. Each is modelled
	// rather than folded into an activity so a reader can tell "the agent produced
	// output" from "the conversation itself changed".

	// ChatEventCommandOutputDelta is streamed output from a running command. The
	// final aggregate can be incomplete, so a reader that wants the whole output
	// has to accumulate these.
	ChatEventCommandOutputDelta ChatEventKind = "command.output.delta"
	// ChatEventTurnDiff is the running diff of what the turn has changed on disk.
	ChatEventTurnDiff ChatEventKind = "turn.diff"
	// ChatEventCompacted reports that the provider summarized earlier history to
	// reclaim context. It is a fact about the conversation, not a turn.
	//
	// ActivityStatus carries where the compaction is: running while the provider
	// summarizes, failed (Summary holds the provider's reason) when it gave up,
	// and empty or completed once the history was replaced. A driver that can see
	// a compaction start reports it running and then settles the same
	// ProviderItemID, so the timeline shows one row that changes in place.
	ChatEventCompacted ChatEventKind = "thread.compacted"
	// ChatEventUsage is a token accounting update for the conversation.
	ChatEventUsage ChatEventKind = "usage"
	// ChatEventRateLimits is the account's quota position, which is why a turn can
	// fail for reasons that have nothing to do with the request.
	ChatEventRateLimits ChatEventKind = "account.rateLimits"
	// ChatEventThreadRenamed reports a title the provider derived for the thread.
	ChatEventThreadRenamed ChatEventKind = "thread.renamed"
	// ChatEventPlanUpdated is the agent's current plan for the turn.
	ChatEventPlanUpdated ChatEventKind = "turn.plan"

	// ChatEventReasoningDelta is streamed reasoning text for a reasoning activity.
	// It is a delta rather than a message because reasoning is not prose the user is
	// being addressed with: it belongs to the activity it explains, and a reader
	// must be able to hide it without losing the answer.
	ChatEventReasoningDelta ChatEventKind = "reasoning.delta"
	// ChatEventCommandInput is a keystroke stream the agent sent INTO a running
	// command's terminal. Separate from command output on purpose: a PTY echoes what
	// is typed, so folding input into the output stream would print it twice, and a
	// transcript that cannot distinguish the two cannot say who did what.
	ChatEventCommandInput ChatEventKind = "command.input"
	// ChatEventActivityText is streamed provider prose for an activity that is not
	// reasoning: MCP tool-call progress, patch application output. Folded into the
	// same accumulation, which is why one kind covers both.
	ChatEventActivityText ChatEventKind = "activity.text"
	// ChatEventModelRerouted reports the provider answering with a model other than
	// the one asked for. Without it a client keeps naming the model the user chose
	// while a different one is answering.
	ChatEventModelRerouted ChatEventKind = "model.rerouted"
	// ChatEventAccountChanged reports the provider account's auth mode, plan, or its
	// need for credentials AO does not hold.
	ChatEventAccountChanged ChatEventKind = "account.changed"
	// ChatEventThreadState reports the provider's own lifecycle view of the thread:
	// working, idle, archived, closed.
	ChatEventThreadState ChatEventKind = "thread.state"
	// ChatEventProviderState reports that the provider itself started or finished
	// work (ThreadState.Status active or idle). It exists for work AO did not
	// start: a cycle the agent runs on its own after a turn has no turn events,
	// so this is the only sign that the agent is busy.
	ChatEventProviderState ChatEventKind = "provider.state"
	// ChatEventMCPServers reports the startup state of the tool servers this
	// conversation can reach, which is what explains a tool call that failed for a
	// reason the agent had no part in.
	ChatEventMCPServers ChatEventKind = "mcp.servers"
	// ChatEventConfigOptions carries no payload: clients reread the agent's options.
	ChatEventConfigOptions ChatEventKind = "config.options"
	// ChatEventPromptSuggestion carries, in Text, the provider's suggested next
	// message for the turn that just settled.
	ChatEventPromptSuggestion ChatEventKind = "prompt.suggestion"
)

// ChatControllerState is the health of the driver's connection to the provider.
type ChatControllerState string

// Controller states. Unknown is not death: a failed probe is not proof a session
// is gone, matching how AO already treats runtime probes.
const (
	ChatControllerConnecting ChatControllerState = "connecting"
	ChatControllerReady      ChatControllerState = "ready"
	ChatControllerBusy       ChatControllerState = "busy"
	ChatControllerRecovering ChatControllerState = "recovering"
	ChatControllerHibernated ChatControllerState = "hibernated"
	ChatControllerStopped    ChatControllerState = "stopped"
)

type chatProviderFailure struct {
	message string
	cause   error
	// pcs is where the adapter built the failure, for crash reports.
	pcs []uintptr
}

// NewChatProviderFailure preserves provider prose as opaque display text. An
// adapter may attach an existing sentinel (e.g. ErrChatAuthRequired) when native
// metadata proves it; callers never infer authentication recovery from the message.
func NewChatProviderFailure(title, detail string, cause error) error {
	title = strings.TrimSpace(title)
	detail = strings.TrimSpace(detail)
	if title == "" {
		title, detail = detail, ""
	}
	if title == "" {
		title = "Provider error"
	}
	if detail == title {
		detail = ""
	}
	if detail != "" {
		title += "\n\n" + detail
	}
	pcs := make([]uintptr, 64)
	pcs = pcs[:runtime.Callers(2, pcs)]
	return &chatProviderFailure{message: title, cause: cause, pcs: pcs}
}

func (f *chatProviderFailure) Error() string         { return f.message }
func (f *chatProviderFailure) Unwrap() error         { return f.cause }
func (f *chatProviderFailure) StackTrace() []uintptr { return append([]uintptr(nil), f.pcs...) }

// ChatEvent is one normalized observation from the provider.
//
// Deltas are the high-frequency case, so they carry only what changed. A
// projector folds a delta into the message identified by ProviderItemID and
// bumps its revision; it never allocates a new timeline position per token.
// Assistant message text is portable Markdown. Adapters convert native citation
// annotations to links before emitting events or returning history.
type ChatEvent struct {
	Kind            ChatEventKind
	CompletionError error
	// NativeUserMessageID is an adapter-proven native user record identity.
	// Unlike ProviderItemID, it is never synthesized or namespaced by AO.
	NativeUserMessageID string
	// NativeTurnID is the provider's turn identity before AO storage scoping.
	// Hooks use this identity to prove the replay includes their completed turn.
	NativeTurnID string
	// ProviderEventID is an identity for this exact native event, when the
	// provider supplies one. It is deliberately distinct from ProviderItemID:
	// start, delta and completion events commonly share one item id.
	ProviderEventID string

	// ProviderTurnID is set on every event that belongs to a turn.
	ProviderTurnID string
	// ProviderConversationID identifies the native thread/session the event came
	// from. It may differ from ChatConversation.ProviderConversationID for nested
	// agent work. Empty preserves compatibility with providers whose protocol has
	// no nested-conversation identity.
	ProviderConversationID string
	// ProviderItemID identifies the message or activity being reported.
	ProviderItemID string
	// ProviderItemAliases carries replay-only historical identities that referred
	// to the same item before an adapter introduced stronger namespacing. They are
	// reconciliation hints, not new durable provider identities.
	ProviderItemAliases []string
	// ClientMessageID is the provider-carried idempotency key for a recovered user
	// message, when one exists. History adapters synthesize a stable value when the
	// native protocol has no client identity.
	ClientMessageID string

	// TurnState is set on turn.completed.
	TurnState domain.TurnState
	// FailureCode is set only when an adapter recognizes a specific failed-turn cause.
	FailureCode        domain.ConversationFailureCode
	UsageLimitResetsAt time.Time

	// Delta is the text appended by a message.delta, a reasoning.delta, a
	// command.output.delta, a command.input or an activity.text.
	Delta string
	// Text is the settled text on message.completed, and the settled prose on an
	// activity that streamed text — a reasoning item's summary, once the provider
	// reports it. Empty means the provider settled nothing, which must not be read
	// as "the streamed text was wrong": a projection that replaced an accumulation
	// with an empty settle would erase reasoning the user watched arrive.
	Text string

	// ActivityKind and ActivityStatus are set on activity events.
	ActivityKind   domain.ActivityKind
	ActivityStatus domain.ActivityStatus
	// Summary is the one-line label for an activity or approval.
	Summary string
	// Detail is the provider-neutral typed payload, JSON-encoded.
	Detail []byte

	// RequestID and Decisions are set on approval.requested.
	RequestID string
	Decisions []ChatDecisionOption
	// Input is set on input.requested. It remains separate from Decisions because
	// a form response is structured data, not one provider-owned button id.
	Input *ChatInputRequest

	// ControllerState is set on controller.state.
	ControllerState ChatControllerState

	// Usage is set on usage events. Nil elsewhere.
	Usage *ChatUsage
	// RateLimits is set on account.rateLimits events. Nil elsewhere.
	RateLimits *ChatRateLimits
	// Diff is set on turn.diff.
	Diff *ChatTurnDiff
	// Title is set on thread.renamed.
	Title string

	// Plan is set on turn.plan. Nil elsewhere.
	Plan *domain.ConversationPlan
	// Reroute is set on model.rerouted.
	Reroute *ChatModelReroute
	// Account is set on account.changed.
	Account *ChatAccount
	// ThreadState is set on thread.state and provider.state.
	ThreadState *ChatThreadState
	// MCPServers is set on mcp.servers. A single-server update carries one entry:
	// the provider reports servers one at a time, so a consumer merges by name
	// rather than replacing its whole list.
	MCPServers []ChatMCPServer

	// Err carries display text and optional typed causes. Its presence does not
	// imply the conversation is over; check Kind and ControllerState.
	Err error
}

// ChatInstallChecker is implemented by chat drivers that can tell, without
// starting anything, that the adapter they need is missing.
type ChatInstallChecker interface {
	CheckChatInstall(ctx context.Context) error
}

// ChatPermissionModeChecker is implemented by chat drivers whose agent refuses
// some AO permission modes, so a caller can pick one it accepts before starting.
type ChatPermissionModeChecker interface {
	SupportsPermissionMode(mode PermissionMode) bool
}

// ChatSandboxProbeConfig is the posture a sandbox probe must reproduce. It
// carries no model, prompt, or credentials: the probe only proves that a
// command can start inside the provider's sandbox from this checkout.
type ChatSandboxProbeConfig struct {
	// WorkspacePath is the checkout the reviewer will run in.
	WorkspacePath string
}

// ChatSandboxProber is implemented by a driver that can prove its sandbox
// starts before AO commits to a review. It is deliberately separate from
// ChatDriver: most Chat flows can fall back to a different posture, while a
// reviewer cannot.
type ChatSandboxProber interface {
	// ProbeSandbox runs a no-op command in the provider's read-only sandbox.
	// It returns ErrChatSandboxUnavailable (wrapped with the provider's own
	// error) when the sandbox cannot start, and nil when the provider does not
	// support the probe so callers keep their previous behaviour.
	ProbeSandbox(ctx context.Context, cfg ChatSandboxProbeConfig) error
}

// ChatDriver opens conversations for one harness.
type ChatDriver interface {
	// Harness is the agent this driver serves.
	Harness() domain.AgentHarness
	// Probe checks the local install without creating anything: is the binary
	// present, is it authenticated, what can it do. It must be safe to call
	// before any durable session or worktree exists, so an unsupported request
	// can be rejected before AO commits resources.
	Probe(ctx context.Context) (ChatCapabilities, error)
	// Start opens a new provider conversation.
	Start(ctx context.Context, cfg ChatStartConfig) (ChatConversation, error)
	// Resume reattaches to an existing one. It returns ErrChatResumeFailed
	// rather than silently starting a new conversation.
	Resume(ctx context.Context, cfg ChatResumeConfig) (ChatConversation, error)
}

// ChatEnvironmentValidator checks provider prerequisites against the environment
// overrides that a new session will inherit over the daemon environment. It must
// not mutate the environment, create files, or launch a provider. These checks
// are per request and must not be cached with global Chat capabilities.
type ChatEnvironmentValidator interface {
	ValidateEnvironment(ctx context.Context, env map[string]string) error
}

// ChatDriverReconnector attaches only to a surviving provider. Implementations
// must never create a provider process or fall back to native history resume.
type ChatDriverReconnector interface {
	Reconnect(context.Context, ChatResumeConfig) (ChatConversation, error)
}

// ChatConversation is one live controller. Exactly one exists per Chat session,
// and it is the only writer to its provider conversation.
type ChatConversation interface {
	// ProviderConversationID is the opaque identifier AO persists so a later
	// process can resume this conversation.
	ProviderConversationID() string
	// Capabilities is what this conversation actually negotiated, which can be
	// narrower than what Probe reported.
	Capabilities() ChatCapabilities
	// SendTurn delivers a user or automation message. Calls are serialized by
	// the controller: only one dispatch mutates the provider at a time.
	SendTurn(ctx context.Context, msg ChatUserMessage) (ChatTurnRef, error)
	// Interrupt cancels an in-flight turn.
	Interrupt(ctx context.Context, providerTurnID string) error
	// ResolveRequest answers a pending approval or user-input request. It is a
	// typed action: it is never derived from sending a message.
	ResolveRequest(ctx context.Context, requestID string, decision ChatDecision) error
	// Events is the normalized event stream. It closes when the conversation
	// ends. A consumer that falls behind is disconnected rather than allowed to
	// block the provider reader.
	Events() <-chan ChatEvent
	// Close releases the controller. It does not delete provider-side history.
	Close() error
}

// ChatProviderPreserver is optionally implemented when Close only detaches the
// daemon-side controller and deliberately leaves provider work alive.
type ChatProviderPreserver interface {
	PreservesProviderOnClose() bool
}

// ChatTurnSettingsValidator is optionally implemented by a live conversation
// that checks per-turn setting changes against the running provider process
// before AO persists them.
type ChatTurnSettingsValidator interface {
	ValidateTurnSettings(settings ChatTurnSettings) error
}

// ChatApprovalModeSetter is optionally implemented by a live conversation so an
// approval-mode change saved mid-turn takes effect before the next permission request.
type ChatApprovalModeSetter interface {
	SetApprovalMode(mode PermissionMode, revision uint64)
}

// ChatProviderTerminator is optionally implemented when explicit session
// destruction must do more than detach the controller.
type ChatProviderTerminator interface {
	Terminate() error
}

// ChatProviderHibernator stops the controller and provider process while
// retaining the native conversation for a later Resume.
type ChatProviderHibernator interface {
	// CanHibernate checks provider-owned work that can outlive a settled turn.
	// An error must leave the provider running.
	CanHibernate(ctx context.Context) (bool, error)
	Hibernate() error
}

// ChatEndpointRefresher reports a provider to replace once CanHibernate allows
// it: one holding a stale daemon endpoint, or one a Stop shut down.
type ChatEndpointRefresher interface {
	NeedsEndpointRefresh() bool
}

// ChatEndedProvider reports a provider that a Stop shut down and that takes no
// more prompts, so queued messages wait for its replacement.
type ChatEndedProvider interface {
	ProviderEnded() bool
}

// ChatLiveReconnector identifies attachment to the same initialized provider
// process, as distinct from native resume in a replacement process.
type ChatLiveReconnector interface {
	ReconnectedLive() bool
}

// ChatLiveReconnectActivator releases provider replay only after the service
// has restored the durable active-turn correlation for the same live process.
type ChatLiveReconnectActivator interface {
	ActivateLiveReconnect(ctx context.Context, providerTurnID string) error
}

// ChatProviderEventAcknowledger lets a persistent provider discard replay
// state only after the controller commits the matching event.
type ChatProviderEventAcknowledger interface {
	AcknowledgeProviderEvent(ctx context.Context, providerEventID string) error
}

// ChatHistoryReader is optionally implemented by a conversation whose native
// protocol can read the durable thread it resumed. Events are returned oldest
// first, settled, and with stable ProviderEventID values so importing the same
// native history after every interface switch is idempotent.
//
// This is deliberately provider-neutral. Codex implements it with thread/read;
// ACP implements it with session/load replay. Neither leaks provider wire formats
// into the Chat service.
type ChatHistoryReader interface {
	ReadHistory(ctx context.Context) ([]ChatEvent, error)
}

// ChatHistoryRefresher refines ChatHistoryReader for a provider that can make a
// new authoritative history observation. RefreshHistory must perform provider
// I/O or wait for a real provider signal; returning the previous capture does not
// qualify. Callers may use it for bounded convergence after an unsettled read.
type ChatHistoryRefresher interface {
	ChatHistoryReader
	RefreshHistory(ctx context.Context) ([]ChatEvent, error)
}

// ChatDriverRegistry resolves the driver for a harness.
type ChatDriverRegistry interface {
	// Driver returns the driver for a harness, or ErrChatUnsupported.
	Driver(harness domain.AgentHarness) (ChatDriver, error)
	// SupportsChat reports whether a harness has a Chat driver registered at
	// all, without probing the local install.
	SupportsChat(harness domain.AgentHarness) bool
}

// ErrChatAgentUpdateRequired means the installed agent is older than the
// first release AO's Chat supports. See ChatAgentVersionError.
var ErrChatAgentUpdateRequired = errors.New("agent update required for chat")

// ChatAgentVersionError reports an installed agent older than the first
// release AO's Chat supports. It is also ErrChatDriverIncompatible, so callers
// that only know that sentinel keep treating it as an incompatible driver.
type ChatAgentVersionError struct {
	Harness domain.AgentHarness
	// Product names what must be updated, such as "GitHub Copilot CLI".
	Product   string
	Installed string
	Minimum   string
	// UpdateCommand is set when the agent's own update does not fix it, such
	// as a separately installed ACP adapter.
	UpdateCommand string
}

func (e *ChatAgentVersionError) Error() string {
	message := fmt.Sprintf("%s %s is too old for Chat. Update %s to version %s or newer", e.Product, e.Installed, e.Product, e.Minimum)
	if e.Installed == "" {
		message = fmt.Sprintf("this %s is too old for Chat. Update %s to version %s or newer", e.Product, e.Product, e.Minimum)
	}
	if e.UpdateCommand != "" {
		message += " with `" + e.UpdateCommand + "`"
	}
	return message
}

func (e *ChatAgentVersionError) Unwrap() []error {
	return []error{ErrChatAgentUpdateRequired, ErrChatDriverIncompatible}
}
