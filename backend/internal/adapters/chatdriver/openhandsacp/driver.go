// Package openhandsacp binds the user's own OpenHands CLI installation to AO's reusable ACP Chat transport.
package openhandsacp

import (
	"context"
	"log/slog"
	"os"
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// launch refuses text-only background calls (task naming): OpenHands has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("OpenHands ACP", configure)

// New launches `openhands acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessOpenHands,
		Configure:            launch,
		SessionPreamble:      acpdriver.StandingPreamble,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("OpenHands confirmation mode", confirmationFlag),
	}, log)
}

// configure mirrors the TUI: OpenHands reads LLM_* overrides only with --override-with-envs, so a selected model is
// passed as LLM_MODEL with that flag. The flag is also set for an LLM_API_KEY the process will see (the session's own
// value, even an explicit "", else the daemon's) and for an LLM_MODEL or LLM_BASE_URL set in the session itself.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	var env map[string]string
	if model := strings.TrimSpace(cfg.Model); model != "" {
		env = map[string]string{"LLM_MODEL": model}
		args = append(args, "--override-with-envs")
	} else if sessionEnv(cfg.Env, "LLM_API_KEY") != "" || explicitEnv(cfg.Env, "LLM_MODEL") || explicitEnv(cfg.Env, "LLM_BASE_URL") {
		args = append(args, "--override-with-envs")
	}
	if flag := confirmationFlag(cfg.Permissions); flag != "" {
		args = append(args, flag)
	}
	return args, env, nil
}

func explicitEnv(env map[string]string, name string) bool {
	return strings.TrimSpace(env[name]) != ""
}

func sessionEnv(env map[string]string, name string) string {
	if value, ok := env[name]; ok {
		return value
	}
	return os.Getenv(name)
}

// confirmationFlag mirrors the TUI launch: auto lets OpenHands' LLM security analyzer confirm only risky actions, and bypass approves everything.
func confirmationFlag(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto:
		return "--llm-approve"
	case ports.PermissionModeBypassPermissions:
		return "--always-approve"
	default:
		return ""
	}
}
