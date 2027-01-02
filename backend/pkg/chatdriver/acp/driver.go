// Package acp implements AO's provider-neutral Chat driver over the Agent
// Client Protocol. Provider packages supply only discovery, launch, metadata,
// and capability policy; this package owns the ACP lifecycle and translates ACP
// updates into AO's durable conversation vocabulary.
package acp

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecyclelog"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

const handshakeTimeout = ports.ChatStartHandshakeLimit

// PromptErrorTracker records per-prompt state before ACP session/prompt runs
// and can restate a non-cancelled failure from that prompt.
type PromptErrorTracker interface {
	PromptStarted()
	PromptFailed(err error, answered bool) error
}

// Launch describes one ACP agent process. Command may be either AO's packaged
// protocol bridge or the exact user-installed provider executable resolved by
// the existing agent plugin.
type Launch struct {
	ShareClaude bool
	Command     string
	Args        []string
	Env         map[string]string
}

// LaunchConfig is the resolved AO session context a provider binding may use to
// construct its process. It intentionally contains no install mechanism: binary
// ownership stays with the existing agent plugin.
type LaunchConfig struct {
	// ResolvedBinary is the executable selected by the native binding. Its
	// setup commands must use the same installation as the ACP process.
	ResolvedBinary string
	ReconnectOnly  bool
	SessionID      domain.SessionID
	DataDir        string
	WorkspacePath  string
	Env            map[string]string
	Model          string
	Permissions    ports.PermissionMode
	SystemPrompt   string
	Ephemeral      bool
	DisableTools   bool
	ReadOnly       bool // a review-owned session; see Config.ReadOnly
	// NoFileEdits: see ports.ChatStartConfig.NoFileEdits.
	NoFileEdits     bool
	ProviderScopeID string
	// PromptSuggestions: see ports.ChatStartConfig.PromptSuggestions.
	PromptSuggestions bool
	RequireHistory    bool
	// ProviderConversationID carries the stored native conversation on resume so
	// a binding can migrate provider-side history into a fresh process home.
	// Empty on first start.
	ProviderConversationID string
	// SkillSessionID is the session whose shared skills the agent gets; a side
	// conversation's host uses its session's.
	SkillSessionID domain.SessionID
	// secrets records credentials prepared at launch for start-stage logs.
	secrets *launchSecrets
}

// UpdateRewriter rewrites one session update into the updates to process in
// its place. It is called from one goroutine at a time, in wire order.
type UpdateRewriter func(acpsdk.SessionUpdate) []acpsdk.SessionUpdate

// Config binds one harness to an ACP agent implementation.
type Config struct {
	// AsyncTasks advertises the Air extension only for bindings verified to use it.
	AsyncTasks   bool
	Harness      domain.AgentHarness
	Capabilities chatdriver.Capabilities
	Probe        func(context.Context) error
	// InstallCheck optionally reports a missing chat adapter without starting
	// anything. See ports.ChatInstallChecker.
	InstallCheck func(context.Context) error
	// RetryStartupExit starts the agent once more if it exits during its first handshake.
	RetryStartupExit bool
	Launch           func(context.Context, LaunchConfig) (Launch, error)
	// ValidateEnvironment checks required native configuration before session allocation.
	ValidateEnvironment func(context.Context, map[string]string) error
	// ValidateInitialize optionally admits only the tested ACP distribution and
	// version after the protocol handshake identifies it. This is preferable to
	// invoking an adapter-specific version flag, which many stdio agents do not
	// implement and which can emit protocol bytes instead of a version string.
	ValidateInitialize func(acpsdk.InitializeResponse) error
	// AfterInitialize runs once on a freshly initialized provider connection,
	// before any session is created. It is for bindings whose agent needs a
	// one-time ACP call on the connection, such as authenticating with a method
	// the user has already completed elsewhere. It does not run when AO
	// reattaches to a persistent host, whose provider is already set up.
	AfterInitialize func(context.Context, *acpsdk.ClientSideConnection, acpsdk.InitializeResponse, LaunchConfig) error
	// SessionMeta carries adapter-defined ACP extensions whenever AO creates the
	// provider-side session object: session/new, session/load, or
	// session/resume. Standing context such as a system prompt is process input,
	// not transcript history, so a resumed native conversation must receive it
	// again even though the provider recovers the messages itself.
	//
	// Only use this for extensions the provider's session handlers actually read.
	// An agent that ignores _meta on session/new needs SessionPreamble instead.
	SessionMeta func(LaunchConfig) map[string]any
	// SessionCloseWait bounds session/close for an agent whose close has to stop
	// work outside its own process. Zero keeps the default.
	SessionCloseWait time.Duration
	// SessionPreamble returns standing context to attach to the first prompt of a
	// session as an embedded ACP resource. It is for agents that accept no
	// system-prompt launch flag and ignore session/new _meta, but do execute
	// prompt content blocks. It leads the first prompt of a new session. A
	// resumed conversation that already has turns received it then, so it is not
	// repeated (see conversation.setSessionPreamble).
	SessionPreamble func(LaunchConfig) []acpsdk.ContentBlock
	// ResetsConversation reports a prompt the agent answers by clearing its
	// conversation in place (Hermes' `/reset`). The session id survives, so no
	// relaunch re-delivers SessionPreamble: the reset prompt is sent without it,
	// and once that turn completes the preamble leads the next prompt again.
	ResetsConversation func([]acpsdk.ContentBlock) bool
	// SessionMode maps AO's approval vocabulary onto this ACP agent's mode ids.
	// Empty means "leave the provider/user default unchanged".
	SessionMode func(ports.PermissionMode) string
	// SessionModeForAgent picks the mode mapping from the handshake, for a
	// harness whose ACP servers name their modes differently. It overrides
	// SessionMode when it returns a mapping.
	SessionModeForAgent func(acpsdk.InitializeResponse) func(ports.PermissionMode) string
	// SuppressSessionModes drops the agent's mode surfaces from the
	// config-option catalog: the legacy session-mode list and any
	// mode-category config option. It is for agents whose modes are pure
	// approval policies AO already maps onto its own permission picker —
	// surfacing either surface renders one setting twice, and the provider
	// copy then looks like a mode that flips under the user whenever the
	// approval choice moves.
	SuppressSessionModes bool
	// LoadLosesContext marks an agent whose session/load accepts the id but not the conversation, so restoring a
	// session that is no longer running fails with ErrChatResumeFailed instead of continuing without its context.
	LoadLosesContext bool
	// ImplicitWorkspaceDirectories declares that this agent's filesystem reach
	// is the whole workspace root through its own process (a shell-executing
	// agent bound to the session cwd), so multi-repo workspaces' child
	// directories need no ACP additional-directories support: they are
	// reachable from the agent's cwd and are simply not sent on the wire. An
	// agent that sandboxes file access to its declared roots must NOT set
	// this.
	ImplicitWorkspaceDirectories bool
	// OptionalDirectories lists folders to add to the session when the agent
	// supports additional directories. They are left out when it does not,
	// where a workspace project's own directories would fail the start.
	OptionalDirectories func(LaunchConfig) []string
	// SessionOptions maps AO's per-turn choices onto ACP config option ids.
	SessionOptions func(ports.ChatTurnSettings) []SessionOption
	// FixedAgentMode identifies a provider whose mode selector changes agents.
	// Keep the launch-selected agent: switching away discards AO's standing
	// instructions. Models, effort, and AO's permission policy remain separate.
	FixedAgentMode bool
	// EmptyTurnNotice is an optional provider-specific explanation for a normal
	// turn that completes without visible output. It does not infer a failure or
	// demand reauthentication from an ambiguous empty response.
	EmptyTurnNotice string
	// SplitModelVariant maps a model id the session does not offer onto the base
	// model it may offer instead, plus the option that selects the variant. Set
	// it for agents that moved a suffix of their model ids into its own option.
	SplitModelVariant func(model string) (base string, variant SessionOption, ok bool)
	// LaunchSessionOptions returns config options whose value is fixed for the
	// whole session and known only from the launch, such as a persona the agent
	// lets AO select by id but not by launch flag. They are set once after
	// session/new or session/load, before the launch's turn settings.
	LaunchSessionOptions func(LaunchConfig) []SessionOption
	// RequireAdvertisedOptions refuses to send a config option, or a value, the
	// session did not advertise. Set it for agents that acknowledge an unknown
	// option without applying it, so the choice fails visibly instead.
	RequireAdvertisedOptions bool
	// CloseSessionBeforeReload closes the session before a history refresh
	// reloads it on the same connection. Set it for agents that answer a second
	// session/load with "already loaded". It applies only when the agent
	// advertises session/close.
	CloseSessionBeforeReload bool
	// PermissionPolicy lets a provider binding resolve permission requests that
	// have an exact AO policy mapping before the generic client parks them for a
	// human. Returning handled=false preserves the ordinary approval flow.
	PermissionPolicy PermissionPolicy
	// ReadOnly binds LaunchConfig.ReadOnly launches. It replaces SessionMode and
	// PermissionPolicy for them; the binding's SessionMeta restricts the tools.
	// Without it a read-only launch that has tools is refused.
	ReadOnly func(LaunchConfig) ReadOnlySession
	// ClientExtension handles provider-defined agent-to-client JSON-RPC methods.
	ClientExtension ClientExtensionHandler
	// ClientExtensionAliases maps explicitly supported legacy wire methods onto
	// ACP-compliant underscore extension names handled by the pinned SDK.
	ClientExtensionAliases map[string]string
	// SteerRequest replaces ACP's _session/steering extension for an agent that
	// takes mid-turn guidance through its own vendor request. Nil keeps the
	// extension, which is enabled when the agent advertises it.
	SteerRequest *SteerRequest
	// SteerDrain is for an agent that collects mid-turn guidance itself with
	// an agent-to-client request. It takes precedence over SteerPrompt and
	// SteerRequest.
	SteerDrain *SteerDrain
	// SteerPrompt is for an agent that takes mid-turn guidance as another
	// session/prompt on the running session. It takes precedence over
	// SteerRequest.
	SteerPrompt *SteerPrompt
	// SteerExternal is for an agent AO steers outside ACP. It takes precedence
	// over SteerPrompt and SteerRequest.
	SteerExternal *SteerExternal
	// ValidateTurnSettings rejects provider settings that cannot be applied to a
	// live process. The initial permission mode is the launch-time value.
	ValidateTurnSettings TurnSettingsValidator
	// PromptResponseFailure lets a provider binding interpret its own structured
	// terminal metadata after a nominally successful ACP prompt response. model
	// is the session's selected model when the turn ran, or "" when unknown.
	PromptResponseFailure func(response acpsdk.PromptResponse, model string) error
	// ServedModel optionally reports the model that actually answered the turn
	// that just completed, when it differs from selectedModel in a way worth
	// showing (for example an alias resolving to a concrete model). It returns
	// "" when there is nothing to report. Optional.
	ServedModel func(ctx context.Context, cfg LaunchConfig, sessionID, selectedModel string) (served, reason string)
	// ValidateModel optionally rejects a model the binding knows the running
	// agent cannot use (for example one its CLI version predates) before AO asks
	// the agent to switch to it. It returns nil when the model may be tried.
	ValidateModel func(ctx context.Context, cfg LaunchConfig, model string) error
	// PromptFailureCode classifies a provider-specific failed prompt without
	// changing its technical error or treating unrelated ACP errors as auth failures.
	PromptFailureCode func(error) domain.ConversationFailureCode
	// SessionPromptResponseFailure is PromptResponseFailure given the provider
	// session, for a binding that reads the failure from the agent's own record,
	// and whether the turn brought any reply text or tool call.
	SessionPromptResponseFailure func(sessionID string, response acpsdk.PromptResponse, answered bool) error
	// PromptErrorFailure lets a provider binding restate a session/prompt the
	// agent answered with a JSON-RPC error, given whether the turn brought any
	// reply text or tool call. A nil result keeps the generic error, and an
	// authentication refusal never reaches it.
	PromptErrorFailure func(err error, answered bool) error
	// LaunchPromptErrorTracker builds a per-launch tracker that snapshots state
	// before each session/prompt and can restate a non-cancelled prompt error.
	// When set, it replaces PromptErrorFailure for that launch.
	LaunchPromptErrorTracker func(cfg LaunchConfig) PromptErrorTracker
	// CompactionMessage recognizes reply text an agent sends to report its own
	// compaction (Qwen Code), given the chunk's text and `_meta`. A recognized
	// chunk is kept out of the reply and drives the turn's compaction row.
	CompactionMessage func(text string, meta map[string]any) (CompactionReport, bool)
	// HistoryNotice reports a replayed user message chunk that the agent wrote
	// into its own transcript. Replay starts no turn for it, so the agent's
	// output after it stays in the turn before, as it did live.
	HistoryNotice func(string) bool
	// AgentNotice reports a reply chunk that is the adapter's own notice rather
	// than the agent's words. A recognized chunk is dropped.
	AgentNotice func(text string, meta map[string]any) bool
	// HistoryUserChunkIsMessage makes each id-less replayed user chunk its own
	// prompt, for an agent that replays a user message as one chunk (pi-acp).
	HistoryUserChunkIsMessage bool
	// HistoryReconciler rewrites one completed session/load replay before it
	// becomes the conversation's history snapshot, for an agent whose replay
	// carries rows AO never saw live. It runs after stable event identities are
	// assigned, so an identical provider replay stays identical after the same
	// rewrite. See hermesacp for the motivating shape.
	HistoryReconciler func([]ports.ChatEvent) []ports.ChatEvent
	// NativeHistoryReplay reads authoritative provider state when a resume-only
	// ACP implementation does not replay session/update. It runs only AFTER a
	// successful native resume, never as a fresh-session or missing-state fallback.
	// available=false preserves ordinary resume-only history behavior.
	NativeHistoryReplay func(context.Context, LaunchConfig, string) ([]acpsdk.SessionNotification, bool, error)
	// PlansSpanTurns marks the agent's ACP plan as one list kept for the whole
	// session (claude-agent-acp's task list), re-sent into later turns, rather
	// than a plan for the turn it arrives in.
	PlansSpanTurns bool
	// ToolsOutliveTurn marks an agent whose commands keep running after the
	// prompt that ran them ends, and whose later update reports how they ended:
	// `agy acp` hands a command to the background once its WaitMsBeforeAsync
	// passes and can end the turn while it runs. A tool still in progress at a
	// normal end_turn is then a background task, not one the turn abandoned, so
	// it is not failed with the turn.
	ToolsOutliveTurn bool
	// PendingQuestionFallback surfaces ask_question tool calls stuck in pending without elicitation/create.
	PendingQuestionFallback bool
	// HideCommand reports an advertised command that AO keeps out of the `/`
	// menu. AO sends a picked command as ordinary prompt text, so a built-in
	// that drives the agent's own terminal UI, or changes a setting AO has its
	// own control for (Claude's `/model` switches the model behind AO's
	// picker), misleads there. Agents report no command kind over ACP, so each
	// binding names its own built-ins; see HideCommands. A hidden command still
	// counts for capability checks such as compaction, and typing it by hand
	// still sends it. Nil keeps every command.
	HideCommand func(acpsdk.AvailableCommand) bool
	// QuickStop marks a provider whose stop gains nothing from waiting (it never
	// reacts to stdin closing): a short session/close wait, then a quick signal.
	QuickStop bool
	// CanHibernate checks provider-owned work that outlives an ACP prompt.
	CanHibernate func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) (bool, error)
	// StoredSubagents follows the subagents an agent runs past their turn and
	// records only in its own store. Nil for agents without them. See
	// stored_subagents.go.
	StoredSubagents *StoredSubagents
	// SubagentJournal reads the subagents an agent records only in its own
	// store. Nil for agents whose subagents need none of it. See
	// subagent_journal.go.
	SubagentJournal *SubagentJournal
	// RewriteUpdates returns one conversation's rewrite of the session updates
	// its agent sends, run in wire order before anything else reads them. The
	// rewrite returns the updates to process in place of the one it was given:
	// none drops it, more adds to it. A binding uses it to put an agent's own
	// annotations into the shape the chat reads, such as tagging a subagent's
	// work with its launch (_meta.claudeCode.parentToolUseId). Nil for none.
	RewriteUpdates func() UpdateRewriter
	// ChildSessions follows subagents that the agent runs as ACP sessions of
	// their own and never names on the parent's session. Nil for agents whose
	// subagents need none of it. See child_sessions.go.
	ChildSessions *ChildSessions
	// SubagentRecords follows subagents the agent sends nothing of over ACP and
	// keeps only in its own store. Nil for agents whose subagents need none of
	// it. See subagent_records.go.
	SubagentRecords *SubagentRecords
	// SpawnedSubagents opts into the agent's subagents extension and files the
	// children it announces. Nil for agents without it. See
	// spawned_subagents.go.
	SpawnedSubagents *SpawnedSubagents
	// AnnouncedSubagents files the subagents the agent announces over ACP.
	// Nil for agents without them. See announced_subagents.go.
	AnnouncedSubagents *AnnouncedSubagents
	// BackgroundTasks reads native background work without issuing a prompt.
	// ErrBackgroundTasksUnsupported is final; ErrBackgroundTasksPartial means not ready yet.
	BackgroundTasks      func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error)
	WatchBackgroundTasks func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, bool, error)
	// StopBackgroundTask stops one native background task. Nil when the
	// provider has no stop control; tasks are then never reported stoppable.
	StopBackgroundTask func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string) error
	// BackgroundTaskOutput reads one native background task's recent output.
	// Nil when the provider keeps none; reads then report it unavailable.
	BackgroundTaskOutput func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string) (ports.ChatBackgroundTaskOutput, error)
	// MCPSignIn starts the provider's sign-in for one of its own tool servers
	// and returns the page to open. Nil when the provider has none.
	MCPSignIn func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string) (string, error)
	// MCPToggle turns one of the provider's own tool servers on or off. Nil
	// when the provider has no switch.
	MCPToggle func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string, bool) error
	// Rollback discards history for an agent whose server can be reached some
	// way besides ACP; nil leaves rollback unsupported. See rollback.go.
	Rollback *Rollback
	// EncodeProviderConversationID and DecodeProviderConversationID let a binding
	// persist ownership metadata around an opaque provider ID while keeping the
	// raw value on the ACP wire.
	EncodeProviderConversationID func(string) string
	DecodeProviderConversationID func(string) (string, error)
	// OnAuthRejected is called when the provider rejects the credential during
	// a live turn. It is how a cached "this credential works" verdict is
	// corrected the moment the provider says otherwise, and it is the only
	// correction that covers every credential source — including the Bedrock
	// and Vertex chains AO cannot inspect at all. Optional.
	OnAuthRejected func()
}

