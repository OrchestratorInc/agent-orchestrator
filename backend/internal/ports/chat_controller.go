package ports

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	// ChatStartHandshakeLimit bounds each request that starts a chat agent:
	// initialize, and the load that replays a resumed conversation.
	ChatStartHandshakeLimit = 5 * time.Minute
	// ChatStartLimit bounds a whole chat start: launching the agent, then its handshake.
	ChatStartLimit = ChatStartHandshakeLimit + 45*time.Second
)

// ChatHistoryMode makes required replay and deferred import mutually exclusive.
type ChatHistoryMode uint8

// Controller replay modes.
const (
	ChatHistoryImport ChatHistoryMode = iota
	ChatHistoryRequired
	// ChatHistoryDeferred is used when later projection is intentionally deferred.
	ChatHistoryDeferred
)

// ChatNativeHistorySettleLimit is how long a Chat start waits for the
// provider's native history to settle once its first load has returned. It
// starts only after the provider is running and that load is done, so a
// caller that bounds the whole start must leave room for it on top of the
// launch: otherwise a slow launch spends the wait and cancels a reload that
// would have settled (#7697). A full ACP session/load replay on a slow machine
// (Windows with antivirus scanning the agent process, cold caches) can take
// minutes, so the wait is generous.
const ChatNativeHistorySettleLimit = 120 * time.Second

// ChatControllerStart is the resolved launch contract shared by the coordinator and Chat service.
type ChatControllerStart struct {
	// ReconnectOnly restricts startup recovery to an existing provider process.
	ReconnectOnly bool
	// AwakeReconnectTarget additionally requires current, unconsumed evidence
	// of an interrupted persistent transport under the controller gate.
	AwakeReconnectTarget *domain.AwakeAgentTarget
	SessionID            domain.SessionID
	// Owner distinguishes worker and review conversations that share a worker
	// session. Empty preserves the existing worker-session owner.
	Owner     domain.ConversationOwner
	ProjectID domain.ProjectID
	Kind      domain.SessionKind
	Harness   domain.AgentHarness
	// CreatedBy is who started the session, when the caller knows it; empty means
	// read it from the store.
	CreatedBy     domain.SessionCreator
	DataDir       string
	WorkspacePath string
	Env           map[string]string
	Model         string
	Effort        string
	Permissions   PermissionMode
	// ReadOnly forces the provider's native sandbox to reject workspace writes.
	// Reviewer-owned conversations set this independently of approval behavior.
	ReadOnly bool
	// NoFileEdits denies the provider's file-edit tools while shell commands
	// still run. Orchestrator V2 orchestrators coordinate and never edit files.
	NoFileEdits bool
	// ForkHandoffNote is a text-handoff fork's copy of its original's
	// conversation. The first start stores it with the conversation, so every
	// later start of this agent gets it too.
	ForkHandoffNote string
	// ForkFirstStart marks a fork's first start, resuming the provider
	// conversation just copied for it into a conversation with no saved
	// settings: it starts with, and saves, Model, Effort, and Permissions.
	ForkFirstStart bool
	// FastMode and AutoCompactWindow seed a brand-new conversation's settings.
	// Resumes, restores and provider switches leave them unset and keep the
	// saved ones.
	FastMode              bool
	AutoCompactWindow     string
	SystemPrompt          string
	AdditionalDirectories []string
	MCPServers            []ChatMCPServerConfig
	// ExpectedControllerOwner is the durable controller identity observed before
	// this launch. PrepareControllerEnv uses it as a compare-and-swap fence.
	ExpectedControllerOwner domain.SessionControllerOwner
	// PrepareControllerEnv rotates launch-only credentials inside the per-session
	// controller gate. The returned environment is never retained in startConfigs.
	PrepareControllerEnv func(context.Context, domain.SessionControllerOwner) (map[string]string, error)
	// ProviderConversationID resumes an existing provider conversation when set.
	ProviderConversationID string
	// FreshIfProviderConversationMissing is set only when AO has durable proof
	// that the conversation never started. A driver that must reload the stored
	// provider conversation and is told it does not exist may then start a fresh
	// one instead; a live provider that still holds it is always reattached.
	FreshIfProviderConversationMissing bool
	// ProviderScopeID reserves the opaque-id namespace for a provider boundary
	// that ControllerReady will commit. Empty derives the namespace from the
	// active branch, which is the ordinary initial-start and resume path.
	ProviderScopeID string
	ProviderHandoff *domain.ChatProviderHandoff
	// ProviderSwitch proves an idle Chat-to-Chat handoff. It reuses the AO
	// conversation but always starts a fresh target-provider thread.
	ProviderSwitch *domain.ChatProviderSwitch
	// ControllerGeneration is supplied by a durable replacement saga that must
	// fence the target before starting it. Ordinary starts leave it empty.
	ControllerGeneration string
	// HistoryMode chooses ordinary replay, required replay, or deferred import.
	HistoryMode ChatHistoryMode
	// HistoryPolicy carries explicit, attempt-scoped consent to ignore only
	// legacy/untrusted hook text during a TUI-to-Chat replay. Trusted checkpoints
	// and AO high-water facts remain mandatory.
	HistoryPolicy domain.SessionInterfaceTransitionHistoryPolicy
	// ControllerReady commits the controller's durable generation before event
	// consumption starts. A controller that exits immediately must report after
	// the launch has been marked live, so its exited signal cannot be overwritten
	// by a later launch-completion write.
	ControllerReady func(ChatControllerStarted) (ChatControllerCommit, error)
}

// ChatControllerCommit returns the ownership published by the launch callback.
type ChatControllerCommit struct {
	Conversation    domain.ConversationRecord
	ControllerOwner domain.SessionControllerOwner
}

// ChatControllerStarted supplies the provider identity and pending atomic history commit.
type ChatControllerStarted struct {
	// LiveReconnect is true only when the driver attached to the same running
	// provider process. A native-history resume in a new process is a spawn.
	LiveReconnect          bool
	ProviderConversationID string
	ControllerGeneration   string
	Conversation           domain.ConversationRecord
	// ProviderBoundary is non-nil when this launch owns a provider namespace
	// that is not active yet. ControllerReady must commit it atomically with the
	// session's provider handle and controller generation.
	ProviderBoundary *domain.ConversationBranch
	// CommitProviderHistory projects a reconciled native replay inside the
	// provider-boundary lifecycle transaction. It must never be invoked outside
	// that transaction: the pending branch and generation do not exist yet.
	CommitProviderHistory func(context.Context) error
}
