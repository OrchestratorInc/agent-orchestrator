// Package grokacp binds the user's Grok Build installation to AO's ACP Chat transport.
package grokacp

import (
	"context"
	"log/slog"
	"runtime"
	"slices"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/grok"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// New launches the executable resolved by the Grok agent plugin. Grok keeps
// ownership of its cached login, model catalog, and native session history.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:     domain.HarnessGrok,
		HideCommand: hiddenCommands,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityHistory: true,
		},
		Configure:       configure,
		AfterInitialize: authenticate,
		SessionOptions:  sessionOptions,
		SessionMeta:     sessionMeta,
		// Subagents are announced over ACP; see subagents.go.
		AnnouncedSubagents:   announcedSubagents(),
		ValidateTurnSettings: validateTurnSettings,
		// Grok lists and kills its own tasks; see background_tasks.go.
		BackgroundTasks:    backgroundTasks,
		StopBackgroundTask: stopBackgroundTask,
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	if cfg.DisableTools {
		// Grok ACP has no verified way to remove every native tool. In
		// particular, an empty agent-profile tool list still enables defaults.
		// Refuse text-only background calls before starting a native process.
		return nil, nil, errors.Errorf("%w: Grok ACP cannot disable native tools", ports.ErrChatCapabilityUnavailable)
	}
	if err := validateTurnSettings(cfg.Permissions, ports.ChatTurnSettings{Approval: cfg.Permissions}); err != nil {
		return nil, nil, err
	}
	args := []string{"--no-auto-update", "agent"}
	if ports.NormalizePermissionMode(cfg.Permissions) == ports.PermissionModeBypassPermissions {
		// Only explicit bypass disables Grok's command review. Auto uses the
		// native reviewer via session metadata, matching the TUI's auto mode.
		args = append(args, "--always-approve")
	}
	return append(args, "stdio"), nil, nil
}

func validateTurnSettings(initial ports.PermissionMode, settings ports.ChatTurnSettings) error {
	initial = ports.NormalizePermissionMode(initial)
	requested := initial
	if settings.Approval != "" {
		requested = ports.NormalizePermissionMode(settings.Approval)
	}
	switch requested {
	case ports.PermissionModeDefault, ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
	default:
		return errors.Errorf("%w: Grok ACP does not offer permission mode %q", ports.ErrChatPermissionModeUnsupported, requested)
	}
	if requested != initial {
		return errors.Errorf("%w: changing Grok ACP permissions from %q to %q requires restarting Chat",
			ports.ErrChatPermissionModeUnsupported, initial, requested)
	}
	return nil
}

// Grok advertises these config options alongside its legacy models block.
// Use session/set_config_option so a model switch returns the rebuilt catalog.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	var options []acpdriver.SessionOption
	if model := strings.TrimSpace(settings.Model); model != "" {
		options = append(options, acpdriver.SessionOption{ID: "model", Value: model})
	}
	if effort := strings.TrimSpace(settings.Effort); effort != "" {
		options = append(options, acpdriver.SessionOption{ID: "reasoning_effort", Value: effort})
	}
	return options
}

// Grok reads these ACP extensions for native command review and system rules.
// The transport also sends them when loading or resuming a native session.
func sessionMeta(cfg acpdriver.LaunchConfig) map[string]any {
	var meta map[string]any
	if ports.NormalizePermissionMode(cfg.Permissions) == ports.PermissionModeAuto {
		meta = map[string]any{"autoMode": true}
	}
	if rules := strings.TrimSpace(cfg.SystemPrompt); rules != "" {
		if meta == nil {
			meta = make(map[string]any)
		}
		meta["rules"] = rules
	}
	return meta
}

func authenticate(ctx context.Context, conn *acpsdk.ClientSideConnection, init acpsdk.InitializeResponse, cfg acpdriver.LaunchConfig) error {
	env := processenv.Merge(cfg.Env)
	hasKey := slices.ContainsFunc(env, func(entry string) bool {
		name, value, _ := strings.Cut(entry, "=")
		return (name == "XAI_API_KEY" || runtime.GOOS == "windows" && strings.EqualFold(name, "XAI_API_KEY")) && strings.TrimSpace(value) != ""
	})
	methods := authMethods(init, hasKey, func() string {
		if cfg.ResolvedBinary == "" {
			return ""
		}
		probe, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		cmd := aoprocess.CommandContext(probe, cfg.ResolvedBinary, "--version")
		cmd.Env = env
		cmd.WaitDelay = time.Second
		output, err := cmd.Output()
		if err != nil {
			return ""
		}
		return grok.BannerVersion(string(output))
	})
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var err error
	for _, method := range methods {
		_, err = conn.Authenticate(ctx, acpsdk.AuthenticateRequest{MethodId: method, Meta: map[string]any{"headless": true}})
		var rejected *acpsdk.RequestError
		if !errors.As(err, &rejected) || rejected.Code != -32000 {
			return err
		}
	}
	return err
}

func authMethods(init acpsdk.InitializeResponse, hasKey bool, version func() string) []string {
	var cached, apiKey, login bool
	for _, method := range init.AuthMethods {
		if method.Agent == nil {
			continue
		}
		switch method.Agent.Id {
		case "cached_token":
			cached = true
		case "xai.api_key":
			apiKey = true
		case "grok.com":
			login = true
		}
	}
	if cached && apiKey && hasKey {
		return []string{"cached_token", "xai.api_key"}
	}
	if cached {
		return []string{"cached_token"}
	}
	if apiKey {
		return []string{"xai.api_key"}
	}
	// Grok 1.0.116 accepts an environment key but advertises only browser login.
	if login && hasKey && strings.HasPrefix(version(), "1.") {
		return []string{"xai.api_key"}
	}
	return nil
}