// TurnSettingsValidator validates live turn settings against launch-time state.
type TurnSettingsValidator func(ports.PermissionMode, ports.ChatTurnSettings) error

// PermissionPolicy maps the active AO permission mode and the provider's exact
// offered choices to an automatic response when the mapping is unambiguous.
// Returning CancelPermission with handled=true answers the request as cancelled.
type PermissionPolicy func(
	ports.PermissionMode,
	acpsdk.RequestPermissionRequest,
) (acpsdk.PermissionOptionId, bool)

// CancelPermission is the PermissionPolicy selection for a cancelled outcome,
// for a policy that must answer a request offering nothing it can select.
const CancelPermission acpsdk.PermissionOptionId = ""

// ReadOnlySession is how a binding runs a read-only launch: the provider mode it
// pins, whatever AO approval the turn settings name, and the policy that answers
// its permission requests in place of a human.
type ReadOnlySession struct {
	Mode             string
	PermissionPolicy PermissionPolicy
}

// SessionOption is one ACP session configuration selection.
type SessionOption struct {
	ID    string
	Value string
	// Optional settings are skipped when the session rejects them.
	Optional bool
	// Name finds the choice when the agent lists it under another value, such as
	// Claude Code offering claude-opus-5-5 as "opus", named "Opus 5.5".
	Name string
}

// Driver opens ACP conversations for a single harness.
type Driver struct {
	host        *HostOptions
	cfg         Config
	log         *slog.Logger
	spawn       spawnFunc // short-lived catalog discovery only
	openProcess func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error)
	connectHost func(context.Context, persistenthost.Config) (*persistenthost.Transport, error)
	// handshakeTimeout bounds each request that starts an agent's session.
	handshakeTimeout time.Duration
}

var _ ports.ChatDriver = (*Driver)(nil)
var _ ports.ChatEnvironmentValidator = (*Driver)(nil)

// New returns an ACP Chat driver from a provider binding.
func New(cfg Config, log *slog.Logger) *Driver {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	driver := &Driver{
		cfg: cfg, log: log, spawn: spawnAgent, connectHost: persistenthost.ConnectOrStart,
		handshakeTimeout: handshakeTimeout,
	}
	driver.openProcess = driver.connectProcess
	return driver
}

// DiscoverConfigOptions opens a short-lived ACP session and returns the
// provider-owned configuration catalog advertised by session/new. It sends no
// prompt and closes the process immediately after the handshake.
func DiscoverConfigOptions(
	ctx context.Context,
	launch Launch,
	workingDir string,
	log *slog.Logger,
) ([]ports.ChatConfigOption, error) {
	return DiscoverConfigOptionsForHarness(ctx, launch, workingDir, "", log)
}

// DiscoverConfigOptionsForHarness preserves the default discovery contract and
// enables provider-specific catalog handling only for the named harness.
func DiscoverConfigOptionsForHarness(
	ctx context.Context,
	launch Launch,
	workingDir string,
	harness domain.AgentHarness,
	log *slog.Logger,
) ([]ports.ChatConfigOption, error) {
	driver := New(Config{
		Harness: harness,
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return launch, nil },
	}, log)
	return driver.discoverConfigOptions(ctx, workingDir, nil, ProbeSettle{})
}

// ProbeSessionCleanup removes a discovery probe session that the agent could
// not delete over ACP. It runs after the agent process has stopped.
type ProbeSessionCleanup func(ctx context.Context, sessionID string) error

// DiscoverConfigOptionsWithoutHistory is DiscoverConfigOptions for agents that
// keep every session/new in the user's history. It deletes the probe session
// over ACP when the agent advertises session/delete, and otherwise hands its
// id to fallback, when non-nil, once the agent has stopped. A failed cleanup is
// logged and never fails discovery.
func DiscoverConfigOptionsWithoutHistory(
	ctx context.Context,
	launch Launch,
	workingDir string,
	fallback ProbeSessionCleanup,
	log *slog.Logger,
) ([]ports.ChatConfigOption, error) {
	return DiscoverSettledConfigOptionsWithoutHistory(ctx, launch, workingDir, fallback, ProbeSettle{}, log)
}

// DiscoverSettledConfigOptionsWithoutHistory is DiscoverConfigOptionsWithoutHistory
// for agents that can announce their final catalog in a config_option_update
// after session/new: the probe waits as settle allows and returns the probe
// session's latest complete catalog.
func DiscoverSettledConfigOptionsWithoutHistory(
	ctx context.Context,
	launch Launch,
	workingDir string,
	fallback ProbeSessionCleanup,
	settle ProbeSettle,
	log *slog.Logger,
) ([]ports.ChatConfigOption, error) {
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return launch, nil },
	}, log)
	return driver.discoverConfigOptions(ctx, workingDir, &probeCleanup{fallback: fallback}, settle)
}

// ProbeModelConfigOptions opens a short-lived ACP session, selects one
// advertised model over session/set_config_option, and returns the
// configuration catalog that model exposes. It sends no prompt. The caller's
// context bounds the probe, and cleanup follows the same session/delete contract
// as DiscoverConfigOptionsWithoutHistory within its own probeCleanupTimeout, so
// the call is bounded by the caller's context plus that cleanup budget.
func ProbeModelConfigOptions(
	ctx context.Context,
	launch Launch,
	workingDir, model string,
	fallback ProbeSessionCleanup,
	settle ProbeSettle,
	log *slog.Logger,
) ([]ports.ChatConfigOption, error) {
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return launch, nil },
	}, log)
	return driver.probeModelConfigOptions(ctx, workingDir, model, &probeCleanup{fallback: fallback}, settle)
}

// probeDeleteTimeout bounds the ACP session/delete of a discovery probe.
const probeDeleteTimeout = 5 * time.Second

// probeCleanupTimeout bounds a model effort probe's cleanup as a whole (ACP
// session/delete plus the CLI fallback). Cleanup runs even after the probe's
// context ends, so this cap is what keeps a timed-out request bounded.
const probeCleanupTimeout = 10 * time.Second

// probeCleanup asks discoverConfigOptions to remove its probe session.
type probeCleanup struct {
	fallback ProbeSessionCleanup
}

func (c *probeCleanup) remove(
	ctx context.Context,
	conv *conversation,
	init acpsdk.InitializeResponse,
	sessionID string,
	log *slog.Logger,
) {
	if sessionID == "" {
		return
	}
	if init.AgentCapabilities.SessionCapabilities.Delete != nil {
		deleteCtx, cancel := context.WithTimeout(ctx, probeDeleteTimeout)
		_, err := conv.conn.UnstableDeleteSession(deleteCtx, acpsdk.UnstableDeleteSessionRequest{SessionId: acpsdk.SessionId(sessionID)})
		cancel()
		if err == nil {
			return
		}
		log.Warn("failed to delete ACP discovery session", "error", err)
	}
	if c.fallback == nil {
		return
	}
	// The agent may hold its session store open, so stop it first.
	_ = conv.Close()
	if err := c.fallback(ctx, sessionID); err != nil {
		log.Warn("failed to remove ACP discovery session", "error", err)
	}
}

