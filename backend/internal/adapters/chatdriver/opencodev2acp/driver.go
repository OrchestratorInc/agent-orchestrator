// Package opencodev2acp binds the user's OpenCode 2 installation to AO's
// reusable ACP Chat transport.
package opencodev2acp

import (
	"context"
	"fmt"
	"log/slog"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeidentity"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `opencode acp` from the exact major-two binary resolved by the
// OpenCode 2 agent plugin. The shared ACP driver owns the detached host and
// transport lifecycle.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness: domain.HarnessOpenCodeV2,
		Configure: func(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			binary, err := plugin.ResolveBinary(ctx)
			if err != nil {
				return nil, nil, fmt.Errorf("opencode-v2 ACP: resolve binary: %w", err)
			}
			return configureWithBinary(ctx, cfg, binary)
		},
		SessionMode:          sessionMode,
		SessionOptions:       sessionOptions,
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
	binary, err := opencodev2.New().ResolveBinary(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("opencode-v2 ACP: resolve binary: %w", err)
	}
	return configureWithBinary(ctx, cfg, binary)
}

func configureWithBinary(ctx context.Context, cfg acpdriver.LaunchConfig, binary string) ([]string, map[string]string, error) {
	content, err := opencodev2.PrepareACPConfigContent(
		cfg.Env["OPENCODE_CONFIG_CONTENT"], cfg.SystemPrompt, cfg.Permissions)
	if err != nil {
		return nil, nil, err
	}
	dataHome, err := opencodev2.LaunchDataHome(ctx, binary)
	if err != nil {
		return nil, nil, fmt.Errorf("opencode-v2 ACP: prepare data home: %w", err)
	}
	env := map[string]string{"OPENCODE_CONFIG_CONTENT": content, "XDG_DATA_HOME": dataHome}
	return []string{"acp"}, env, nil
}

// DiscoverConfigOptions uses Chat's inline config and isolated data home so
// discovery sees the providers the launched ACP session will accept. The probe
// session is deleted afterwards so it never shows in OpenCode's history.
func DiscoverConfigOptions(ctx context.Context, request ports.AgentModelDiscoveryRequest, log *slog.Logger) ([]ports.ChatConfigOption, error) {
	args, overrides, err := configure(ctx, acpdriver.LaunchConfig{Env: request.Env})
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
	return acpdriver.DiscoverConfigOptionsWithoutHistory(ctx, launch, request.WorkingDir,
		acpdriver.CommandProbeCleanup(launch, request.WorkingDir, deleteSessionArgs), log)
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

func validateTurnSettings(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
	if settings.Model == "" {
		return nil
	}
	provider, model, found := strings.Cut(settings.Model, "/")
	if !found || provider == "" || model == "" ||
		strings.TrimSpace(provider) != provider || strings.TrimSpace(model) != model {
		return fmt.Errorf("%w: OpenCode 2 model %q must use provider/model format (for example, anthropic/claude-sonnet); select a full model ID from `opencode models`, or clear the model override to use agent settings", ports.ErrChatConfigOptionInvalid, settings.Model)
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
