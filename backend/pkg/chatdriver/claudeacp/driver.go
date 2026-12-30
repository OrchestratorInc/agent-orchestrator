// Package claudeacp binds Claude Code to AO's generic ACP Chat driver.
//
// AO ships the protocol adapter and its Node runtime, not Claude Code. The
// adapter receives CLAUDE_CODE_EXECUTABLE pointing at the same user-installed
// binary used by AO's existing TUI adapter, so login, subscription, settings,
// MCP configuration, hooks, and project instructions remain the user's own.
package claudeacp

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

const minimumNodeMajor = 22

// claude-agent-acp hands a session's MCP servers and settings to Claude Code
// over stdin, which older Claude Code refuses at startup.
const minimumClaudeChatVersion = "2.1.327"

// claudeTodoToolsEnv switches on Claude Code's to-do tools in SDK sessions.
const claudeTodoToolsEnv = "CLAUDE_CODE_ENABLE_TODO_TOOLS"

const (
	claudeEntrypointEnv  = "CLAUDE_CODE_ENTRYPOINT"
	claudeEntrypoint     = "agent-orchestrator"
	claudeArtifactEnv    = "CLAUDE_CODE_ARTIFACT"
	claudeAutoUpdaterEnv = "DISABLE_AUTOUPDATER"
)

// claudePlanGuidance asks Claude to plan multi-step work with its to-do tools.
// Claude Code defers TaskCreate and TaskUpdate until ToolSearch loads them and
// does not look for them on an ordinary request, so without this line the chat's
// plan panel stays empty unless the user names the tools.
const claudePlanGuidance = "When you make a to-do list or plan, or do work with several steps, track it with " +
	"the TaskCreate and TaskUpdate tools (load them with ToolSearch if needed) and keep the tasks updated as " +
	"you go. Do not write the list only as text."

// claudeTodoToolsChoice returns the value the user chose for the to-do tools in
// the project env or the daemon's own environment. A blank value is no choice.
func claudeTodoToolsChoice(input map[string]string) (string, bool) {
	if value := strings.TrimSpace(input[claudeTodoToolsEnv]); value != "" {
		return value, true
	}
	if value := strings.TrimSpace(os.Getenv(claudeTodoToolsEnv)); value != "" {
		return value, true
	}
	return "", false
}

// claudeTodoToolsEnabled reports whether a Claude launch with this env has the
// to-do tools: AO turns them on unless the user chose to turn them off.
func claudeTodoToolsEnabled(input map[string]string) bool {
	value, chosen := claudeTodoToolsChoice(input)
	if !chosen {
		return true
	}
	switch strings.ToLower(value) {
	case "0", "false", "no", "off":
		return false
	default:
		return true
	}
}

type claudePlugin interface {
	ResolveBinary(context.Context) (string, error)
}

type claudeLaunchAuthenticator interface {
	ValidateLaunchAuth(context.Context, string, map[string]string) (ports.AgentAuthStatus, error)
}

// New constructs the Claude Code ACP driver over the existing Claude agent
// plugin. The plugin remains the canonical discovery/auth implementation for
// both Chat and TUI modes.
func New(plugin claudePlugin, log *slog.Logger, onAuthRejected func()) ports.ChatDriver {
	return &checkpointDriver{plugin: plugin, ChatDriver: acpdriver.New(config(plugin, log, onAuthRejected), log)}
}

// NewHosted creates a Claude driver with host callbacks.
func NewHosted(plugin claudePlugin, host acpdriver.HostOptions, log *slog.Logger, onAuthRejected func()) ports.ChatDriver {
	cfg := config(plugin, log, onAuthRejected)
	cfg.CompactionMessage = claudeCompactionMessage
	return acpdriver.NewHosted(cfg, host, log)
}