func modelConfigOption(options []ports.ChatConfigOption) *ports.ChatConfigOption {
	for index := range options {
		option := &options[index]
		if option.Type == ports.ChatConfigOptionSelect && (option.Category == "model" || option.ID == "model") {
			return option
		}
	}
	return nil
}

func (d *Driver) probeModelConfigOptions(ctx context.Context, workingDir, model string, cleanup *probeCleanup, settle ProbeSettle) ([]ports.ChatConfigOption, error) {
	model = strings.TrimSpace(model)
	if model == "" {
		return nil, errors.New("a model is required to probe its efforts")
	}
	if !filepath.IsAbs(workingDir) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", workingDir)
	}
	cfg := LaunchConfig{WorkspacePath: workingDir}
	launch, err := d.cfg.Launch(ctx, cfg)
	if err != nil {
		return nil, err
	}
	proc, err := d.spawn(launch, workingDir)
	if err != nil {
		return nil, err
	}
	conv, init, _, err := d.initialize(ctx, cfg, proc)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conv.Close() }()

	var recorder *probeConfigRecorder
	if settle.Deadline > 0 {
		// Listen before session/new: an update can precede its response.
		recorder = newProbeConfigRecorder()
		conv.listenForProbeConfigUpdates(recorder)
	}
	openCtx, cancel := context.WithTimeout(ctx, d.handshakeTimeout)
	defer cancel()
	resp, err := conv.conn.NewSession(openCtx, acpsdk.NewSessionRequest{
		Cwd:        workingDir,
		McpServers: []acpsdk.McpServer{},
	})
	if err != nil {
		return nil, normalizeACPError("ACP session/new", err)
	}
	if cleanup != nil {
		defer func() {
			// Cleanup outlives a timed-out probe context so the session is still
			// removed, but it is capped so the request cannot wait indefinitely.
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), probeCleanupTimeout)
			defer cancel()
			cleanup.remove(cleanupCtx, conv, init, string(resp.SessionId), d.log)
		}()
	}
	options := normalizeConfigOptions(resp.ConfigOptions)
	modelOption := modelConfigOption(options)
	if recorder != nil && (modelOption == nil || !choiceOffered(modelOption.Choices, model)) {
		late, ok, err := recorder.settle(ctx, string(resp.SessionId), settle)
		if err != nil {
			return nil, err
		}
		if ok {
			options = normalizeConfigOptions(late)
			modelOption = modelConfigOption(options)
		}
	}
	if modelOption == nil {
		return nil, errors.New("ACP session does not advertise a model option")
	}
	if strings.TrimSpace(modelOption.Current.Select) == model {
		return options, nil
	}
	if !choiceOffered(modelOption.Choices, model) {
		return nil, errors.Errorf("ACP session does not offer model %q", model)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switched, err := conv.conn.SetSessionConfigOption(openCtx, acpsdk.SetSessionConfigOptionRequest{
		ValueId: &acpsdk.SetSessionConfigOptionValueId{
			SessionId: resp.SessionId,
			ConfigId:  acpsdk.SessionConfigId(modelOption.ID),
			Value:     acpsdk.SessionConfigValueId(model),
		},
	})
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, normalizeACPError("ACP session/set_config_option", err)
	}
	if len(switched.ConfigOptions) == 0 {
		return nil, errors.New("ACP session/set_config_option returned no config options")
	}
	selected := normalizeConfigOptions(switched.ConfigOptions)
	if echoed := modelConfigOption(selected); echoed != nil && strings.TrimSpace(echoed.Current.Select) != model {
		return nil, errors.Errorf("ACP session selected model %q, want %q", echoed.Current.Select, model)
	}
	return selected, nil
}

func (d *Driver) discoverConfigOptions(ctx context.Context, workingDir string, cleanup *probeCleanup, settle ProbeSettle) ([]ports.ChatConfigOption, error) {
	if !filepath.IsAbs(workingDir) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", workingDir)
	}
	cfg := LaunchConfig{WorkspacePath: workingDir}
	launch, err := d.cfg.Launch(ctx, cfg)
	if err != nil {
		return nil, err
	}
	proc, err := d.spawn(launch, workingDir)
	if err != nil {
		return nil, err
	}
	conv, init, _, err := d.initialize(ctx, cfg, proc)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conv.Close() }()

	var recorder *probeConfigRecorder
	if settle.Deadline > 0 {
		// Listen before session/new: an update can precede its response.
		recorder = newProbeConfigRecorder()
		conv.listenForProbeConfigUpdates(recorder)
	}
	openCtx, cancel := context.WithTimeout(ctx, d.handshakeTimeout)
	defer cancel()
	resp, err := conv.conn.NewSession(openCtx, acpsdk.NewSessionRequest{
		Cwd:        workingDir,
		McpServers: []acpsdk.McpServer{},
	})
	if err != nil {
		return nil, normalizeACPError("ACP session/new", err)
	}
	if cleanup != nil {
		defer func() {
			// The caller's context can end first; still remove the probe session so it never shows in history.
			cleanupCtx, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), probeCommandTimeout)
			defer cancelCleanup()
			cleanup.remove(cleanupCtx, conv, init, string(resp.SessionId), d.log)
		}()
	}
	configOptions := resp.ConfigOptions
	if recorder != nil {
		late, ok, settleErr := recorder.settle(ctx, string(resp.SessionId), settle)
		if settleErr != nil {
			return nil, settleErr
		}
		if ok {
			configOptions = late
		}
	}
	var options []ports.ChatConfigOption
	if d.cfg.Harness != domain.HarnessHermes {
		options = normalizeConfigOptions(configOptions)
	} else {
		// Hermes lists its model catalog only in the legacy response field.
		options = normalizeSessionOptions(d.suppressedModeOptions(resp.ConfigOptions), conv.legacyWire.modelState(), d.sessionModes(resp.Modes))
	}
	return options, nil
}

// sessionModes drops a legacy session-mode list whose catalog the binding
// suppresses; see Config.SuppressSessionModes.
func (d *Driver) sessionModes(modes *acpsdk.SessionModeState) *acpsdk.SessionModeState {
	if d.cfg.SuppressSessionModes {
		return nil
	}
	return modes
}

// suppressedModeOptions drops mode-category config options when the binding
// suppresses its session-mode surfaces. Agents advertise the same approval
// policy on both channels — the legacy session-mode list and a mode-category
// config option (Hermes' `edit_approval_policy`) — and SuppressSessionModes
// must cover both: either one renders a provider mode picker beside AO's
// permission picker, and the two disagree (Hermes offers three provider
// policies where AO offers four permission modes).
func (d *Driver) suppressedModeOptions(options []acpsdk.SessionConfigOption) []acpsdk.SessionConfigOption {
	if !d.cfg.SuppressSessionModes {
		return options
	}
	return withoutModeOptions(options)
}

func withoutModeOptions(options []acpsdk.SessionConfigOption) []acpsdk.SessionConfigOption {
	out := make([]acpsdk.SessionConfigOption, 0, len(options))
	for _, option := range options {
		if option.Select != nil && option.Select.Category != nil &&
			*option.Select.Category == acpsdk.SessionConfigOptionCategoryMode {
			continue
		}
		if option.Boolean != nil && option.Boolean.Category != nil &&
			*option.Boolean.Category == acpsdk.SessionConfigOptionCategoryMode {
			continue
		}
		out = append(out, option)
	}
	return out
}

// Harness identifies the AO harness this ACP transport adapts.
func (d *Driver) Harness() domain.AgentHarness { return d.cfg.Harness }

// sessionPolicy picks the mode mapping and permission policy for a launch.
func (d *Driver) sessionPolicy(
	cfg LaunchConfig,
	init acpsdk.InitializeResponse,
) (func(ports.PermissionMode) string, func(ports.ChatTurnSettings) []SessionOption, PermissionPolicy) {
	if cfg.ReadOnly && d.cfg.ReadOnly != nil {
		session := d.cfg.ReadOnly(cfg)
		return func(ports.PermissionMode) string { return session.Mode }, d.cfg.SessionOptions, session.PermissionPolicy
	}
	modeFor, optionsFor := d.sessionMode(init), d.cfg.SessionOptions
	if !d.asksForEdits(cfg) {
		return modeFor, optionsFor, d.cfg.PermissionPolicy
	}
	// The provider never auto-approves an edit; AO keeps the user's mode for everything else.
	var askingMode func(ports.PermissionMode) string
	if modeFor != nil {
		askingMode = func(mode ports.PermissionMode) string { return modeFor(askingPermission(mode)) }
	}
	var askingOptions func(ports.ChatTurnSettings) []SessionOption
	if optionsFor != nil {
		askingOptions = func(settings ports.ChatTurnSettings) []SessionOption {
			settings.Approval = askingPermission(settings.Approval)
			return optionsFor(settings)
		}
	}
	return askingMode, askingOptions, d.cfg.PermissionPolicy
}

// launch builds the provider command. A launch that may write only its
// artifacts gets no bypass or auto-edit flag, so the provider asks before every
// edit and AO decides by path.
func (d *Driver) launch(ctx context.Context, cfg LaunchConfig) (Launch, error) {
	if d.asksForEdits(cfg) {
		cfg.Permissions = askingPermission(cfg.Permissions)
	}
	if d.host != nil && d.host.Launch != nil {
		return d.host.Launch(ctx, cfg)
	}
	return d.cfg.Launch(ctx, cfg)
}

// checkNoFileEdits refuses a launch that may write only its artifacts on a binding
// that cannot ask before an edit: nothing would stop an edit elsewhere.
func (d *Driver) checkNoFileEdits(noFileEdits, readOnly bool) error {
	if !noFileEdits || readOnly || d.cfg.Capabilities[ports.ChatCapabilityApprovals] {
		return nil
	}
	return errors.Errorf("%s cannot run without file edits because it has no approval channel; choose another agent for this orchestrator", d.cfg.Harness)
}

// asksForEdits reports a launch that may write only its artifacts: the provider
// runs in its ask-first mode so each edit reaches RequestPermission.
func (d *Driver) asksForEdits(cfg LaunchConfig) bool {
	return cfg.NoFileEdits && !cfg.ReadOnly
}

// askingPermission is the provider-side mode for a launch that may not edit files:
// a mode in which the provider approves edits itself (bypass, accept edits, auto)
// becomes default, so it asks AO, which allows only artifact edits and applies the user's mode
// to the rest. Default and ask are kept.
func askingPermission(mode ports.PermissionMode) ports.PermissionMode {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		return ports.PermissionModeDefault
	}
	return mode
}

// checkReadOnly refuses a read-only launch the binding cannot honor. A launch
// with its tools disabled has nothing left to restrict.
func (d *Driver) checkReadOnly(cfg LaunchConfig) error {
	if cfg.ReadOnly && !cfg.DisableTools && d.cfg.ReadOnly == nil {
		return errors.Errorf("%w: %s chat cannot run read-only", ports.ErrChatCapabilityUnavailable, d.cfg.Harness)
	}
	return nil
}

// Probe checks the provider binding without creating an ACP session or worktree.
func (d *Driver) Probe(ctx context.Context) (ports.ChatCapabilities, error) {
	if d.cfg.Probe == nil || d.cfg.Launch == nil {
		return nil, errors.Errorf("%w: incomplete ACP binding", ports.ErrChatDriverUnavailable)
	}
	if err := d.cfg.Probe(ctx); err != nil {
		return nil, err
	}
	return cloneCapabilities(d.cfg.Capabilities), nil
}

// ValidateEnvironment checks launch overrides without starting a provider or
// writing its configuration. Bindings without required configuration are a no-op.
func (d *Driver) ValidateEnvironment(ctx context.Context, env map[string]string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if d.cfg.ValidateEnvironment != nil {
		return d.cfg.ValidateEnvironment(ctx, env)
	}
	return nil
}

// CheckChatInstall reports a missing chat adapter; nil without a cheap check.
func (d *Driver) CheckChatInstall(ctx context.Context) error {
	if d.cfg.InstallCheck == nil {
		return nil
	}
	return d.cfg.InstallCheck(ctx)
}

// SupportsPermissionMode reports whether the agent can start under mode.
func (d *Driver) SupportsPermissionMode(mode ports.PermissionMode) bool {
	if d.cfg.ValidateTurnSettings == nil {
		return true
	}
	err := d.cfg.ValidateTurnSettings(mode, ports.ChatTurnSettings{Approval: mode})
	return !errors.Is(err, ports.ErrChatPermissionModeUnsupported)
}

