// Package nativeacp binds a user-installed AO agent plugin to the reusable ACP
// transport. It contains the invariant shared by native ACP harnesses: AO never
// downloads, packages, or substitutes the provider CLI.
package nativeacp

import (
	"context"
	"log/slog"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// Plugin is the existing agent-plugin surface native ACP bindings reuse for
// installation discovery and authentication.
type Plugin interface {
	ResolveBinary(context.Context) (string, error)
	AuthStatus(context.Context) (ports.AgentAuthStatus, error)
}

// runtimeEnvAugmenter is the existing optional agent-plugin hook for provider
// profile isolation and other launch environment policy. Native ACP launches
// use it too, so Chat and TUI sessions do not acquire different answers for
// where a provider keeps its state.
type runtimeEnvAugmenter interface {
	AugmentRuntimeEnv(env map[string]string, dataDir string)
}

// Configure adds provider-native arguments and environment overlays to one ACP
// launch. The returned environment is merged over the session environment.
type Configure func(context.Context, acpdriver.LaunchConfig) (args []string, env map[string]string, err error)

// RefuseDisabledTools wraps configure for a binding with no verified way to
// turn off the provider's native tools. Text-only background calls, such as
// task naming, set DisableTools and rely on the binding to honor it; this
// refuses them before the provider starts, so the caller uses its fallback
// instead of running a turn whose tools the permission policy may approve.
func RefuseDisabledTools(label string, configure Configure) Configure {
	return func(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
		if cfg.DisableTools {
			return nil, nil, errors.Errorf("%w: %s cannot disable native tools", ports.ErrChatCapabilityUnavailable, label)
		}
		return configure(ctx, cfg)
	}
}

// VersionProbe checks the resolved binary's version. If set, the probe runs
// after binary resolution and before auth status; a returned error fails the
// probe with ErrChatDriverIncompatible. The string argument is the resolved
// binary path.
type VersionProbe func(ctx context.Context, bin string) error

// Config describes the small provider-specific portion of a native ACP binding.
type Config struct {
	Harness        domain.AgentHarness
	Capabilities   chatdriver.Capabilities
	Configure      Configure
	SessionMode    func(ports.PermissionMode) string
	SessionOptions func(ports.ChatTurnSettings) []acpdriver.SessionOption
	// SplitModelVariant: see acpdriver.Config.
	SplitModelVariant func(model string) (string, acpdriver.SessionOption, bool)
	PromptFailureCode func(error) domain.ConversationFailureCode
	// LaunchSessionOptions, RequireAdvertisedOptions, and
	// CloseSessionBeforeReload: see acpdriver.Config.
	LaunchSessionOptions     func(acpdriver.LaunchConfig) []acpdriver.SessionOption
	RequireAdvertisedOptions bool
	CloseSessionBeforeReload bool
	// ValidateInitialize optionally admits only the ACP agent and version the
	// handshake identifies. See acpdriver.Config.ValidateInitialize.
	ValidateInitialize func(acpsdk.InitializeResponse) error
	AfterInitialize    func(context.Context, *acpsdk.ClientSideConnection, acpsdk.InitializeResponse, acpdriver.LaunchConfig) error
	// SessionMeta carries provider-defined extensions on session/new, load, and
	// resume. See acpdriver.Config.SessionMeta.
	SessionMeta func(acpdriver.LaunchConfig) map[string]any
	// SessionPreamble delivers standing context on the first prompt. See
	// acpdriver.Config.SessionPreamble for when a binding needs it.
	SessionPreamble func(acpdriver.LaunchConfig) []acpsdk.ContentBlock
	// ResetsConversation: see acpdriver.Config.ResetsConversation.
	ResetsConversation func([]acpsdk.ContentBlock) bool
	// SuppressSessionModes: see acpdriver.Config.SuppressSessionModes.
	SuppressSessionModes bool
	// LoadLosesContext: see acpdriver.Config.LoadLosesContext.
	LoadLosesContext bool
	// ImplicitWorkspaceDirectories: see acpdriver.Config.
	ImplicitWorkspaceDirectories bool
	// SessionCloseWait: see acpdriver.Config.SessionCloseWait.
	SessionCloseWait time.Duration
	// PromptErrorFailure restates a session/prompt error. See
	// acpdriver.Config.PromptErrorFailure.
	PromptErrorFailure func(error, bool) error
	// SessionPromptResponseFailure: see acpdriver.Config.
	SessionPromptResponseFailure func(sessionID string, response acpsdk.PromptResponse, answered bool) error
	// HistoryReconciler rewrites a completed session/load replay. See
	// acpdriver.Config.HistoryReconciler.
	HistoryReconciler func([]ports.ChatEvent) []ports.ChatEvent
	// HistoryUserChunkIsMessage: see acpdriver.Config.HistoryUserChunkIsMessage.
	HistoryUserChunkIsMessage bool
	// NativeHistoryReplay: see acpdriver.Config. The native process must have
	// successfully resumed before this adapter-owned history reader is called.
	NativeHistoryReplay    func(context.Context, acpdriver.LaunchConfig, string) ([]acpsdk.SessionNotification, bool, error)
	StoredSubagents        *acpdriver.StoredSubagents      // see acpdriver.Config
	SubagentJournal        *acpdriver.SubagentJournal      // see acpdriver.Config
	SubagentRecords        *acpdriver.SubagentRecords      // see acpdriver.Config
	SpawnedSubagents       *acpdriver.SpawnedSubagents     // see acpdriver.Config
	AnnouncedSubagents     *acpdriver.AnnouncedSubagents   // see acpdriver.Config
	RewriteUpdates         func() acpdriver.UpdateRewriter // see acpdriver.Config
	PermissionPolicy       acpdriver.PermissionPolicy
	ClientExtension        acpdriver.ClientExtensionHandler
	ClientExtensionAliases map[string]string
	// SteerRequest, SteerDrain and SteerPrompt: see acpdriver.Config.
	SteerRequest                 *acpdriver.SteerRequest
	SteerDrain                   *acpdriver.SteerDrain
	SteerPrompt                  *acpdriver.SteerPrompt
	ValidateTurnSettings         acpdriver.TurnSettingsValidator
	EncodeProviderConversationID func(string) string
	DecodeProviderConversationID func(string) (string, error)
	FixedAgentMode               bool
	EmptyTurnNotice              string

	// BackgroundTasks and StopBackgroundTask: see acpdriver.Config.
	BackgroundTasks    func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error)
	StopBackgroundTask func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string) error

	// VersionProbe optionally gates admission on a minimum binary version.
	VersionProbe VersionProbe
	// ResolveVersionError optionally reads a binary resolution failure as an
	// agent too old for Chat, returning nil when it is not one.
	ResolveVersionError func(error) *ports.ChatAgentVersionError
	// Preflight checks provider prerequisites that do not depend on session environment.
	Preflight func(context.Context) error
	// ValidateEnvironment checks required native configuration using launch overrides.
	ValidateEnvironment func(context.Context, map[string]string) error
	// QuickStop: see acpdriver.Config.QuickStop.
	QuickStop bool
	// HideCommand: see acpdriver.Config.HideCommand.
	HideCommand func(acpsdk.AvailableCommand) bool
	// CompactionMessage: see acpdriver.Config.CompactionMessage.
	CompactionMessage func(text string, meta map[string]any) (acpdriver.CompactionReport, bool)
}