func config(plugin claudePlugin, log *slog.Logger, onAuthRejected func()) acpdriver.Config {
	aliases := newClaudeAliasCatalog()
	return acpdriver.Config{
		Harness:     domain.HarnessClaudeCode,
		HideCommand: hiddenCommands,
		// A live rejection is the ground truth that outranks any cached
		// verdict, so drop the cache the moment one arrives. This is also the
		// only auth correction that works for credential sources AO cannot
		// read at all — the Bedrock and Vertex chains — because it needs no
		// credential, no network call, and no provider knowledge.
		OnAuthRejected:        claudeAuthRejected(onAuthRejected),
		PromptResponseFailure: claudePromptResponseFailure,
		CanHibernate:          claudeCanHibernate,
		WatchBackgroundTasks:  claudeBackgroundTasks,
		AsyncTasks:            true,
		StopBackgroundTask:    claudeStopBackgroundTask,
		BackgroundTaskOutput:  claudeBackgroundTaskOutput,
		MCPSignIn:             claudeMCPSignIn,
		MCPToggle:             claudeMCPToggle,
		HistoryNotice:         claudeTranscriptNotice,
		AgentNotice:           claudeAgentNotice,
		// claude-agent-acp keeps one TaskCreate/TaskUpdate list for the session
		// and re-sends it at the start of every prompt while a task is unfinished.
		PlansSpanTurns: true,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming:    true,
			ports.ChatCapabilityTools:        true,
			ports.ChatCapabilityApprovals:    true,
			ports.ChatCapabilityInterrupt:    true,
			ports.ChatCapabilityResume:       true,
			ports.ChatCapabilityPromptReplay: true,
			ports.ChatCapabilityUsage:        true,
			ports.ChatCapabilityDiffs:        true,
			ports.ChatCapabilityPlans:        true,
			ports.ChatCapabilityCompaction:   true,
			ports.ChatCapabilityMCPSignIn:    true,
			ports.ChatCapabilityMCPToggle:    true,
		},
		Probe: func(ctx context.Context) error {
			if _, err := resolveRuntime(ctx); err != nil {
				return errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			claudeBinary, err := plugin.ResolveBinary(ctx)
			if err != nil {
				return errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			if err := validateClaudeACPExecutable(claudeBinary, runtime.GOOS); err != nil {
				return errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			return requireClaudeChatVersion(ctx, claudeBinary)
		},
		Launch: func(ctx context.Context, cfg acpdriver.LaunchConfig) (acpdriver.Launch, error) {
			if ports.InRemovedCloudSandbox(cfg.WorkspacePath) {
				return acpdriver.Launch{}, ports.ErrCloudSandboxRemoved
			}
			runtimeLaunch, err := resolveRuntime(ctx)
			if err != nil {
				return acpdriver.Launch{}, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			claudeBinary, err := plugin.ResolveBinary(ctx)
			if err != nil {
				return acpdriver.Launch{}, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			if err := validateClaudeACPExecutable(claudeBinary, runtime.GOOS); err != nil {
				return acpdriver.Launch{}, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
			}
			if err := requireClaudeChatVersion(ctx, claudeBinary); err != nil {
				return acpdriver.Launch{}, err
			}
			if err := checkClaudeOpening(ctx, cfg); err != nil {
				return acpdriver.Launch{}, err
			}
			authStarted := time.Now()
			if err := validateClaudeLaunchAuth(ctx, plugin, cfg.WorkspacePath, cfg.Env, log); err != nil {
				return acpdriver.Launch{}, err
			}
			authDuration := time.Since(authStarted)
			var models []ports.AgentModelInfo
			configuredOnly := false
			modelsStarted := time.Now()
			listedPick := cfg.ModelLoginRevision != "" && cfg.Model != "" && !isClaudeNativeModelAlias(cfg.Model)
			if config, preserve := claudeACPModelConfig(cfg.Env); preserve {
				var available []string
				if listedPick && (json.Unmarshal(config["availableModels"], &available) != nil || !slices.Contains(available, cfg.Model)) {
					return acpdriver.Launch{}, ports.ErrModelLoginChanged
				}
			} else {
				var modelErr error
				modelCtx, cancel := context.WithTimeout(ctx, agentcreds.DefaultTimeout)
				models, modelErr = claudecode.ProviderModelsForLogin(modelCtx, claudeBinary, cfg.WorkspacePath, cfg.Env, cfg.ModelLoginRevision)
				cancel()
				if errors.Is(modelErr, ports.ErrAgentModelDiscoveryNoListing) {
					models = claudeConfiguredModels(ctx, cfg.WorkspacePath, cfg.Env)
					configuredOnly = len(models) > 0
				}
				if errors.Is(modelErr, ports.ErrAgentModelDiscoveryCredentialRejected) || errors.Is(modelErr, ports.ErrAgentModelDiscoverySignInRequired) {
					return acpdriver.Launch{}, ports.ErrAgentAuthRequired
				}
				if errors.Is(modelErr, ports.ErrModelLoginChanged) {
					return acpdriver.Launch{}, modelErr
				}
				if listedPick && cfg.Env["ANTHROPIC_CUSTOM_MODEL_OPTION"] != cfg.Model &&
					!errors.Is(modelErr, ports.ErrAgentModelDiscoveryCredentialExpired) &&
					!slices.ContainsFunc(models, func(m ports.AgentModelInfo) bool { return m.ID == cfg.Model }) &&
					!slices.ContainsFunc(claudeConfiguredModels(ctx, cfg.WorkspacePath, cfg.Env), func(m ports.AgentModelInfo) bool { return m.ID == cfg.Model }) {
					return acpdriver.Launch{}, ports.ErrModelLoginChanged
				}
				if modelErr != nil && len(models) == 0 && log != nil {
					log.Debug("Claude provider model discovery unavailable; using ACP defaults", "error", modelErr)
				}
			}
			if log != nil {
				log.Debug("Claude launch prepared", "sessionID", cfg.SessionID,
					"authDuration", authDuration, "modelsDuration", time.Since(modelsStarted))
			}
			if err := checkClaudeOpening(ctx, cfg); err != nil {
				return acpdriver.Launch{}, err
			}
			aliases.record(cfg.SessionID, models)
			selected := cfg.Model
			if selected == "" && configuredOnly && models[0].IsDefault {
				// The configured model of a gateway that lists none is the
				// model the session runs; name it as such so Claude Code can
				// select an ID outside its own catalog.
				selected = models[0].ID
			}
			env := claudeACPLaunchEnv(cfg.Env, claudeBinary, selected, models)
			share := runtimeLaunch.sharedEntry != "" && sharesClaudeHost(cfg, env)
			if share {
				runtimeLaunch.args = []string{runtimeLaunch.sharedEntry}
			}
			return acpdriver.Launch{
				ShareClaude: share,
				Command:     runtimeLaunch.command,
				Args:        runtimeLaunch.args,
				Env:         env,
			}, nil
		},
		OptionalDirectories: func(cfg acpdriver.LaunchConfig) []string {
			return claudecode.SkillDirectories(cfg.DataDir, string(ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID)))
		},
		CheckOpening: func(ctx context.Context, cfg acpdriver.LaunchConfig) error {
			if err := validateClaudeLaunchAuth(ctx, plugin, cfg.WorkspacePath, cfg.Env, log); err != nil {
				return err
			}
			return checkClaudeOpening(ctx, cfg)
		},
		ServedModel:    aliases.servedModel,
		SessionMeta:    claudeSessionMeta,
		SessionMode:    claudeSessionMode,
		SessionOptions: claudeSessionOptions,
		ValidateModel: func(ctx context.Context, _ acpdriver.LaunchConfig, model string) error {
			return claudeValidateModel(ctx, plugin, model)
		},
		ReadOnly: claudeReadOnlySession,
	}
}

// requireClaudeChatVersion refuses a Claude Code too old for Chat with an
// update request. A version AO cannot read leaves the start to decide.
func requireClaudeChatVersion(ctx context.Context, binary string) error {
	installed, ok := claudecode.InstalledVersion(ctx, binary)
	if !ok || !claudecode.VersionOlderThan(installed, minimumClaudeChatVersion) {
		return nil
	}
	return errors.WithStack(&ports.ChatAgentVersionError{
		Harness: domain.HarnessClaudeCode, Product: "Claude Code", Installed: installed, Minimum: minimumClaudeChatVersion,
	})
}

func sharesClaudeHost(cfg acpdriver.LaunchConfig, env map[string]string) bool {
	return cfg.SessionID != "" && cfg.DataDir != "" && cfg.SkillSessionID == cfg.SessionID &&
		!cfg.DisableTools && !cfg.ReadOnly && !cfg.RequireHistory &&
		env["AO_REVIEW_SESSION_ID"] == "" && env["AO_SIDE_CONVERSATION_ID"] == "" &&
		env["CLAUDE_AGENT_LOGS"] == "" && os.Getenv("CLAUDE_AGENT_LOGS") == ""
}

// claudeReadOnlySession runs a review-owned Chat the way AO runs a reviewer
// pane: claudeSessionMeta sends the reviewer tool lists, the mode is pinned to
// "default" so every call outside them reaches AO, and AO answers those calls
// in place of a human. Not "auto": its classifier approves shell commands no
// rule names. Not "dontAsk": it would also refuse the review POST, and newer
// adapters drop it from their mode list.
func claudeReadOnlySession(cfg acpdriver.LaunchConfig) acpdriver.ReadOnlySession {
	return acpdriver.ReadOnlySession{
		Mode:             "default",
		PermissionPolicy: reviewerPermissionPolicy(strings.TrimSpace(cfg.Env["AO_REVIEW_WORKER_SESSION_ID"])),
	}
}

// reviewerPermissionPolicy allows once the exact submit commands the review
// prompt dictates and rejects every other request, as the reviewer pane's
// PermissionRequest hook does. It handles every request, so none waits for a
// human: without a usable option it cancels. Bash is the only tool Claude's ACP
// adapter reports as an execute call.
func reviewerPermissionPolicy(workerSessionID string) acpdriver.PermissionPolicy {
	return func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		if params.ToolCall.Kind != nil && *params.ToolCall.Kind == acpsdk.ToolKindExecute {
			input, _ := params.ToolCall.RawInput.(map[string]any)
			if command, _ := input["command"].(string); claudecode.ReviewerSubmitCommandAllowed(command, workerSessionID) {
				if id, ok := permissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce); ok {
					return id, true
				}
			}
		}
		for _, kind := range []acpsdk.PermissionOptionKind{acpsdk.PermissionOptionKindRejectOnce, acpsdk.PermissionOptionKindRejectAlways} {
			if id, ok := permissionOption(params.Options, kind); ok {
				return id, true
			}
		}
		// Nothing to select: cancel rather than park the request for a human.
		return acpdriver.CancelPermission, true
	}
}

func permissionOption(options []acpsdk.PermissionOption, kind acpsdk.PermissionOptionKind) (acpsdk.PermissionOptionId, bool) {
	for _, option := range options {
		if option.Kind == kind {
			return option.OptionId, true
		}
	}
	return "", false
}

func claudeCanHibernate(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	raw, err := conn.CallExtension(ctx, "_ao/session/can_hibernate", map[string]any{"sessionId": id})
	if err != nil {
		var requestErr *acpsdk.RequestError
		if errors.As(err, &requestErr) && requestErr.Code == -32601 {
			return false, nil // An unpatched bridge cannot prove background work ended.
		}
		return false, err
	}
	var result struct {
		CanHibernate *bool `json:"canHibernate"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return false, err
	}
	if result.CanHibernate == nil {
		return false, errors.New("claude background-task check is missing canHibernate")
	}
	return *result.CanHibernate, nil
}

func checkClaudeOpening(ctx context.Context, cfg acpdriver.LaunchConfig) error {
	if cfg.ModelLoginRevision != "" && agentcreds.ClaudeLoginRevision(ctx, cfg.WorkspacePath, cfg.Env) != cfg.ModelLoginRevision {
		return ports.ErrModelLoginChanged
	}
	return nil
}

func validateClaudeLaunchAuth(ctx context.Context, plugin claudePlugin, workingDir string, env map[string]string, log *slog.Logger) error {
	validator, ok := plugin.(claudeLaunchAuthenticator)
	if !ok {
		return nil
	}
	status, err := validator.ValidateLaunchAuth(ctx, workingDir, env)
	if err != nil {
		if log != nil {
			log.Debug("Claude launch auth probe inconclusive; continuing", "error", err)
		}
		return nil
	}
	if status == ports.AgentAuthStatusUnauthorized {
		return ports.ErrAgentAuthRequired
	}
	return nil
}

func claudeAuthRejected(notifyDaemon func()) func() {
	return func() {
		claudecode.InvalidateAuthCache()
		if notifyDaemon != nil {
			notifyDaemon()
		}
	}
}

func claudePromptResponseFailure(response acpsdk.PromptResponse, model string) error {
	if response.StopReason != acpsdk.StopReasonEndTurn {
		return nil
	}
	air := claudeNestedMap(claudeNestedMap(response.Meta, "jetbrains"), "air")
	version, versionOK := air["version"].(float64)
	failure := claudeNestedMap(air, "sessionFailure")
	id, _ := failure["id"].(string)
	title, _ := failure["title"].(string)
	if !versionOK || version < 1 || strings.TrimSpace(id) == "" || strings.TrimSpace(title) == "" || failure["severity"] != "error" {
		return nil
	}
	details, _ := failure["details"].(string)
	if tooOld := claudeVersionTooOldFailure(title, details, model); tooOld != nil {
		return tooOld
	}
	var cause error
	if actions, ok := failure["actions"].([]any); ok {
		for _, action := range actions {
			if action == "login" {
				cause = ports.ErrChatAuthRequired
				break
			}
		}
	}
	return ports.NewChatProviderFailure(strings.TrimSpace(title), strings.TrimSpace(details), cause)
}

// claudeVersionTooOldFailure recognizes the API rejecting a model the installed
// Claude Code predates. It records the reported minimum for the model so the
// catalog marks it unavailable from now on, and replaces the raw
// "API Error: 400 {json}" with the remedy.
func claudeVersionTooOldFailure(title, details, model string) error {
	text := title + "\n" + details
	parsed, ok := claudecode.ParseVersionTooOld(text)
	if !ok {
		if !claudecode.IsVersionTooOld(text) {
			return nil
		}
		return ports.NewChatProviderFailure(
			"The installed Claude Code is too old for this model. Run `claude update`, then try again.",
			"", ports.ErrAgentVersionTooOld)
	}
	model = strings.TrimSpace(model)
	if model != "" && !isClaudeNativeModelAlias(model) {
		// Aliases resolve differently per CLI version, so only a concrete model
		// ID carries a stable requirement.
		_ = claudecode.DefaultModelVersionRequirements().Record(model, parsed.Required)
	}
	subject := "this model"
	if model != "" {
		subject = model
	}
	return ports.NewChatProviderFailure(
		fmt.Sprintf("Claude Code %s does not support %s; version %s or newer is required.",
			parsed.Installed, subject, parsed.Required),
		"Run `claude update` (or update the Claude desktop app), then try again.",
		ports.ErrAgentVersionTooOld)
}

// claudeValidateModel refuses a model the installed Claude Code is known to be
// too old for, so a running chat cannot switch to what its next turn would
// fail on. An alias always passes: each CLI resolves it to a model it supports.
func claudeValidateModel(ctx context.Context, plugin claudePlugin, model string) error {
	if isClaudeNativeModelAlias(model) {
		return nil
	}
	// A binary AO cannot resolve has no known version, so the model may be tried.
	if binary, err := plugin.ResolveBinary(ctx); err == nil {
		if reason := claudecode.UnsupportedModelReason(ctx, binary, model); reason != "" {
			return errors.Errorf("%w: model %q: %s", ports.ErrAgentVersionTooOld, model, reason)
		}
	}
	return nil
}

func claudeNestedMap(meta map[string]any, key string) map[string]any {
	if meta == nil {
		return nil
	}
	value, _ := meta[key].(map[string]any)
	return value
}

// claudeConfiguredModels is the model list of a Claude provider that serves
// requests but lists no models, such as a gateway without a models endpoint:
// the model configured for it (a custom endpoint's default, or
// ANTHROPIC_MODEL in Claude settings), marked as the default, then the model
// IDs the user added to the endpoint. Offering Claude Code's own aliases there
// would let a session pick a model the gateway does not serve, so a native
// alias is left out; with no other model the list is nil and Claude Code
// keeps its own picker.
func claudeConfiguredModels(ctx context.Context, workingDir string, env map[string]string) []ports.AgentModelInfo {
	configured := strings.TrimSpace(agentcreds.ResolveClaudeSettings(ctx, workingDir, env, agentcreds.ResolveOptions{}).Model)
	ids := append([]string{configured}, strings.Split(env[harnessendpoint.ClaudeModelListEnv], ",")...)
	var models []ports.AgentModelInfo
	seen := map[string]bool{}
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] || isClaudeNativeModelAlias(id) {
			continue
		}
		seen[id] = true
		models = append(models, ports.AgentModelInfo{ID: id, Label: id, IsDefault: id == configured})
	}
	return models
}

// claudeACPLaunchEnv gives claude-agent-acp the same provider model IDs AO
// exposes in its pre-launch picker. The adapter turns availableModels into its
// authoritative ACP model choices, so a raw first-party ID selected in AO is
// accepted by session/set_config_option instead of being rejected because the
// adapter started with aliases only.
func claudeACPLaunchEnv(
	input map[string]string,
	binary string,
	selectedModel string,
	models []ports.AgentModelInfo,
) map[string]string {
	env := make(map[string]string, len(input)+2)
	for key, value := range input {
		env[key] = value
	}
	// This prevents the adapter's optional native Claude package from becoming
	// a second installation managed by AO.
	env["CLAUDE_CODE_EXECUTABLE"] = binary
	// Claude Code withholds its to-do tools (TaskCreate, TaskUpdate, ...) from
	// SDK-driven sessions unless this is set, so the agent has nothing to call
	// and AO never receives the plan updates behind the chat's plan panel. A
	// value the user already chose, in the project env or the daemon's own, wins.
	if _, chosen := claudeTodoToolsChoice(input); !chosen {
		env[claudeTodoToolsEnv] = "1"
	}
	if strings.TrimSpace(input[claudeEntrypointEnv]) == "" {
		env[claudeEntrypointEnv] = claudeEntrypoint
	}
	if strings.TrimSpace(input[claudeArtifactEnv]) == "" {
		if strings.TrimSpace(os.Getenv(claudeArtifactEnv)) == "" {
			env[claudeArtifactEnv] = "0"
		} else {
			delete(env, claudeArtifactEnv)
		}
	}
	if strings.TrimSpace(input[claudeAutoUpdaterEnv]) == "" {
		if strings.TrimSpace(os.Getenv(claudeAutoUpdaterEnv)) == "" {
			env[claudeAutoUpdaterEnv] = "1"
		} else {
			delete(env, claudeAutoUpdaterEnv)
		}
	}
	selected := strings.TrimSpace(selectedModel)
	if _, configured := input["ANTHROPIC_CUSTOM_MODEL_OPTION"]; selected != "" &&
		!isClaudeNativeModelAlias(selected) && !configured &&
		strings.TrimSpace(os.Getenv("ANTHROPIC_CUSTOM_MODEL_OPTION")) == "" {
		// availableModels restricts Claude Code's built-in picker but does not
		// make every provider-discovered API ID a selectable SDK model. The
		// custom option is the supported bridge for the one API model AO is
		// actually starting this session with.
		env["ANTHROPIC_CUSTOM_MODEL_OPTION"] = selected
	}
	config, preserve := claudeACPModelConfig(input)
	if preserve {
		return env
	}

	ids := make([]string, 0, len(models))
	seen := make(map[string]struct{}, len(models))
	for _, model := range models {
		id := strings.TrimSpace(model.ID)
		if id == "" {
			continue
		}
		if _, duplicate := seen[id]; duplicate {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	// With no provider catalog, leave native aliases to claude-agent-acp. An
	// availableModels list containing only the selected alias would replace its
	// full built-in picker with that single model.
	if len(ids) == 0 && isClaudeNativeModelAlias(selected) {
		return env
	}
	if selected != "" {
		if _, exists := seen[selected]; !exists {
			ids = append(ids, selected)
		}
	}
	if len(ids) == 0 {
		return env
	}

	encodedIDs, err := json.Marshal(ids)
	if err != nil {
		return env
	}
	config["availableModels"] = encodedIDs
	encodedConfig, err := json.Marshal(config)
	if err != nil {
		return env
	}
	env["CLAUDE_MODEL_CONFIG"] = string(encodedConfig)
	return env
}

func isClaudeNativeModelAlias(model string) bool {
	switch strings.ToLower(strings.TrimSpace(model)) {
	case "default", "sonnet", "opus", "haiku", "fable", "opus[1m]":
		return true
	default:
		return false
	}
}

// claudeACPModelConfig returns a mergeable user configuration. preserve is
// true when AO must pass the value through untouched, either because the user
// supplied an authoritative availableModels list or because ACP should report
// malformed configuration itself. Callers can also use preserve to avoid a
// provider lookup whose result would be discarded.
func claudeACPModelConfig(input map[string]string) (map[string]json.RawMessage, bool) {
	raw, configured := input["CLAUDE_MODEL_CONFIG"]
	if !configured {
		raw = os.Getenv("CLAUDE_MODEL_CONFIG")
	}
	config := make(map[string]json.RawMessage)
	if strings.TrimSpace(raw) == "" {
		return config, false
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return nil, true
	}
	if config == nil {
		return nil, true
	}
	_, userRestricted := config["availableModels"]
	return config, userRestricted
}

func validateClaudeACPExecutable(binary, goos string) error {
	if goos != "windows" {
		return nil
	}
	switch strings.ToLower(filepath.Ext(binary)) {
	case ".cmd", ".bat":
		return errors.Errorf("resolved Claude Code command shim %q, but chat requires the native claude.exe; reinstall or update Claude Code", binary)
	default:
		return nil
	}
}

func claudeSessionMeta(cfg acpdriver.LaunchConfig) map[string]any {
	meta := map[string]any{}
	standing := strings.TrimSpace(cfg.SystemPrompt)
	if !cfg.DisableTools && claudeTodoToolsEnabled(cfg.Env) {
		if standing != "" {
			standing += "\n\n"
		}
		standing += claudePlanGuidance
	}
	if standing != "" && cfg.DisableTools {
		meta["systemPrompt"] = standing
	} else if standing != "" {
		// Append AO's standing instructions to Claude Code's own prompt. Replacing
		// the preset would discard Claude's native coding/tool instructions.
		meta["systemPrompt"] = map[string]any{
			"type": "preset", "preset": "claude_code", "append": standing,
		}
	}
	// Claude Code starts cycles on its own after an AO turn, for example to answer
	// a finished background task. AO has no turn for those, so the SDK's own
	// running/idle report is the only sign that the agent is working.
	rawMessages := []map[string]string{{"type": "system", "subtype": "session_state_changed"}, {"type": "system", "subtype": "init"}}

	// Also per session, so a choice made after the adapter started still applies.
	// Remote Control stays off in AO chats: the flag settings layer outranks the
	// user's settings and /config, so claude-agent-acp never starts it on a wake.
	options := map[string]any{"settings": map[string]any{"remoteControlAtStartup": false}}
	if cfg.PromptSuggestions && !cfg.DisableTools {
		// Claude Code writes the suggestion after each turn but the first, on the turn's prompt cache;
		// the adapter drops it unless it is forwarded raw.
		options["promptSuggestions"] = true
		rawMessages = append(rawMessages, map[string]string{"type": "prompt_suggestion"})
	}
	claudeCode := map[string]any{"emitRawSDKMessages": rawMessages}
	meta["claudeCode"] = claudeCode
	env := map[string]string{}
	if window := cfg.Env[claudeAutoCompactWindowEnv]; window != "" {
		env[claudeAutoCompactWindowEnv] = window
	}
	if cfg.DisableTools {
		env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
		env["DISABLE_PROMPT_CACHING"] = "1"
		// With a title set, Claude Code skips its own model call to name the session.
		options["title"] = "Background task"
		options["tools"] = []string{}
		options["strictMcpConfig"] = true
		options["disallowedTools"] = []string{"mcp__*"}
	} else if cfg.ReadOnly {
		// The adapter passes these to Claude Code as --allowedTools and
		// --disallowedTools; deny rules hold in every permission mode.
		options["allowedTools"] = claudecode.ReviewerAllowedTools
		options["disallowedTools"] = claudecode.ReviewerDisallowedTools
	} else {
		// Starting a subagent asks no more than Claude's own Agent tool does.
		options["allowedTools"] = []string{"mcp__ao__subagent_start"}
		if cfg.NoFileEdits {
			// The workspace stays read-only in every mode, bypass included, whatever
			// the user's own allow rules say. Edits elsewhere ask, and AO allows only
			// those inside the orchestrator's artifacts folder.
			options["disallowedTools"] = claudecode.WorkspaceEditDenials(cfg.WorkspacePath)
		}
		if chrome := claudecode.ClaudeInChromeArgs(cfg.Env, cfg.WorkspacePath); chrome != nil {
			options["extraArgs"] = chrome
		}
	}
	if len(env) > 0 {
		options["env"] = env
	}
	if len(options) > 0 {
		claudeCode["options"] = options
	}
	return meta
}

const claudeAutoCompactWindowEnv = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"

func claudeSessionMode(permission ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(permission) {
	case ports.PermissionModeAcceptEdits:
		return "acceptEdits"
	case ports.PermissionModeAuto:
		return "auto"
	case ports.PermissionModeBypassPermissions:
		return "bypassPermissions"
	default:
		return ""
	}
}

// claudeModelFamily matches a full Claude model id such as "claude-haiku-5-5"
// or "claude-opus-4-5-20251101", capturing its family and version.
var claudeModelFamily = regexp.MustCompile(`^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$`)

// claudeModelName is the name Claude Code shows a model under: "Opus 5.5".
func claudeModelName(id string) string {
	match := claudeModelFamily.FindStringSubmatch(id)
	if match == nil {
		return ""
	}
	name := strings.ToUpper(match[1][:1]) + match[1][1:] + " " + match[2]
	if match[3] != "" {
		name += "." + match[3]
	}
	return name
}

func claudeSessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	options := make([]acpdriver.SessionOption, 0, 3)
	if claudeModelFamily.MatchString(settings.Model) {
		// Claude Code's chat lists a family's newest model by alias, so a full id
		// (as a terminal switch saves) is matched by name, never by family alias
		// ("haiku" is Haiku 4.5). One not offered keeps Claude Code's own model.
		options = append(options, acpdriver.SessionOption{ID: "model", Value: settings.Model, Optional: true, Name: claudeModelName(settings.Model)})
	} else if settings.Model != "" {
		options = append(options, acpdriver.SessionOption{ID: "model", Value: settings.Model})
	}
	if settings.Effort != "" {
		options = append(options, acpdriver.SessionOption{ID: "effort", Value: settings.Effort})
	}
	return options
}

type runtimeLaunch struct {
	sharedEntry string
	command     string
	args        []string
}

// resolveRuntime finds AO's packaged ACP runtime. Explicit command and path
// overrides keep headless development/test installs usable without coupling the
// backend to Electron's directory layout.
func resolveRuntime(ctx context.Context) (runtimeLaunch, error) {
	if err := ctx.Err(); err != nil {
		return runtimeLaunch{}, err
	}
	if command := strings.TrimSpace(os.Getenv("AO_CLAUDE_ACP_COMMAND")); command != "" {
		resolved, err := exec.LookPath(command)
		if err != nil {
			return runtimeLaunch{}, errors.Errorf("resolve AO_CLAUDE_ACP_COMMAND %q: %w", command, err)
		}
		return runtimeLaunch{command: resolved}, nil
	}

	runtimeDir := strings.TrimSpace(os.Getenv("AO_ACP_RUNTIME_DIR"))
	if runtimeDir == "" {
		runtimeDir = runtimeDirectoryBesideExecutable()
	}
	if runtimeDir == "" {
		return runtimeLaunch{}, errors.New("the Orchestrator ACP runtime is not installed")
	}
	node := filepath.Join(runtimeDir, "node", "bin", "node")
	if runtime.GOOS == "windows" {
		node = filepath.Join(runtimeDir, "node", "node.exe")
	}
	entry := filepath.Join(runtimeDir, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
	if err := requireFile(node, "packaged Node runtime"); err != nil {
		return runtimeLaunch{}, err
	}
	if err := requireFile(entry, "claude-agent-acp entrypoint"); err != nil {
		return runtimeLaunch{}, err
	}
	if err := requireNodeVersion(ctx, node); err != nil {
		return runtimeLaunch{}, err
	}
	// The entry stays in the packaged runtime, so module resolution is
	// unchanged even when an Intel Mac launches a re-signed copy of Node.
	node, err := jitCapableNode(ctx, node)
	if err != nil {
		return runtimeLaunch{}, err
	}
	launch := runtimeLaunch{command: node, args: []string{entry}}
	shared := filepath.Join(runtimeDir, "claude-host.mjs")
	if info, err := os.Stat(shared); err == nil && info.Mode().IsRegular() {
		launch.sharedEntry = shared
	}
	return launch, nil
}

func runtimeDirectoryBesideExecutable() string {
	executable, err := os.Executable()
	if err != nil {
		return ""
	}
	resources := filepath.Dir(filepath.Dir(executable))
	for _, candidate := range []string{
		filepath.Join(resources, "acp-runtime"),
		filepath.Join(resources, "resources", "acp-runtime"),
	} {
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return ""
}

func requireFile(path, label string) error {
	info, err := os.Stat(path)
	if err != nil {
		return errors.Errorf("%s at %s: %w", label, path, err)
	}
	if info.IsDir() {
		return errors.Errorf("%s at %s is a directory", label, path)
	}
	return nil
}

// nodeVersionsChecked remembers which Node executables already passed the
// version check. The packaged runtime does not change while the daemon runs,
// and running `node --version` for every chat start cost a process spawn each.
var nodeVersionsChecked sync.Map

func requireNodeVersion(ctx context.Context, node string) error {
	if _, ok := nodeVersionsChecked.Load(node); ok {
		return nil
	}
	// node is the explicit AO override or the validated executable inside AO's
	// packaged resources, never prompt/provider input.
	out, err := aoprocess.CommandContext(ctx, node, "--version").Output() //nolint:gosec // Resolved local executable, not provider input.
	if err != nil {
		return errors.Errorf("run packaged Node: %w", err)
	}
	version := strings.TrimSpace(strings.TrimPrefix(string(out), "v"))
	majorText, _, _ := strings.Cut(version, ".")
	major, err := strconv.Atoi(majorText)
	if err != nil || major < minimumNodeMajor {
		return errors.Errorf("claude-agent-acp requires Node %d+; found %q", minimumNodeMajor, strings.TrimSpace(string(out)))
	}
	nodeVersionsChecked.Store(node, struct{}{})
	return nil
}

func claudeCompactionMessage(text string, _ map[string]any) (acpdriver.CompactionReport, bool) {
	switch text {
	case "Compacting...":
		return acpdriver.CompactionReport{Status: "started"}, true
	case "\n\nCompacting completed.":
		return acpdriver.CompactionReport{Status: "completed"}, true
	}
	if reason, failed := strings.CutPrefix(text, "\n\nCompacting failed"); failed {
		return acpdriver.CompactionReport{Status: "failed", Reason: strings.TrimLeft(reason, ":. ")}, true
	}
	return acpdriver.CompactionReport{}, false
}