// Start creates a new ACP session in the AO worktree.
func (d *Driver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	totalStarted := time.Now()
	if !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", cfg.WorkspacePath)
	}
	if err := d.checkNoFileEdits(cfg.NoFileEdits, cfg.ReadOnly); err != nil {
		return nil, err
	}
	if d.cfg.ValidateTurnSettings != nil {
		if err := d.cfg.ValidateTurnSettings(cfg.Permissions, ports.ChatTurnSettings{
			Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions,
		}); err != nil {
			return nil, errors.Errorf("validate ACP session settings: %w", err)
		}
	}
	launchCfg := LaunchConfig{
		SessionID: cfg.SessionID, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath,
		Env:   cfg.Env,
		Model: cfg.Model, Permissions: cfg.Permissions, SystemPrompt: cfg.SystemPrompt,
		Ephemeral:         cfg.Ephemeral,
		DisableTools:      cfg.DisableTools,
		ReadOnly:          cfg.ReadOnly,
		NoFileEdits:       cfg.NoFileEdits,
		ProviderScopeID:   cfg.ProviderScopeID,
		SkillSessionID:    ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID),
		PromptSuggestions: cfg.PromptSuggestions,
		secrets:           &launchSecrets{},
	}
	if err := d.checkReadOnly(launchCfg); err != nil {
		return nil, err
	}
	connectStarted := time.Now()
	conv, init, live, err := d.connect(ctx, launchCfg, cfg.PrepareEnv)
	d.logStartStage(launchCfg, "connect", connectStarted, err)
	if err != nil {
		return nil, err
	}
	if live != nil {
		// A fresh-start request colliding with a surviving host is a durable-state
		// mismatch. Detach without destroying a provider that may still be working.
		conv.discard()
		return nil, errors.Errorf("%w: fresh ACP start found an existing initialized session", ports.ErrChatRecoveryInconclusive)
	}
	// An agent that does not advertise session/resume can still start new
	// sessions; it just cannot be resumed after a disconnect. The resume
	// capability is downgraded in conversationCapabilities, and Resume()
	// returns ErrChatResumeFailed if called.
	additional, err := d.sessionDirectories(launchCfg, cfg.AdditionalDirectories, init)
	if err != nil {
		conv.discard()
		return nil, err
	}
	mcpServers, err := normalizeMCPServersWithBrowserCapability(cfg.MCPServers, init.AgentCapabilities.McpCapabilities, conv.browserCapability(launchCfg.Env))
	if err != nil {
		conv.discard()
		return nil, err
	}

	settings := ports.ChatTurnSettings{Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions}
	if err := d.openNewSession(ctx, conv, init, launchCfg, settings, additional, mcpServers); err != nil {
		conv.discard()
		return nil, markAgentAnswered(err)
	}
	d.logStartStage(launchCfg, "total", totalStarted, nil)
	return conv, nil
}

// openNewSession creates a provider session on an initialized connection and
// applies the requested turn settings. The caller discards conv on error.
func (d *Driver) openNewSession(
	ctx context.Context,
	conv *conversation,
	init acpsdk.InitializeResponse,
	launchCfg LaunchConfig,
	settings ports.ChatTurnSettings,
	additional []string,
	mcpServers []acpsdk.McpServer,
) error {
	meta := map[string]any(nil)
	if d.cfg.SessionMeta != nil {
		meta = d.cfg.SessionMeta(launchCfg)
	}
	openCtx, cancel := context.WithTimeout(ctx, d.handshakeTimeout)
	defer cancel()
	sessionStarted := time.Now()
	resp, err := conv.conn.NewSession(openCtx, acpsdk.NewSessionRequest{
		Meta:                  meta,
		Cwd:                   launchCfg.WorkspacePath,
		AdditionalDirectories: additional,
		McpServers:            mcpServers,
	})
	d.logStartStage(launchCfg, "session_new", sessionStarted, err)
	if err == nil {
		conv.rememberSession(sessionParams{cwd: launchCfg.WorkspacePath, additional: additional, mcpServers: mcpServers, meta: meta})
	}
	if err != nil {
		return normalizeACPError("ACP session/new", err)
	}
	if resp.SessionId == "" {
		return errors.New("ACP session/new returned no session id")
	}
	modeFor, optionsFor, permissionFor := d.sessionPolicy(launchCfg, init)
	conv.start(
		string(resp.SessionId), d.sessionCapabilities(init),
		modeFor, optionsFor, permissionFor,
		settings.Approval, d.cfg.ValidateTurnSettings, d.suppressedModeOptions(resp.ConfigOptions),
		conv.legacyWire.modelState(), d.sessionModes(resp.Modes),
	)
	if d.cfg.EncodeProviderConversationID != nil {
		conv.setReportedProviderConversationID(d.cfg.EncodeProviderConversationID(string(resp.SessionId)))
	}
	conv.setSessionPreamble(d.sessionPreamble(launchCfg))
	if err := d.applyLaunchSessionOptions(ctx, conv, launchCfg); err != nil {
		return errors.Errorf("configure ACP session: %w", err)
	}
	settingsStarted := time.Now()
	err = conv.applyTurnSettings(ctx, settings)
	d.logStartStage(launchCfg, "initial_settings", settingsStarted, err)
	if err != nil {
		// Initial model and permission mode may have been applied via launch-time
		// flags (e.g. kimchiacp passes --model, --auto, --yolo). An agent that
		// does not implement the runtime ACP setters returns -32601; tolerate it
		// at session start so those bindings can still open a session.
		if !errors.Is(err, ErrACPSetterUnsupported) {
			return errors.Errorf("configure ACP session: %w", err)
		}
	}
	return nil
}

// applyLaunchSessionOptions sets the binding's session-scoped config options.
// A persistent-host reconnect skips it: that provider session already has them.
func (d *Driver) applyLaunchSessionOptions(ctx context.Context, conv *conversation, cfg LaunchConfig) error {
	if d.cfg.LaunchSessionOptions == nil {
		return nil
	}
	return conv.applySessionOptions(ctx, d.cfg.LaunchSessionOptions(cfg))
}

func (d *Driver) sessionPreamble(cfg LaunchConfig) []acpsdk.ContentBlock {
	if d.cfg.SessionPreamble == nil {
		return nil
	}
	return d.cfg.SessionPreamble(cfg)
}

// maxStartStageErrorBytes bounds the error text one start-stage line carries.
const maxStartStageErrorBytes = 512

// minRedactedValueBytes is the shortest env value the start-stage error
// redacts by value. Shorter values are flags and IDs such as AO_DESKTOP_APP=1
// or issue "1": swapping them out corrupts status codes, versions, and the
// long tokens the opaque rule would otherwise mask whole.
const minRedactedValueBytes = 8

// startStageIdentityEnv names session env that identifies the session rather
// than holding a secret. Its values can be long paths or IDs, and the line
// prints the session ID anyway. Other AO_* keys, such as browser tokens, are
// still redacted.
var startStageIdentityEnv = map[string]bool{
	"AO_SESSION_ID": true,
	"AO_PROJECT_ID": true,
	"AO_ISSUE_ID":   true,
	"AO_DATA_DIR":   true,
	"AO_RUN_FILE":   true,
}

// logStartStage records one start stage. A reconnect-only check that finds no
// host is an expected outcome, and a tolerated error does not fail the start,
// so both stay at INFO; other failures log a redacted cause at WARN.
func (d *Driver) logStartStage(cfg LaunchConfig, stage string, started time.Time, err error) {
	attrs := []any{
		"sessionID", cfg.SessionID,
		"harness", d.cfg.Harness,
		"stage", stage,
		"duration", time.Since(started),
	}
	tolerated := toleratedStartStageError(stage, err)
	if err != nil && !tolerated {
		recordACPFailure(d.cfg.Harness, stage, err)
	}
	level := slog.LevelWarn
	if tolerated {
		level = slog.LevelInfo
	}
	switch {
	case err == nil:
		d.log.Info("chat: ACP start stage", append(attrs, "outcome", "ok")...)
	case errors.Is(err, ports.ErrChatHostNotRunning):
		d.log.Info("chat: ACP start stage", append(attrs, "outcome", "host_not_running")...)
	default:
		d.log.Log(context.Background(), level, "chat: ACP start stage", append(attrs, "outcome", "error", "error", startStageError(err, cfg.Env, cfg.secrets.snapshot()))...)
	}
}

// secretEnvName matches env names that hold credentials.
var secretEnvName = regexp.MustCompile(`(?i)token|secret|passw|api_?key|access_?key|private_?key|credential|capabilit|auth`)

// launchSecrets records credential values a start prepared at launch, such as
// rotated tokens, that are absent from LaunchConfig.Env. Copies of a
// LaunchConfig share one record, so every later stage of the start redacts
// them. Only credential-named keys are kept: the prepared env also carries
// short flags such as "1" that would corrupt unrelated text.
type launchSecrets struct {
	mu     sync.Mutex
	values map[string]string
}

func (s *launchSecrets) add(env map[string]string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, value := range env {
		if value == "" || !secretEnvName.MatchString(key) {
			continue
		}
		if s.values == nil {
			s.values = make(map[string]string)
		}
		s.values[value] = value
	}
}

func (s *launchSecrets) snapshot() map[string]string {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return maps.Clone(s.values)
}

// startStageError renders a start failure for the daemon log. Launch errors
// can echo provider output, so configured env values and credential-shaped
// text are removed first. A long error is cut at a rune boundary so the
// result, ellipsis included, stays within maxStartStageErrorBytes.
func startStageError(err error, env, prepared map[string]string) string {
	secrets := make(map[string]string, len(env))
	for key, value := range env {
		if len(value) >= minRedactedValueBytes && !startStageIdentityEnv[strings.ToUpper(key)] {
			secrets[key] = value
		}
	}
	for value := range prepared {
		if len(value) >= minRedactedValueBytes {
			secrets["\x00prepared:"+value] = value
		}
	}
	// Values are swapped before the pattern rules run: scrubbing first could
	// rewrite part of a secret (an opaque run or a URL inside it) so the
	// literal swap would miss the pieces left over.
	text := lifecyclelog.ScrubCredentials(agentlaunch.RedactValues(err.Error(), secrets))
	if len(text) <= maxStartStageErrorBytes {
		return text
	}
	const ellipsis = "…"
	cut := maxStartStageErrorBytes - len(ellipsis)
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut] + ellipsis
}

// Reconnect attaches to a surviving provider without launching a replacement.
func (d *Driver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	cfg.ReconnectOnly = true
	return d.Resume(ctx, cfg)
}

