// Package opencodev2acp binds the user's OpenCode 2 installation to AO's
// reusable ACP Chat transport.
package opencodev2acp

import (
	"context"
	"log/slog"
	"os"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeidentity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// New launches `opencode acp` from the exact major-two binary resolved by the
// OpenCode 2 agent plugin. The shared ACP driver owns the detached host and
// transport lifecycle.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessOpenCodeV2,
		Configure:            configure,
		SessionMode:          sessionMode,
		SessionOptions:       sessionOptions,
		SplitModelVariant:    splitModelVariant,
		PermissionPolicy:     permissionPolicy,
		ValidateTurnSettings: validateTurnSettings,
		EncodeProviderConversationID: func(providerID string) string {
			return opencodeidentity.Encode(domain.HarnessOpenCodeV2, providerID)
		},
		DecodeProviderConversationID: func(providerID string) (string, error) {
			return opencodeidentity.Decode(domain.HarnessOpenCodeV2, providerID)
		},
	}, log)
}

func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	config, ok := cfg.Env["OPENCODE_CONFIG_CONTENT"]
	if !ok {
		config = os.Getenv("OPENCODE_CONFIG_CONTENT")
	}
	content, err := opencodev2.PrepareACPConfigContent(config, cfg.SystemPrompt, cfg.Permissions, cfg.NoFileEdits)
	if err != nil {
		return nil, nil, err
	}
	dataHome, err := opencodev2.LaunchDataHome(ctx, cfg.ResolvedBinary, cfg.WorkspacePath, cfg.ProviderConversationID, cfg.Env)
	if err != nil {
		return nil, nil, errors.Errorf("opencode-v2 ACP: prepare data home: %w", err)
	}
	env := map[string]string{"OPENCODE_CONFIG_CONTENT": content}
	opencodev2.SetDataHome(env, dataHome)
	return []string{"acp"}, env, nil
}

// DiscoverConfigOptions uses Chat's inline config and isolated data home so
// discovery sees the providers the launched ACP session will accept. The probe
// session is deleted afterwards so it never shows in OpenCode's history.
func DiscoverConfigOptions(ctx context.Context, request ports.AgentModelDiscoveryRequest, log *slog.Logger) ([]ports.ChatConfigOption, error) {
	args, overrides, err := configure(ctx, acpdriver.LaunchConfig{Env: request.Env, WorkspacePath: request.WorkingDir, ResolvedBinary: request.Binary})
	if err != nil {
		return nil, err
	}
	env := make(map[string]string, len(request.Env)+len(overrides))
	for key, value := range request.Env {
		env[key] = value
	}
	for key, value := range overrides {
		env[key] = value
	}
	launch := acpdriver.Launch{Command: request.Binary, Args: args, Env: env}
	return acpdriver.DiscoverSettledConfigOptionsWithoutHistory(ctx, launch, request.WorkingDir,
		acpdriver.CommandProbeCleanup(launch, request.WorkingDir, deleteSessionArgs), discoverySettle, log)
}

// discoverySettle bounds the wait for OpenCode 2's late catalog. Its ACP server
// can answer session/new before plugins finish loading, then send the final
// model list in a config_option_update. The probe takes the latest list once
// updates go quiet for a second, and never waits more than five seconds, so a
// cold picker is not held up by an agent that keeps reloading.
var discoverySettle = acpdriver.ProbeSettle{Quiet: time.Second, Deadline: 5 * time.Second}

// ProbeModelConfigOptions selects one advertised model in a disposable ACP
// session and returns the configuration options that model advertises.
func ProbeModelConfigOptions(ctx context.Context, request ports.AgentModelDiscoveryRequest, log *slog.Logger) ([]ports.ChatConfigOption, error) {
	args, overrides, err := configure(ctx, acpdriver.LaunchConfig{Env: request.Env, WorkspacePath: request.WorkingDir, ResolvedBinary: request.Binary})
	if err != nil {
		return nil, err
	}
	env := make(map[string]string, len(request.Env)+len(overrides))
	for key, value := range request.Env {
		env[key] = value
	}
	for key, value := range overrides {
		env[key] = value
	}
	launch := acpdriver.Launch{Command: request.Binary, Args: args, Env: env}
	return acpdriver.ProbeModelConfigOptions(ctx, launch, request.WorkingDir, request.Model,
		acpdriver.CommandProbeCleanup(launch, request.WorkingDir, deleteSessionArgs), discoverySettle, log)
}

func deleteSessionArgs(sessionID string) []string {
	return []string{"session", "delete", sessionID, "--standalone"}
}

// OpenCode 2's ACP bridge advertises the built-in modes before custom agents
// have necessarily loaded. Keep the provider mode stable and implement AO's
// approval postures through permissionPolicy.
func sessionMode(ports.PermissionMode) string {
	return "build"
}

func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	options := make([]acpdriver.SessionOption, 0, 2)
	if settings.Model != "" {
		options = append(options, acpdriver.SessionOption{ID: "model", Value: settings.Model})
	}
	// Selecting a model may reset its variant, so effort is deliberately applied
	// after the provider's model option.
	if settings.Effort != "" {
		options = append(options, acpdriver.SessionOption{ID: "effort", Value: settings.Effort})
	}
	if len(options) == 0 {
		return nil
	}
	return options
}

// splitModelVariant maps provider/model#high to the base model plus an effort option.
func splitModelVariant(model string) (string, acpdriver.SessionOption, bool) {
	base, variant, found := strings.Cut(model, "#")
	if !found || base == "" || variant == "" || strings.Contains(variant, "#") {
		return "", acpdriver.SessionOption{}, false
	}
	return base, acpdriver.SessionOption{ID: "effort", Value: variant}, true
}

func validateTurnSettings(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
	if settings.Model == "" {
		return nil
	}
	provider, model, found := strings.Cut(settings.Model, "/")
	if !found || provider == "" || model == "" ||
		strings.TrimSpace(provider) != provider || strings.TrimSpace(model) != model {
		return errors.Errorf("%w: OpenCode 2 model %q must use provider/model format (for example, anthropic/claude-sonnet); select a full model ID from `opencode models`, or clear the model override to use agent settings", ports.ErrChatConfigOptionInvalid, settings.Model)
	}
	return nil
}

// Default leaves the request for a person. Accept-edits answers only edit-like
// requests, while auto answers every request that offers an allow-once choice.
// Bypass is enforced by the selected v2 agent, so it raises no request here.
func permissionPolicy(
	mode ports.PermissionMode,
	params acpsdk.RequestPermissionRequest,
) (acpsdk.PermissionOptionId, bool) {
	mode = ports.NormalizePermissionMode(mode)
	kind := params.ToolCall.Kind
	if mode != ports.PermissionModeAuto && mode != ports.PermissionModeBypassPermissions &&
		(mode != ports.PermissionModeAcceptEdits || kind == nil ||
			(*kind != acpsdk.ToolKindEdit && *kind != acpsdk.ToolKindDelete && *kind != acpsdk.ToolKindMove)) {
		return "", false
	}
	for _, option := range params.Options {
		if option.Kind == acpsdk.PermissionOptionKindAllowOnce {
			return option.OptionId, true
		}
	}
	return "", false
}