// New creates a Chat driver that launches the exact executable resolved by the
// supplied agent plugin. There is deliberately no command override or fallback
// download path in this package.
func New(plugin Plugin, cfg Config, log *slog.Logger) ports.ChatDriver {
	return acpdriver.New(buildConfig(plugin, cfg, log), log)
}

// NewHosted creates a native ACP driver with host callbacks.
func NewHosted(plugin Plugin, cfg Config, host acpdriver.HostOptions, log *slog.Logger) ports.ChatDriver {
	return acpdriver.NewHosted(buildConfig(plugin, cfg, log), host, log)
}

func buildConfig(plugin Plugin, cfg Config, log *slog.Logger) acpdriver.Config {
	capabilities := ports.ChatCapabilities{
		ports.ChatCapabilityStreaming: true,
		ports.ChatCapabilityTools:     true,
		ports.ChatCapabilityApprovals: true,
		ports.ChatCapabilityInterrupt: true,
		ports.ChatCapabilityResume:    true,
	}
	for capability, enabled := range cfg.Capabilities {
		capabilities[capability] = enabled
	}

	return acpdriver.Config{
		Harness:             cfg.Harness,
		ValidateEnvironment: cfg.ValidateEnvironment,
		Capabilities:        capabilities,
		Probe: func(ctx context.Context) error {
			if cfg.Configure == nil {
				return errors.Errorf("%w: incomplete native ACP binding for %s",
					ports.ErrChatDriverUnavailable, cfg.Harness)
			}
			if cfg.Preflight != nil {
				if err := cfg.Preflight(ctx); err != nil {
					return errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
				}
			}
			bin, err := plugin.ResolveBinary(ctx)
			if err != nil {
				if cfg.ResolveVersionError != nil {
					if tooOld := cfg.ResolveVersionError(err); tooOld != nil {
						return errors.WithStack(tooOld)
					}
				}
				return errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			if cfg.VersionProbe != nil {
				versionCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				versionErr := cfg.VersionProbe(versionCtx, bin)
				cancel()
				if errors.Is(versionErr, ports.ErrChatAgentUpdateRequired) {
					return versionErr
				}
				if versionErr != nil {
					return errors.Errorf("%w: %w", ports.ErrChatDriverIncompatible, versionErr)
				}
			}
			status, err := plugin.AuthStatus(ctx)
			if err == nil && status == ports.AgentAuthStatusUnauthorized {
				return ports.ErrChatAuthRequired
			}
			if err != nil && log != nil {
				// An inconclusive local probe is not evidence that a user-installed
				// agent cannot run. The ACP handshake remains authoritative.
				log.Debug("native ACP auth probe inconclusive; continuing",
					"harness", cfg.Harness, "error", err)
			}
			return nil
		},
		Launch: func(ctx context.Context, launchCfg acpdriver.LaunchConfig) (acpdriver.Launch, error) {
			if cfg.Configure == nil {
				return acpdriver.Launch{}, errors.Errorf("%w: incomplete native ACP binding for %s",
					ports.ErrChatDriverUnavailable, cfg.Harness)
			}
			binary, err := plugin.ResolveBinary(ctx)
			if err != nil {
				return acpdriver.Launch{}, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			launchCfg.ResolvedBinary = binary
			args, overrides, err := cfg.Configure(ctx, launchCfg)
			if err != nil {
				return acpdriver.Launch{}, err
			}
			env := make(map[string]string, len(launchCfg.Env)+len(overrides))
			for key, value := range launchCfg.Env {
				env[key] = value
			}
			if augmenter, ok := plugin.(runtimeEnvAugmenter); ok {
				augmenter.AugmentRuntimeEnv(env, launchCfg.DataDir)
			}
			for key, value := range overrides {
				env[key] = value
			}
			return acpdriver.Launch{
				Command: binary,
				Args:    append([]string(nil), args...),
				Env:     env,
			}, nil
		},
		SessionMode:                  cfg.SessionMode,
		SessionOptions:               cfg.SessionOptions,
		SplitModelVariant:            cfg.SplitModelVariant,
		PromptFailureCode:            cfg.PromptFailureCode,
		LaunchSessionOptions:         cfg.LaunchSessionOptions,
		RequireAdvertisedOptions:     cfg.RequireAdvertisedOptions,
		CloseSessionBeforeReload:     cfg.CloseSessionBeforeReload,
		ValidateInitialize:           cfg.ValidateInitialize,
		AfterInitialize:              cfg.AfterInitialize,
		SessionMeta:                  cfg.SessionMeta,
		SessionPreamble:              cfg.SessionPreamble,
		SessionCloseWait:             cfg.SessionCloseWait,
		ResetsConversation:           cfg.ResetsConversation,
		SuppressSessionModes:         cfg.SuppressSessionModes,
		LoadLosesContext:             cfg.LoadLosesContext,
		ImplicitWorkspaceDirectories: cfg.ImplicitWorkspaceDirectories,
		HistoryReconciler:            cfg.HistoryReconciler,
		HistoryUserChunkIsMessage:    cfg.HistoryUserChunkIsMessage,
		NativeHistoryReplay:          cfg.NativeHistoryReplay,
		SubagentRecords:              cfg.SubagentRecords,
		SpawnedSubagents:             cfg.SpawnedSubagents,
		PromptErrorFailure:           cfg.PromptErrorFailure,
		SessionPromptResponseFailure: cfg.SessionPromptResponseFailure,
		StoredSubagents:              cfg.StoredSubagents,
		SubagentJournal:              cfg.SubagentJournal,
		RewriteUpdates:               cfg.RewriteUpdates,
		AnnouncedSubagents:           cfg.AnnouncedSubagents,
		BackgroundTasks:              cfg.BackgroundTasks,
		StopBackgroundTask:           cfg.StopBackgroundTask,
		PermissionPolicy:             cfg.PermissionPolicy,
		ClientExtension:              cfg.ClientExtension,
		ClientExtensionAliases:       cfg.ClientExtensionAliases,
		SteerRequest:                 cfg.SteerRequest,
		SteerDrain:                   cfg.SteerDrain,
		SteerPrompt:                  cfg.SteerPrompt,
		ValidateTurnSettings:         cfg.ValidateTurnSettings,
		EncodeProviderConversationID: cfg.EncodeProviderConversationID,
		DecodeProviderConversationID: cfg.DecodeProviderConversationID,
		FixedAgentMode:               cfg.FixedAgentMode,
		EmptyTurnNotice:              cfg.EmptyTurnNotice,
		QuickStop:                    cfg.QuickStop,
		HideCommand:                  cfg.HideCommand,
		CompactionMessage:            cfg.CompactionMessage,
	}
}