// Resume reconnects to the stored ACP session. When the agent advertises
// session/load, AO uses it to recover both provider context and the normalized
// transcript; resume-only agents recover context but explicitly report that no
// typed history replay is available.
func (d *Driver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	if cfg.ProviderConversationID == "" {
		return nil, errors.Errorf("%w: no stored ACP session id", ports.ErrChatResumeFailed)
	}
	if err := d.checkNoFileEdits(cfg.NoFileEdits, cfg.ReadOnly); err != nil {
		return nil, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}
	reportedProviderConversationID := cfg.ProviderConversationID
	if d.cfg.DecodeProviderConversationID != nil {
		providerConversationID, err := d.cfg.DecodeProviderConversationID(cfg.ProviderConversationID)
		if err != nil {
			return nil, err
		}
		cfg.ProviderConversationID = providerConversationID
	}
	if !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", cfg.WorkspacePath)
	}
	if d.cfg.ValidateTurnSettings != nil {
		if err := d.cfg.ValidateTurnSettings(cfg.Permissions, ports.ChatTurnSettings{
			Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions,
		}); err != nil {
			return nil, errors.Errorf("%w: validate ACP session settings: %w", ports.ErrChatResumeFailed, err)
		}
	}
	launchCfg := LaunchConfig{
		SessionID: cfg.SessionID, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath,
		Env:   cfg.Env,
		Model: cfg.Model, Permissions: cfg.Permissions, SystemPrompt: cfg.SystemPrompt,
		ReadOnly:        cfg.ReadOnly,
		NoFileEdits:     cfg.NoFileEdits,
		ProviderScopeID: cfg.ProviderScopeID,
		ReconnectOnly:   cfg.ReconnectOnly,
		// The connect below spawns a fresh process, so a resumed conversation's
		// provider-side history has to be reachable from the new process home.
		ProviderConversationID: cfg.ProviderConversationID,
		SkillSessionID:         ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID),
		PromptSuggestions:      cfg.PromptSuggestions,
		RequireHistory:         cfg.RequireHistory,
		secrets:                &launchSecrets{},
	}
	if err := d.checkReadOnly(launchCfg); err != nil {
		return nil, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}
	conv, init, live, err := d.connect(ctx, launchCfg, cfg.PrepareEnv)
	if err != nil {
		return nil, err
	}
	if live != nil {
		if live.SessionID != cfg.ProviderConversationID {
			conv.discard()
			return nil, errors.Errorf("%w: persistent ACP session %q does not match %q",
				ports.ErrChatRecoveryInconclusive, live.SessionID, cfg.ProviderConversationID)
		}
		var setup struct {
			ConfigOptions []acpsdk.SessionConfigOption `json:"configOptions,omitempty"`
			Modes         *acpsdk.SessionModeState     `json:"modes,omitempty"`
			Models        *legacySessionModelState     `json:"models,omitempty"`
		}
		if len(live.SessionResult) == 0 {
			conv.discard()
			return nil, errors.Errorf("%w: persistent ACP session has no setup response", ports.ErrChatRecoveryInconclusive)
		}
		if decodeErr := json.Unmarshal(live.SessionResult, &setup); decodeErr != nil {
			conv.discard()
			return nil, errors.Errorf("%w: decode persistent ACP session: %w", ports.ErrChatRecoveryInconclusive, decodeErr)
		}
		if d.cfg.ValidateTurnSettings != nil {
			if err := d.cfg.ValidateTurnSettings(ports.PermissionMode(live.InitialPermissions), ports.ChatTurnSettings{
				Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions,
			}); err != nil {
				conv.discard()
				return nil, errors.Errorf("%w: live ACP launch settings: %w", ports.ErrChatRecoveryInconclusive, err)
			}
		}
		desiredAOMCPURL := aoHTTPMCPURL(cfg.MCPServers)
		staleAOMCP := live.AOMCPURL != "" && live.AOMCPURL != desiredAOMCPURL
		canRestore := supportsSessionRestore(init) && !d.cfg.LoadLosesContext
		conv.liveState = live
		conv.hasDurableTurns = cfg.HasPriorTurns
		if staleAOMCP && canRestore {
			conv.staleAOMCP = true
		}
		// The host opened the session for an earlier daemon. Record how, as the
		// cold-resume path does, so a rollback can reopen it in place rather than
		// stopping the provider.
		if params, paramsErr := d.resumeSessionParams(conv, launchCfg, cfg, init); paramsErr == nil {
			conv.rememberSession(params)
		} else {
			d.log.Warn("chat: ACP session parameters unknown after reattach; a rollback will restart the provider",
				"sessionID", launchCfg.SessionID, "error", paramsErr)
		}
		// The adapter announced its commands once, to the controller that set
		// the session up. Without the host's copy a reattached chat has no
		// slash commands until the provider happens to send a new catalog.
		if len(live.AvailableCommands) > 0 {
			var commands []acpsdk.AvailableCommand
			if json.Unmarshal(live.AvailableCommands, &commands) == nil {
				conv.replaceAvailableCommands(commands)
			}
		}
		// The children the agent announced before the restart, so their later
		// frames still file under their launches. Restored before the reader
		// gate opens, ahead of any frame.
		conv.restoreAnnouncedSubagents(live.ClientState)
		modeFor, optionsFor, permissionFor := d.sessionPolicy(launchCfg, init)
		conv.start(
			cfg.ProviderConversationID, d.sessionCapabilities(init),
			modeFor, optionsFor, permissionFor,
			cfg.Permissions, d.cfg.ValidateTurnSettings, d.suppressedModeOptions(setup.ConfigOptions),
			setup.Models, d.sessionModes(setup.Modes),
		)
		conv.setReportedProviderConversationID(reportedProviderConversationID)
		conv.initialPermission = ports.PermissionMode(live.InitialPermissions)
		conv.setSessionPreamble(d.sessionPreamble(launchCfg))
		// The snapshot's current values are the agent's launch defaults; the
		// provider process is in the state these restored settings describe.
		conv.markSettingsApplied(ports.ChatTurnSettings{Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions})
		if staleAOMCP && canRestore && !live.ActivePrompt && !live.ActiveCompaction && live.PendingResultEventID == "" {
			if conv.hibernationCheck != nil && conv.proc.gate != nil {
				conv.proc.gate.Open()
			}
			canHibernate, checkErr := conv.CanHibernate(ctx)
			if checkErr != nil {
				d.log.Warn("chat: ACP background work check inconclusive before stale AO MCP retirement; keeping host live",
					"sessionID", launchCfg.SessionID, "error", checkErr)
			}
			if checkErr == nil && canHibernate {
				if err := conv.Hibernate(); err != nil {
					return nil, errors.Errorf("%w: stop ACP host with stale AO MCP endpoint: %w", ports.ErrChatRecoveryInconclusive, err)
				}
				if cfg.ReconnectOnly {
					return nil, errors.Errorf("%w: %w", ports.ErrChatHostNotRunning, ports.ErrChatLaunchChanged)
				}
				conv, init, live, err = d.connect(ctx, launchCfg, cfg.PrepareEnv)
				if err != nil {
					return nil, err
				}
				if live != nil {
					conv.discard()
					return nil, errors.Errorf("%w: ACP host reattached unexpectedly after stale AO MCP shutdown", ports.ErrChatRecoveryInconclusive)
				}
				return d.resumeSession(ctx, conv, init, launchCfg, cfg, reportedProviderConversationID)
			}
		}
		return conv, nil
	}
	return d.resumeSession(ctx, conv, init, launchCfg, cfg, reportedProviderConversationID)
}

// resumeSessionParams is how a resumed session is opened: the same directories,
// MCP servers and metadata resumeSession sends.
func (d *Driver) resumeSessionParams(
	conv *conversation,
	launchCfg LaunchConfig,
	cfg ports.ChatResumeConfig,
	init acpsdk.InitializeResponse,
) (sessionParams, error) {
	additional, err := d.sessionDirectories(launchCfg, cfg.AdditionalDirectories, init)
	if err != nil {
		return sessionParams{}, err
	}
	mcpServers, err := normalizeMCPServersWithBrowserCapability(cfg.MCPServers, init.AgentCapabilities.McpCapabilities, conv.browserCapability(launchCfg.Env))
	if err != nil {
		return sessionParams{}, err
	}
	var meta map[string]any
	if d.cfg.SessionMeta != nil {
		meta = d.cfg.SessionMeta(launchCfg)
	}
	return sessionParams{cwd: cfg.WorkspacePath, additional: additional, mcpServers: mcpServers, meta: meta}, nil
}

func (d *Driver) resumeSession(
	ctx context.Context,
	conv *conversation,
	init acpsdk.InitializeResponse,
	launchCfg LaunchConfig,
	cfg ports.ChatResumeConfig,
	reportedProviderConversationID string,
) (ports.ChatConversation, error) {
	if !supportsSessionRestore(init) {
		conv.discard()
		return nil, errors.Errorf("%w: ACP agent supports neither session/load nor session/resume", ports.ErrChatResumeFailed)
	}
	if d.cfg.LoadLosesContext {
		conv.discard()
		return nil, errors.Errorf("%w: %s does not restore a conversation's context after its process exits", ports.ErrChatResumeFailed, d.cfg.Harness)
	}
	additional, err := d.sessionDirectories(launchCfg, cfg.AdditionalDirectories, init)
	if err != nil {
		conv.discard()
		if isACPAuthRequired(err) {
			return nil, normalizeACPError("ACP session/resume", err)
		}
		return nil, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}
	mcpServers, err := normalizeMCPServersWithBrowserCapability(cfg.MCPServers, init.AgentCapabilities.McpCapabilities, conv.browserCapability(launchCfg.Env))
	if err != nil {
		conv.discard()
		return nil, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}

	timeout := d.handshakeTimeout
	if d.host != nil && d.host.ResumeTimeout > 0 {
		timeout = d.host.ResumeTimeout
	}
	resumeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	meta := map[string]any(nil)
	if d.cfg.SessionMeta != nil {
		meta = d.cfg.SessionMeta(launchCfg)
	}
	conv.rememberSession(sessionParams{cwd: cfg.WorkspacePath, additional: additional, mcpServers: mcpServers, meta: meta})
	var configOptions []acpsdk.SessionConfigOption
	var modes *acpsdk.SessionModeState
	var historyConversation *refreshableConversation
	if init.AgentCapabilities.LoadSession {
		historyConversation = newRefreshableConversation(conv, acpsdk.LoadSessionRequest{
			Meta:                  meta,
			SessionId:             acpsdk.SessionId(cfg.ProviderConversationID),
			Cwd:                   cfg.WorkspacePath,
			AdditionalDirectories: additional,
			McpServers:            mcpServers,
		})
		historyConversation.closeBeforeReload = d.cfg.CloseSessionBeforeReload &&
			init.AgentCapabilities.SessionCapabilities.Close != nil
		loadStarted := time.Now()
		resp, err := historyConversation.loadHistory(resumeCtx)
		end := conv.endOf(resumeCtx)
		d.logStartStage(launchCfg, "session_load", loadStarted, err)
		if err != nil {
			if cfg.FreshIfMissing && !cfg.ReconnectOnly && isACPResourceNotFound(err) {
				return d.resumeFresh(ctx, conv, init, launchCfg, cfg, additional, mcpServers)
			}
			conv.discard()
			return nil, resumeLoadError(end, err)
		}
		configOptions = resp.ConfigOptions
		modes = resp.Modes
	} else {
		resumeStarted := time.Now()
		resp, err := conv.conn.ResumeSession(resumeCtx, acpsdk.ResumeSessionRequest{
			Meta:                  meta,
			SessionId:             acpsdk.SessionId(cfg.ProviderConversationID),
			Cwd:                   cfg.WorkspacePath,
			AdditionalDirectories: additional,
			McpServers:            mcpServers,
		})
		end := conv.endOf(resumeCtx)
		d.logStartStage(launchCfg, "session_resume", resumeStarted, err)
		if err != nil {
			if cfg.FreshIfMissing && !cfg.ReconnectOnly && isACPResourceNotFound(err) {
				return d.resumeFresh(ctx, conv, init, launchCfg, cfg, additional, mcpServers)
			}
			conv.discard()
			return nil, resumeSessionError(end, err)
		}
		configOptions = resp.ConfigOptions
		modes = resp.Modes
	}
	if !init.AgentCapabilities.LoadSession {
		if err := d.replayNativeHistory(resumeCtx, conv, launchCfg, cfg.ProviderConversationID); err != nil {
			conv.discard()
			return nil, errors.Errorf("%w: native history: %w", ports.ErrChatResumeFailed, err)
		}
	}
	conv.hasDurableTurns = cfg.HasPriorTurns
	modeFor, optionsFor, permissionFor := d.sessionPolicy(launchCfg, init)
	conv.start(
		cfg.ProviderConversationID, d.sessionCapabilities(init),
		modeFor, optionsFor, permissionFor,
		cfg.Permissions, d.cfg.ValidateTurnSettings, d.suppressedModeOptions(configOptions),
		conv.legacyWire.modelState(), d.sessionModes(modes),
	)
	conv.setReportedProviderConversationID(reportedProviderConversationID)
	// Standing context is process input, not transcript history, so a resumed
	// conversation must receive it again even though the provider recovers the
	// messages itself.
	conv.setSessionPreamble(d.sessionPreamble(launchCfg))
	if err := d.applyLaunchSessionOptions(ctx, conv, launchCfg); err != nil {
		conv.discard()
		return nil, errors.Errorf("%w: configure ACP session: %w", ports.ErrChatResumeFailed, usageLimitedOr(err))
	}
	if err := conv.applyRestoredSettings(ctx, ports.ChatTurnSettings{Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions}); err != nil {
		if !errors.Is(err, ErrACPSetterUnsupported) {
			conv.discard()
			return nil, errors.Errorf("%w: configure ACP session: %w", ports.ErrChatResumeFailed, usageLimitedOr(err))
		}
	}
	if historyConversation != nil {
		return historyConversation, nil
	}
	return conv, nil
}

// resumeFresh opens a new provider session in place of a stored one the
// provider reports does not exist. Only a newly spawned provider reaches it: a
// surviving host that still holds the session is reattached before any reload.
// The caller's FreshIfMissing asserts the stored conversation never started, so
// no history is lost; the returned conversation reports the new id.
func (d *Driver) resumeFresh(
	ctx context.Context,
	conv *conversation,
	init acpsdk.InitializeResponse,
	launchCfg LaunchConfig,
	cfg ports.ChatResumeConfig,
	additional []string,
	mcpServers []acpsdk.McpServer,
) (ports.ChatConversation, error) {
	settings := ports.ChatTurnSettings{Model: cfg.Model, Effort: cfg.Effort, Approval: cfg.Permissions}
	if err := d.openNewSession(ctx, conv, init, launchCfg, settings, additional, mcpServers); err != nil {
		conv.discard()
		return nil, errors.Errorf("%w: start fresh in place of missing ACP session: %w", ports.ErrChatResumeFailed, err)
	}
	d.log.Info("chat: ACP session missing; started fresh",
		"sessionID", cfg.SessionID, "harness", d.cfg.Harness)
	return conv, nil
}

