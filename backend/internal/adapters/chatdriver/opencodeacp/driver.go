// Package opencodeacp binds the user's own OpenCode installation to AO's
// reusable ACP Chat transport.
package opencodeacp

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeidentity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// New launches `opencode acp` from the exact binary resolved by the existing
// OpenCode agent plugin. AO adds only a per-session inline overlay for its
// standing instructions and an explicit bypass-permissions choice.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessOpenCode,
		Configure:            configure,
		SessionOptions:       sessionOptions,
		PermissionPolicy:     permissionPolicy,
		ValidateTurnSettings: validateTurnSettings,
		DecodeProviderConversationID: func(providerID string) (string, error) {
			return opencodeidentity.Decode(domain.HarnessOpenCode, providerID)
		},
		ResolveVersionError: resolveVersionError,
	}, log)
}

var installedVersionPattern = regexp.MustCompile(`\d+\.\d+\.\d+`)

// resolveVersionError reads an OpenCode older than OpenCode 1, the first
// release whose `opencode acp` AO's Chat supports, as one to update.
func resolveVersionError(err error) *ports.ChatAgentVersionError {
	var mismatch *opencode.IncompatibleVersionError
	if !errors.As(err, &mismatch) || mismatch.FoundMajor >= mismatch.ExpectedMajor {
		return nil
	}
	return &ports.ChatAgentVersionError{
		Harness:   domain.HarnessOpenCode,
		Product:   "OpenCode",
		Installed: installedVersionPattern.FindString(mismatch.FoundVersion),
		Minimum:   fmt.Sprintf("%d.0.0", mismatch.ExpectedMajor),
	}
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	content, err := opencode.PrepareACPConfigContent(
		cfg.Env["OPENCODE_CONFIG_CONTENT"], cfg.SystemPrompt, cfg.Permissions, cfg.NoFileEdits)
	if err != nil {
		return nil, nil, err
	}
	return []string{"acp"}, map[string]string{"OPENCODE_CONFIG_CONTENT": content}, nil
}

// DiscoverConfigOptions reads the same session catalog and inline config as
// Chat startup, without sending a prompt or applying a model override.
// OpenCode keeps every session/new in the user's history, so the probe session
// is deleted afterwards: over ACP when advertised, else with the CLI.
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

// ProbeModelConfigOptions selects one advertised model in a disposable ACP
// session and returns the configuration options that model advertises.
func ProbeModelConfigOptions(ctx context.Context, request ports.AgentModelDiscoveryRequest, log *slog.Logger) ([]ports.ChatConfigOption, error) {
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
	return acpdriver.ProbeModelConfigOptions(ctx, launch, request.WorkingDir, request.Model,
		acpdriver.CommandProbeCleanup(launch, request.WorkingDir, deleteSessionArgs), acpdriver.ProbeSettle{}, log)
}

func deleteSessionArgs(sessionID string) []string {
	return []string{"session", "delete", sessionID}
}

func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	options := make([]acpdriver.SessionOption, 0, 2)
	if settings.Model != "" {
		options = append(options, acpdriver.SessionOption{ID: "model", Value: settings.Model})
	}
	// OpenCode advertises effort as id "effort" (category "thought_level") with
	// the model's variant names as values. The model setter resets the variant
	// to "default" else the first variant when no explicit variant is given,
	// so the model must be applied first and the effort second.
	if settings.Effort != "" {
		options = append(options, acpdriver.SessionOption{ID: "effort", Value: settings.Effort})
	}
	if len(options) == 0 {
		return nil
	}
	return options
}

// OpenCode parses model overrides as provider/model. A provider display name is
// not an alias for its configured default model; keep that default only when
// the override is empty. Leave model availability to the user's OpenCode.
func validateTurnSettings(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
	if settings.Model == "" {
		return nil
	}
	provider, model, found := strings.Cut(settings.Model, "/")
	if !found || strings.TrimSpace(provider) == "" || strings.TrimSpace(model) == "" {
		return errors.Errorf("%w: OpenCode model %q must use provider/model format (for example, anthropic/claude-sonnet); select a full model ID from `opencode models`, or clear the model override to use agent settings", ports.ErrChatConfigOptionInvalid, settings.Model)
	}
	return nil
}

// permissionPolicy is AO's side of accept-edits and auto, and mirrors how
// OpenCode implements --auto: reply to each permission request rather than
// granting anything up front. A tool the user or repository denied never
// raises a request, so provider policy stays authoritative and AO never has to
// reconstruct it. Bypass needs no entry — its agent allows everything, so
// nothing is asked.
func permissionPolicy(
	mode ports.PermissionMode,
	params acpsdk.RequestPermissionRequest,
) (acpsdk.PermissionOptionId, bool) {
	mode = ports.NormalizePermissionMode(mode)
	kind := params.ToolCall.Kind
	if mode != ports.PermissionModeAuto && (mode != ports.PermissionModeAcceptEdits || kind == nil ||
		(*kind != acpsdk.ToolKindEdit && *kind != acpsdk.ToolKindDelete && *kind != acpsdk.ToolKindMove)) {
		return "", false
	}
	// Once, not always: --auto answers each request and persists nothing.
	for _, option := range params.Options {
		if option.Kind == acpsdk.PermissionOptionKindAllowOnce {
			return option.OptionId, true
		}
	}
	return "", false
}