func (d *Driver) connect(
	ctx context.Context,
	cfg LaunchConfig,
	prepareEnv func(context.Context) (map[string]string, error),
) (*conversation, acpsdk.InitializeResponse, *persistenthost.ACPState, error) {
	if cfg.ReconnectOnly && (cfg.DataDir == "" || cfg.SessionID == "") {
		return nil, acpsdk.InitializeResponse{}, nil, ports.ErrChatHostNotRunning
	}
	if cfg.secrets == nil {
		cfg.secrets = &launchSecrets{}
	}
	processStarted := time.Now()
	proc, err := d.openProcess(ctx, cfg, prepareEnv)
	d.logStartStage(cfg, "process_open", processStarted, err)
	if err != nil {
		return nil, acpsdk.InitializeResponse{}, nil, err
	}
	initializeStarted := time.Now()
	conv, init, state, err := d.initialize(ctx, cfg, proc)
	d.logStartStage(cfg, "initialize", initializeStarted, err)
	reopen := func(stage string) (*conversation, acpsdk.InitializeResponse, *persistenthost.ACPState, error) {
		proc, err := d.openProcess(ctx, cfg, prepareEnv)
		if err != nil {
			return nil, acpsdk.InitializeResponse{}, nil, err
		}
		started := time.Now()
		conv, init, state, err := d.initialize(ctx, cfg, proc)
		d.logStartStage(cfg, stage, started, err)
		return conv, init, state, err
	}
	if errors.Is(err, errHostNeverStarted) {
		// Nothing to recover: stop the host so it does not block every later
		// start, then start the agent afresh, which reloads the conversation.
		d.log.Info("chat: ACP host never finished starting; replacing it", "sessionID", cfg.SessionID, "harness", d.cfg.Harness)
		if stopErr := proc.terminate(); stopErr != nil {
			return nil, acpsdk.InitializeResponse{}, nil, errors.Errorf(
				"%w: stop ACP host that never finished starting: %w", ports.ErrChatRecoveryInconclusive, stopErr)
		}
		if cfg.ReconnectOnly {
			return nil, acpsdk.InitializeResponse{}, nil, ports.ErrChatHostNotRunning
		}
		return reopen("initialize_replaced")
	}
	if err == nil || !d.cfg.RetryStartupExit || proc.reconnected || !isACPPeerDisconnected(err) {
		return conv, init, state, err
	}
	// Some agents exit during a cold first handshake (pi-acp while its
	// background daemon comes up); a second start finds it running.
	d.log.Info("chat: ACP agent exited during its first handshake; starting it once more",
		"sessionID", cfg.SessionID, "harness", d.cfg.Harness, "error", err)
	select {
	case <-time.After(startupRetryDelay):
	case <-ctx.Done():
		// The caller classifies by its context: a retry wait cut short by the
		// spawn's deadline is a timeout, not the agent's exit.
		return nil, acpsdk.InitializeResponse{}, nil, errors.Join(ctx.Err(), err)
	}
	return reopen("initialize_retry")
}

// errHostNeverStarted is a reattached persistent host that holds no session.
var errHostNeverStarted = errors.New("persistent ACP host never finished starting")

// startupRetryDelay lets an exited agent release its host before the retry.
const startupRetryDelay = 500 * time.Millisecond

// isACPPeerDisconnected reports a request unanswered because the agent exited.
func isACPPeerDisconnected(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return false
	}
	data, _ := requestErr.Data.(map[string]any)
	reason, _ := data["error"].(string)
	// The handshake can also fail writing to the gone process's input.
	for _, gone := range []string{"peer disconnected", "io: read/write on closed pipe", "broken pipe", "file already closed"} {
		if strings.Contains(reason, gone) {
			return true
		}
	}
	return false
}

func (d *Driver) initialize(
	ctx context.Context,
	cfg LaunchConfig,
	proc *process,
) (*conversation, acpsdk.InitializeResponse, *persistenthost.ACPState, error) {
	conv := newConversation(
		proc, d.log, cfg.ProviderScopeID, d.cfg.ClientExtension, d.clientExtensionAliases(),
	)
	conv.backgroundObserved.SessionID = string(cfg.SessionID)
	conv.backgroundObserved.Store = backgroundtasks.NewFileStore(cfg.DataDir)
	conv.backgroundObserved.Log = d.log
	conv.harness = d.cfg.Harness
	conv.noFileEdits = cfg.NoFileEdits
	conv.workDir = cfg.WorkspacePath
	if cfg.NoFileEdits {
		conv.writableDir = sessionartifacts.Dir(cfg.DataDir, ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID))
	}
	conv.suppressSessionModes = d.cfg.SuppressSessionModes
	conv.resetsConversation = d.cfg.ResetsConversation
	conv.steering = steeringFor(d.cfg)
	if external := conv.steering.external; external != nil && external.Open != nil {
		conv.steerChannel = external.Open(cfg)
	}
	conv.onAuthRejected = d.cfg.OnAuthRejected
	conv.promptResponseFailure = d.cfg.PromptResponseFailure
	conv.fixedAgentMode = d.cfg.FixedAgentMode
	conv.emptyTurnNotice = d.cfg.EmptyTurnNotice
	conv.promptFailureCode = d.cfg.PromptFailureCode
	conv.sessionPromptResponseFailure = d.cfg.SessionPromptResponseFailure
	conv.promptErrorFailure = d.cfg.PromptErrorFailure
	if d.cfg.LaunchPromptErrorTracker != nil {
		conv.promptErrorTracker = d.cfg.LaunchPromptErrorTracker(cfg)
	}
	conv.sessionCloseWait = d.cfg.SessionCloseWait
	conv.hibernationCheck = d.cfg.CanHibernate
	conv.storedSubagents, conv.storedLaunch = d.cfg.StoredSubagents, cfg
	conv.rollback, conv.rollbackLaunch = d.cfg.Rollback, cfg
	conv.subagentJournal, conv.journalLaunch = d.cfg.SubagentJournal, cfg
	if d.cfg.RewriteUpdates != nil {
		conv.rewriteUpdate = d.cfg.RewriteUpdates()
	}
	if d.cfg.SubagentRecords != nil && cfg.WorkspacePath != "" {
		conv.subagentRecords, conv.subagentRecordEnv, conv.subagentRecordCwd = d.cfg.SubagentRecords, cfg.Env, cfg.WorkspacePath
	}
	conv.spawnedSubagents = d.cfg.SpawnedSubagents
	conv.announcedSubagents = d.cfg.AnnouncedSubagents
	if conv.announcedSubagents != nil && proc.acpState != nil && proc.acpState.KeepsClientState {
		conv.rememberAnnouncedSubagents(func(ctx context.Context, params any) error {
			return conv.conn.NotifyExtension(ctx, persistenthost.ACPClientStateMethod, params)
		})
	}
	conv.backgroundTasks = d.cfg.BackgroundTasks
	if watch := d.cfg.WatchBackgroundTasks; watch != nil {
		conv.backgroundTasks = func(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
			tasks, watching, err := watch(ctx, conn, id)
			conv.awaitingNativeTasks.Store(watching && errors.Is(err, ports.ErrBackgroundTasksPartial))
			conv.backgroundWatching.Store(watching)
			return tasks, err
		}
	}
	if d.cfg.ChildSessions != nil && cfg.WorkspacePath != "" {
		conv.childSessions, conv.childEnv, conv.childCwd = d.cfg.ChildSessions, cfg.Env, cfg.WorkspacePath
	}
	conv.stopBackgroundTask = d.cfg.StopBackgroundTask
	conv.backgroundTaskOutput = d.cfg.BackgroundTaskOutput
	conv.mcpSignIn = d.cfg.MCPSignIn
	conv.mcpToggle = d.cfg.MCPToggle
	conv.decodeConversationID = d.cfg.DecodeProviderConversationID
	conv.historyNotice = d.cfg.HistoryNotice
	conv.agentNotice = d.cfg.AgentNotice
	conv.compactionMessage = d.cfg.CompactionMessage
	conv.hideCommand = d.cfg.HideCommand
	conv.historyUserChunkIsMessage = d.cfg.HistoryUserChunkIsMessage
	conv.historyReconciler = d.cfg.HistoryReconciler
	conv.plansSpanTurns = d.cfg.PlansSpanTurns
	conv.toolsOutliveTurn = d.cfg.ToolsOutliveTurn
	conv.pendingQuestionFallback = d.cfg.PendingQuestionFallback
	conv.requireAdvertised = d.cfg.RequireAdvertisedOptions
	if d.cfg.ServedModel != nil {
		servedModel := d.cfg.ServedModel
		conv.servedModel = func(ctx context.Context, sessionID, selectedModel string) (string, string) {
			return servedModel(ctx, cfg, sessionID, selectedModel)
		}
	}
	conv.splitModelVariant = d.cfg.SplitModelVariant
	if d.cfg.ValidateModel != nil {
		validateModel := d.cfg.ValidateModel
		conv.validateModel = func(ctx context.Context, model string) error {
			return validateModel(ctx, cfg, model)
		}
	}
	if proc.reconnected {
		state := proc.acpState
		if state == nil || state.SessionID == "" {
			// The host's first handshake was cut short (a daemon stopped mid-start).
			conv.discard()
			return nil, acpsdk.InitializeResponse{}, nil, errHostNeverStarted
		}
		if len(state.InitializeResult) == 0 || len(state.SessionResult) == 0 {
			conv.discard()
			return nil, acpsdk.InitializeResponse{}, nil, errors.Errorf(
				"%w: persistent ACP host has incomplete reconnect state", ports.ErrChatRecoveryInconclusive)
		}
		var init acpsdk.InitializeResponse
		if err := json.Unmarshal(state.InitializeResult, &init); err != nil {
			conv.discard()
			return nil, acpsdk.InitializeResponse{}, nil, errors.Errorf(
				"%w: decode persistent ACP initialize: %w", ports.ErrChatRecoveryInconclusive, err)
		}
		if d.cfg.ValidateInitialize != nil {
			if err := d.cfg.ValidateInitialize(init); err != nil {
				conv.discard()
				return nil, acpsdk.InitializeResponse{}, nil, errors.Errorf("%w: %w", ports.ErrChatDriverIncompatible, err)
			}
		}
		conv.canDeleteFork = init.AgentCapabilities.SessionCapabilities.Delete != nil
		conv.handshake = init
		return conv, init, state, nil
	}

	initCtx, cancel := context.WithTimeout(ctx, d.handshakeTimeout)
	defer cancel()
	airCapabilities := []string{"sessionFailure"}
	if d.cfg.AsyncTasks {
		airCapabilities = append(airCapabilities, "asyncTasks")
	}
	capabilityMeta := clientCapabilityMeta(d.cfg.Harness, airCapabilities)
	if d.cfg.SpawnedSubagents != nil {
		// The subagents extension: the agent announces each child and streams
		// its work under the child's session (see spawned_subagents.go).
		capabilityMeta["subagents"] = true
	}
	if d.cfg.AnnouncedSubagents != nil && d.cfg.AnnouncedSubagents.SessionUpdates {
		conv.legacyWire.advertiseClientCapability(sessionSubagentCapabilityID, map[string]any{})
	}
	if d.cfg.Harness == domain.HarnessClaudeCode {
		conv.legacyWire.advertiseClientCapability("session", map[string]any{"compaction": map[string]any{}})
	}
	init, err := conv.conn.Initialize(initCtx, acpsdk.InitializeRequest{
		Meta: map[string]any{
			persistenthost.ACPInitialPermissionsMetaKey: string(ports.NormalizePermissionMode(cfg.Permissions)),
		},
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		ClientInfo: &acpsdk.Implementation{
			Name:    "agent-orchestrator",
			Title:   pointer("Agent Orchestrator"),
			Version: "0.1.0",
		},
		ClientCapabilities: acpsdk.ClientCapabilities{
			Meta: capabilityMeta,
			Elicitation: &acpsdk.ElicitationCapabilities{
				Form: &acpsdk.ElicitationFormCapabilities{},
				Url:  &acpsdk.ElicitationUrlCapabilities{},
			},
			PlanCapabilities: &acpsdk.PlanCapabilities{},
		},
	})
	end := conv.endOf(initCtx)
	if err != nil {
		conv.discard()
		err = initializeError(end, err)
		if cfg.ProviderConversationID != "" && errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			err = errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
		}
		return nil, acpsdk.InitializeResponse{}, nil, err
	}
	if d.cfg.ValidateInitialize != nil {
		if err := d.cfg.ValidateInitialize(init); err != nil {
			conv.discard()
			return nil, acpsdk.InitializeResponse{}, nil, errors.Errorf("%w: %w", ports.ErrChatDriverIncompatible, err)
		}
	}
	conv.canDeleteFork = init.AgentCapabilities.SessionCapabilities.Delete != nil
	conv.handshake = init
	if d.cfg.AfterInitialize != nil {
		if proc.initialLaunch != nil {
			cfg.ResolvedBinary = proc.initialLaunch.Command
			cfg.Env = proc.initialLaunch.Env
			proc.initialLaunch = nil
		}
		if err := d.cfg.AfterInitialize(ctx, conv.conn, init, cfg); err != nil {
			conv.discard()
			return nil, acpsdk.InitializeResponse{}, nil, normalizeACPError("ACP after initialize", err)
		}
	}
	return conv, init, nil, nil
}

func (d *Driver) connectProcess(
	ctx context.Context,
	cfg LaunchConfig,
	prepareEnv func(context.Context) (map[string]string, error),
) (*process, error) {
	// Ownership is stable across app upgrades and mutable model/approval choices.
	// An adopted provider keeps its original launch environment and instructions;
	// changes to those take effect only when the provider is explicitly replaced.
	ownerParts := []string{filepath.Clean(cfg.WorkspacePath), string(d.cfg.Harness), cfg.ProviderScopeID}
	if cfg.NoFileEdits {
		// Edit denial is fixed at launch: a host started with edits is never
		// adopted for a session that may not edit files (and the reverse).
		// Only set for such sessions, so every other host keeps its identity.
		ownerParts = append(ownerParts, "no-file-edits")
	}
	owner, _ := json.Marshal(ownerParts)
	identity := fmt.Sprintf("%x", sha256.Sum256(owner))
	var preparedBrowserCapability string
	var initialLaunch *Launch
	hostConfig := persistenthost.Config{
		SessionID: string(cfg.SessionID), DataDir: cfg.DataDir, Workdir: cfg.WorkspacePath,
		Protocol: persistenthost.ProtocolACP, OwnershipFingerprint: identity,
		ReconnectOnly: cfg.ReconnectOnly,
		Prepare: func(prepareCtx context.Context) (persistenthost.PreparedProvider, error) {
			if prepareEnv != nil {
				env, err := prepareEnv(prepareCtx)
				if err != nil {
					return persistenthost.PreparedProvider{}, err
				}
				cfg.Env = env
				cfg.secrets.add(env)
			}
			preparedBrowserCapability = cfg.Env["AO_BROWSER_CAPABILITY"]
			// Binary resolution, generated provider files, and credential rotation
			// are launch-only effects. None run when reconnecting to a live host.
			launch, err := d.launch(prepareCtx, cfg)
			cfg.secrets.add(launch.Env)
			if err != nil {
				return persistenthost.PreparedProvider{}, err
			}
			if launch.Command == "" {
				return persistenthost.PreparedProvider{}, errors.Errorf("%w: ACP launch command is empty", ports.ErrChatDriverUnavailable)
			}
			if d.cfg.AfterInitialize != nil {
				initialLaunch = &launch
			}
			return persistenthost.PreparedProvider{
				ShareClaude: launch.ShareClaude,
				Env:         processenv.Merge(launch.Env),
				Argv:        append([]string{launch.Command}, launch.Args...),
			}, nil
		},
	}
	transport, err := d.connectHost(ctx, hostConfig)
	if err != nil {
		if errors.Is(err, persistenthost.ErrNotRunning) {
			return nil, ports.ErrChatHostNotRunning
		}
		if errors.Is(err, persistenthost.ErrOwnershipInconclusive) ||
			errors.Is(err, persistenthost.ErrAttached) ||
			errors.Is(err, persistenthost.ErrIncompatible) ||
			errors.Is(err, persistenthost.ErrUnauthorized) {
			return nil, errors.Errorf("%w: persistent ACP host: %w", ports.ErrChatRecoveryInconclusive, err)
		}
		if errors.Is(err, ports.ErrAgentAuthRequired) || errors.Is(err, ports.ErrChatAuthRequired) {
			return nil, errors.Errorf("persistent ACP host: %w", err)
		}
		return nil, errors.Errorf("%w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, err)
	}
	gate := newGatedReader(transport.Stdout, !transport.Reconnected)
	browserCapability := preparedBrowserCapability
	if browserCapability == "" && transport.ACPState != nil {
		browserCapability = transport.ACPState.BrowserCapability
	}
	if browserCapability == "" {
		browserCapability = cfg.Env["AO_BROWSER_CAPABILITY"]
	}
	proc := &process{
		stdin: transport.Stdin, stdout: gate, gate: gate,
		shared: transport.SharedClaude, reconnected: transport.Reconnected,
		browserCapability: browserCapability,
		initialLaunch:     initialLaunch,
		acpState:          transport.ACPState,
	}
	proc.stop = persistentStop(gate, transport.Stdin)
	if d.cfg.QuickStop {
		proc.quickStop.Store(true)
	}
	proc.terminate = persistentTerminate(gate, transport.Stdin, &proc.quickStop, func(shutdownCtx context.Context, quick bool) error {
		if quick {
			return persistenthost.ShutdownQuick(shutdownCtx, cfg.DataDir, string(cfg.SessionID))
		}
		return persistenthost.Shutdown(shutdownCtx, cfg.DataDir, string(cfg.SessionID))
	})
	return proc, nil
}

func cloneCapabilities(in ports.ChatCapabilities) ports.ChatCapabilities {
	out := make(ports.ChatCapabilities, len(in))
	for capability, enabled := range in {
		out[capability] = enabled
	}
	return out
}

// sessionMode returns the binding's mode mapping for the agent that answered
// the handshake.
func (d *Driver) sessionMode(init acpsdk.InitializeResponse) func(ports.PermissionMode) string {
	if d.cfg.SessionModeForAgent != nil {
		if modeFor := d.cfg.SessionModeForAgent(init); modeFor != nil {
			return modeFor
		}
	}
	return d.cfg.SessionMode
}

// clientExtensionAliases adds the steering drain's legacy method name, if it
// has one, to the binding's own aliases so the pinned SDK dispatches it.
func (d *Driver) clientExtensionAliases() map[string]string {
	drain := d.cfg.SteerDrain
	if drain == nil || drain.Method == "" || strings.HasPrefix(drain.Method, "_") {
		return d.cfg.ClientExtensionAliases
	}
	aliases := make(map[string]string, len(d.cfg.ClientExtensionAliases)+1)
	for method, alias := range d.cfg.ClientExtensionAliases {
		aliases[method] = alias
	}
	aliases[drain.Method] = "_" + drain.Method
	return aliases
}

// sessionCapabilities is what a session on the server that answered init can
// do. Rollback is the binding's to grant, since ACP has no method for it.
func (d *Driver) sessionCapabilities(init acpsdk.InitializeResponse) ports.ChatCapabilities {
	caps := conversationCapabilities(d.cfg.Capabilities, init, steeringFor(d.cfg))
	caps[ports.ChatCapabilityRollback] = d.cfg.Rollback.supported(init)
	return caps
}

func conversationCapabilities(
	configured ports.ChatCapabilities,
	init acpsdk.InitializeResponse,
	steer steering,
) ports.ChatCapabilities {
	caps := cloneCapabilities(configured)
	if !supportsSessionRestore(init) {
		caps[ports.ChatCapabilityResume] = false
	}
	caps[ports.ChatCapabilityHistory] = init.AgentCapabilities.LoadSession
	caps[ports.ChatCapabilityFork] = false // ACP has no turn-anchored fork in the pinned SDK.
	caps[ports.ChatCapabilityForkCurrent] = init.AgentCapabilities.SessionCapabilities.Fork != nil &&
		supportsSessionRestore(init)
	if steer.supported(init) {
		caps[ports.ChatCapabilitySteer] = true
	}
	caps[ports.ChatCapabilityImages] = init.AgentCapabilities.PromptCapabilities.Image
	caps[ports.ChatCapabilityEmbeddedContext] = init.AgentCapabilities.PromptCapabilities.EmbeddedContext
	// ResourceLink is a baseline ACP content block rather than an optional prompt
	// capability. Every ACP conversation preserves it natively.
	caps[ports.ChatCapabilityResourceLinks] = true
	// These are facilities AO itself negotiated as the ACP client. An agent that
	// never uses them simply produces no matching events.
	caps[ports.ChatCapabilityElicitation] = true
	caps[ports.ChatCapabilityNestedAgents] = true
	caps[ports.ChatCapabilityTerminalOutput] = true
	return caps
}

func supportsSessionRestore(init acpsdk.InitializeResponse) bool {
	return init.AgentCapabilities.LoadSession ||
		init.AgentCapabilities.SessionCapabilities.Resume != nil
}

func extensionSupported(meta map[string]any, name string) bool {
	extension, ok := meta[name].(map[string]any)
	if !ok {
		return false
	}
	supported, _ := extension["supported"].(bool)
	return supported
}

func pointer[T any](value T) *T { return &value }

// resumeLoadError classifies a failed session/load from the state of the
// resume when the load returned, not after cleanup. As in RefreshHistory: when
// AO's own context ended, the SDK's synthetic -32603 carries that context
// error, not a provider verdict, so it must not read as a history load
// failure. An error the agent itself sent back, a sign-in demand included, is
// its verdict even if the deadline passed as it arrived, so it keeps its own
// error and is marked as the agent's answer.
func resumeLoadError(end requestEnd, err error) error {
	if endedByContext(end, err) {
		return errors.Errorf("%w: ACP session/load: %w: %w", ports.ErrChatResumeFailed, end.context, err)
	}
	return errors.Errorf("%w: %w", ports.ErrChatResumeFailed, normalizeACPLoadError("ACP session/load", markAnswered(end, err)))
}

// initializeError classifies a failed initialize from the state of the request
// when it returned. When AO's own deadline or cancellation ended it, the SDK's
// synthetic -32603 means the agent did not answer in time, not that it refused
// AO's protocol, so the error keeps that context error (a wake retries a
// deadline) and does not read as an incompatible driver.
func initializeError(end requestEnd, err error) error {
	if endedByContext(end, err) {
		if errors.Is(end.context, context.DeadlineExceeded) {
			return errors.Errorf("ACP initialize did not respond: %w: %w", end.context, err)
		}
		return errors.Errorf("ACP initialize: %w: %w", end.context, err)
	}
	if isACPAuthRequired(err) {
		return normalizeACPError("ACP initialize", err)
	}
	return markAnswered(end, errors.Errorf("%w: ACP initialize: %w", ports.ErrChatDriverIncompatible, err))
}

// resumeSessionError classifies a failed session/resume the same way
// resumeLoadError classifies a failed session/load.
func resumeSessionError(end requestEnd, err error) error {
	if endedByContext(end, err) {
		return errors.Errorf("%w: ACP session/resume: %w: %w", ports.ErrChatResumeFailed, end.context, err)
	}
	if isACPAuthRequired(err) {
		return normalizeACPError("ACP session/resume", markAnswered(end, err))
	}
	return errors.Errorf("%w: %w", ports.ErrChatResumeFailed, markAnswered(end, err))
}

// requestEnd is what AO knew when an ACP request returned with an error, which
// tells a failure of AO's own apart from the agent's reply: the SDK builds its
// local failures in the same shape as an agent's -32603.
type requestEnd struct {
	// context is why the request's context had ended (it matches the
	// context's error and any cause set on it), or nil while it was live.
	context error
	// connLost reports that the connection to the agent had already closed,
	// or that a write to it had failed.
	connLost bool
}

// endOf reads the request's state as it returned. connDone is the
// connection's Done channel and writeBroken closes once a write to the agent
// fails. The SDK returns a failed write straight away, before its reader sees
// the connection close.
func endOf(ctx context.Context, connDone, writeBroken <-chan struct{}) requestEnd {
	var end requestEnd
	if err := ctx.Err(); err != nil {
		end.context = err
		if cause := context.Cause(ctx); cause != nil && cause != err { //nolint:errorlint // Cause returns the context's own error when no cause was set.
			end.context = endedContext{err: err, cause: cause}
		}
	}
	select {
	case <-connDone:
		end.connLost = true
	case <-writeBroken:
		end.connLost = true
	default:
	}
	return end
}

// endOf reads how a request on this conversation ended.
func (c *conversation) endOf(ctx context.Context) requestEnd {
	return endOf(ctx, c.conn.Done(), c.legacyWire.writer.broken)
}

// endedContext is a context's error together with the cause set on it. It
// reads as the context error.
type endedContext struct{ err, cause error }

func (e endedContext) Error() string   { return e.err.Error() }
func (e endedContext) Unwrap() []error { return []error{e.err, e.cause} }

// endedByContext reports a request that failed because AO's own context ended.
// The SDK fails such a request with a synthetic error whose data names the
// context's cause (its error when none was set), or its disconnect text when
// the connection closed at the same time, so a reply of the same shape carrying
// other text, such as "model not found" arriving as the deadline passes, is
// still the agent's answer.
func endedByContext(end requestEnd, err error) bool {
	if end.context == nil {
		return false
	}
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return true
	}
	if !sdkMadeRequestError(requestErr) {
		return false
	}
	text := sdkErrorText(requestErr)
	// When the connection closes as the context ends, the SDK reports the
	// disconnect instead, though the context had already run out.
	if sdkDisconnectMessages[text] {
		return true
	}
	var ended endedContext
	if errors.As(end.context, &ended) {
		return text == ended.cause.Error()
	}
	return text == end.context.Error()
}

// sdkErrorText is the "error" text the SDK puts in the data of an error it
// builds, or "" when there is none.
func sdkErrorText(err *acpsdk.RequestError) string {
	data, _ := err.Data.(map[string]any)
	text, _ := data["error"].(string)
	return text
}

// sdkDisconnectMessages are the texts the SDK reports when the peer went away
// before answering. A persistent host relays them unchanged.
var sdkDisconnectMessages = map[string]bool{
	"peer disconnected before response":                              true,
	"peer disconnected while waiting for pre-response notifications": true,
}

// markAnswered marks err as the agent's answer when it is one. Besides errors
// only an agent sends (see agentAnsweredRequest), an error in the shape the
// SDK builds locally is the agent's reply when the SDK had no local reason to
// build it: AO's context had not ended it, the connection was still up, and it
// is not the SDK's disconnect text. A wake does not retry a marked answer, so
// it keeps its meaning even if the wake's own deadline passes during cleanup.
func markAnswered(end requestEnd, err error) error {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return err
	}
	if !sdkMadeRequestError(requestErr) {
		return agentAnsweredError{err: err}
	}
	text := sdkErrorText(requestErr)
	if end.connLost || endedByContext(end, err) || sdkDisconnectMessages[text] {
		return err
	}
	return agentAnsweredError{err: err}
}

// agentAnsweredRequest reports an error the agent sent back, as opposed to one
// the ACP SDK built locally when the request could not complete.
func agentAnsweredRequest(err error) bool {
	var requestErr *acpsdk.RequestError
	return errors.As(err, &requestErr) && !sdkMadeRequestError(requestErr)
}

// isACPAuthRequired reports whether err is the agent telling us the credential
// was refused, so the caller can raise a reauth prompt instead of a generic
// turn failure.
func isACPAuthRequired(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return false
	}
	return requestErr.Code == -32000
}

// acpResourceNotFound is ACP's JSON-RPC "Resource not found" error code. A
// session/load or session/resume for an id the agent never persisted returns it.
const acpResourceNotFound = -32002

func isACPResourceNotFound(err error) bool {
	var requestErr *acpsdk.RequestError
	return errors.As(err, &requestErr) && requestErr.Code == acpResourceNotFound
}

// isACPMethodNotFound reports whether err is a JSON-RPC -32601 "Method not
// found" from the ACP agent. Agents that implement a subset of the protocol
// (e.g. no session/set_mode or session/set_config_option) return this code;
// the driver treats those calls as optional so a minimal agent can still run.
func isACPMethodNotFound(err error) bool {
	var requestErr *acpsdk.RequestError
	return errors.As(err, &requestErr) && requestErr.Code == -32601
}

func isACPInvalidParams(err error) bool {
	var requestErr *acpsdk.RequestError
	return errors.As(err, &requestErr) && requestErr.Code == -32602
}

// isACPInternalError reports whether err is a JSON-RPC -32603 "Internal error"
// from the ACP agent. The SDK coerces any handler error the agent did not shape
// itself into this code, so it is how a provider reports its own failure (for
// example Claude Code's own "context deadline exceeded" while replaying a
// transcript) rather than a protocol or authentication problem.
func isACPInternalError(err error) bool {
	var requestErr *acpsdk.RequestError
	return errors.As(err, &requestErr) && requestErr.Code == -32603
}

// isACPPromptStalled reports whether err is the failure the chat host's stall
// watchdog gives a prompt whose adapter went silent. The relay wraps error data
// from the provider, so the marker is read at either level.
func isACPPromptStalled(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != -32603 {
		return false
	}
	data, ok := requestErr.Data.(map[string]any)
	if !ok {
		return false
	}
	if stalled, _ := data[persistenthost.ACPPromptStalledDataKey].(bool); stalled {
		return true
	}
	provider, _ := data["providerData"].(map[string]any)
	stalled, _ := provider[persistenthost.ACPPromptStalledDataKey].(bool)
	return stalled
}

// RequestErrorUsageLimit returns the quota refusal sentence from an ACP request error.
func RequestErrorUsageLimit(err error) string {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code == -32000 || requestErr.Code == -32800 {
		return ""
	}
	candidates := []string{requestErr.Message}
	appendRequestErrorData(&candidates, requestErr.Data, true)
	for _, candidate := range candidates {
		sentence := usagelimit.StripErrorWrapper(candidate)
		if sentence == "" {
			continue
		}
		if _, ok := usagelimit.Parse(sentence, nil); ok {
			return sentence
		}
	}
	return ""
}

func appendRequestErrorData(out *[]string, data any, allowProviderData bool) {
	if data == nil {
		return
	}
	switch v := data.(type) {
	case string:
		*out = append(*out, v)
	case map[string]any:
		for _, key := range []string{"details", "error", "message"} {
			if s, ok := v[key].(string); ok {
				*out = append(*out, s)
			}
		}
		if allowProviderData {
			if provider, ok := v["providerData"]; ok {
				appendRequestErrorData(out, provider, false)
			}
		}
	default:
		raw, err := json.Marshal(data)
		if err != nil {
			return
		}
		var decoded any
		if json.Unmarshal(raw, &decoded) == nil {
			switch decoded.(type) {
			case string, map[string]any:
				appendRequestErrorData(out, decoded, allowProviderData)
			}
		}
	}
}

func isACPUsageLimit(err error) bool {
	if RequestErrorUsageLimit(err) != "" {
		return true
	}
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != -32603 {
		return false
	}
	data, _ := requestErr.Data.(map[string]any)
	if provider, ok := data["providerData"].(map[string]any); ok {
		data = provider
	}
	details, _ := data["details"].(string)
	return strings.Contains(details, "API error: 429")
}

func usageLimitedOr(err error) error {
	if isACPUsageLimit(err) {
		return errors.Errorf("%w: %w", ports.ErrChatUsageLimited, err)
	}
	return err
}

// StopUnconfirmedDetail marks a session/prompt error whose cancelled turn may still be running.
const StopUnconfirmedDetail = "stop unconfirmed"

// promptStalledError keeps the provider error's text and adds the
// ports.ErrChatPromptStalled identity for errors.Is.
type promptStalledError struct{ error }

func (e promptStalledError) Unwrap() error { return e.error }

func (e promptStalledError) Is(target error) bool { return target == ports.ErrChatPromptStalled }

// acpSessionNotFoundDetail is the text claude-agent-acp throws from every
// session-scoped handler (session/prompt, set_config_option, set_mode, close,
// steering) once its sessions map no longer holds the id.
const acpSessionNotFoundDetail = "session not found"

// isACPSessionMissing reports the agent answering that it holds no session with
// the id AO sent. The adapter throws a plain Error, which the ACP SDK delivers
// as -32603 with the text in data.details; AO's persistent host wraps prompt
// error data as data.providerData, so both shapes are checked. Nothing else is
// inferred from a generic -32603.
func isACPSessionMissing(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != -32603 {
		return false
	}
	data, _ := requestErr.Data.(map[string]any)
	if provider, ok := data["providerData"].(map[string]any); ok {
		data = provider
	}
	details, _ := data["details"].(string)
	return strings.EqualFold(strings.TrimSpace(details), acpSessionNotFoundDetail)
}

func isACPStopUnconfirmed(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return false
	}
	data, _ := requestErr.Data.(map[string]any)
	if provider, ok := data["providerData"].(map[string]any); ok {
		data = provider
	}
	return data["details"] == StopUnconfirmedDetail
}

// autoModeRefusal is why Claude Code refused session/set_mode "auto", or "" for any other error.
func autoModeRefusal(err error) string {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return ""
	}
	data, _ := requestErr.Data.(map[string]any)
	details, _ := data["details"].(string)
	reason, refused := strings.CutPrefix(details, "Cannot set permission mode to auto: ")
	switch {
	case !refused || reason == "":
		return ""
	case reason == "auto mode disabled by settings":
		return "Turned off in Claude's settings"
	default:
		return strings.ToUpper(reason[:1]) + reason[1:]
	}
}

// agentAnsweredError marks a start the agent itself refused with a JSON-RPC
// error, as opposed to a process that exited or never answered. Spawn
// telemetry reads FailureCause; the error reads and unwraps like err.
type agentAnsweredError struct{ err error }

func (e agentAnsweredError) Error() string        { return e.err.Error() }
func (e agentAnsweredError) Unwrap() error        { return e.err }
func (e agentAnsweredError) FailureCause() string { return "agent_error" }

// markAgentAnswered wraps err as agentAnsweredError when the agent answered a
// request with an error; any other failure is returned unchanged.
func markAgentAnswered(err error) error {
	if !agentAnsweredRequest(err) {
		return err
	}
	return agentAnsweredError{err: err}
}

// sdkMadeRequestError reports a RequestError the ACP SDK built locally (peer
// disconnected, write failed, request context ended): an internal or
// cancelled error whose data holds only the SDK's "error" string.
func sdkMadeRequestError(err *acpsdk.RequestError) bool {
	if err.Code != -32603 && err.Code != -32800 {
		return false
	}
	data, ok := err.Data.(map[string]any)
	if !ok || len(data) != 1 {
		return false
	}
	_, ok = data["error"].(string)
	return ok
}

// isACPRequestCancelled reports a JSON-RPC "Request cancelled" (-32800)
// answer or an SDK-synthesized internal error carrying "context canceled":
// the peer or prompt context stopped the request on purpose, so the turn it
// ends was interrupted, not failed.
func isACPRequestCancelled(err error) bool {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return false
	}
	if requestErr.Code == -32800 {
		return true
	}
	if sdkMadeRequestError(requestErr) {
		reason, _ := requestErr.Data.(map[string]any)["error"].(string)
		return strings.Contains(reason, "context canceled")
	}
	return false
}

// toleratedStartStageError reports a start stage error the caller accepts:
// an agent without the runtime setters still opens a session (openNewSession).
func toleratedStartStageError(stage string, err error) bool {
	return stage == "initial_settings" && errors.Is(err, ErrACPSetterUnsupported)
}

// recordACPFailure counts an ACP failure for alerting. Signed-out agents,
// usage limits, cancelled requests and a reconnect that finds no running host
// are expected and stay out.
func recordACPFailure(harness domain.AgentHarness, stage string, err error) {
	if err == nil || isACPAuthRequired(err) || isACPRequestCancelled(err) ||
		errors.Is(err, ports.ErrChatHostNotRunning) ||
		errors.Is(err, ports.ErrChatAuthRequired) || errors.Is(err, ports.ErrAgentAuthRequired) ||
		errors.Is(err, ports.ErrChatUsageLimited) || isACPUsageLimit(err) ||
		domain.ParseConversationUsageLimit(err.Error(), nil) != nil {
		return
	}
	rpcCode := 0
	var requestErr *acpsdk.RequestError
	if errors.As(err, &requestErr) {
		rpcCode = requestErr.Code
	}
	failuretelemetry.ACP(harness, stage, rpcCode, err)
}

func normalizeACPError(operation string, err error) error {
	if isACPAuthRequired(err) {
		return errors.Errorf("%w: %s: %w", ports.ErrChatAuthRequired, operation, err)
	}
	if isACPPromptStalled(err) {
		return errors.Errorf("%s: %w", operation, promptStalledError{err})
	}
	return errors.Errorf("%s: %w", operation, err)
}

// normalizeACPLoadError normalizes a failed ACP session/load whose calling
// context is still alive. A -32603 answer then means the provider itself could
// not replay the transcript; it is mapped to ports.ErrChatHistoryLoadFailed so
// the settle loop stops re-sending the same load and the interface transition
// reports a dedicated code instead of a generic resume failure. Callers must
// check their own context first: the SDK also synthesizes -32603 when the
// caller's context ends mid-request.
func normalizeACPLoadError(operation string, err error) error {
	if isACPInternalError(err) && !isACPAuthRequired(err) {
		return errors.Errorf("%w: %s: %w", ports.ErrChatHistoryLoadFailed, operation, err)
	}
	return normalizeACPError(operation, err)
}

// clientCapabilityMeta is the extensions AO asks for in initialize. None grants
// the agent access to AO's terminal or filesystem APIs.
func clientCapabilityMeta(harness domain.AgentHarness, airCapabilities []string) map[string]any {
	meta := map[string]any{
		// Cursor reports a model's effort, thinking and speed as their own
		// settings only to a client that asks. Other agents ignore it.
		"parameterizedModelPicker": true,
		// These two Claude bridge extensions enrich the transcript.
		"subagent-transcript": true,
		"terminal_output":     true,
		// claude-agent-acp publishes retryable API/transport failures only
		// when the client opts into this namespaced metadata extension. It is
		// observational: AO receives status, but grants no new capability.
		"jetbrains": map[string]any{
			"air": map[string]any{
				"version":      1,
				"capabilities": airCapabilities,
			},
		},
	}
	if harness == domain.HarnessOpenCodeV2 {
		// OpenCode 2 then streams each subagent's session to AO, including after
		// the turn that launched it ends. See opencode_subagents.go.
		meta[openCodeChildUpdatesCapability] = true
	}
	return meta
}
