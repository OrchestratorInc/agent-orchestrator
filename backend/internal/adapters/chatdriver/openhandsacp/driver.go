// Package openhandsacp binds the user's own OpenHands CLI installation to AO's reusable ACP Chat transport.
package openhandsacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `openhands acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessOpenHands,
		Configure:            configure,
		SessionPreamble:      acpdriver.StandingPreamble,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("OpenHands confirmation mode", confirmationFlag),
	}, log)
}

// configure mirrors the TUI: OpenHands reads LLM_* overrides only with --override-with-envs, so a selected model is passed as LLM_MODEL with that flag, and the flag is also set when the session's own environment carries an LLM_* value.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	var env map[string]string
	if model := strings.TrimSpace(cfg.Model); model != "" {
		env = map[string]string{"LLM_MODEL": model}
		args = append(args, "--override-with-envs")
	} else if hasSessionLLMEnv(cfg.Env) {
		args = append(args, "--override-with-envs")
	}
	if flag := confirmationFlag(cfg.Permissions); flag != "" {
		args = append(args, flag)
	}
	return args, env, nil
}

func hasSessionLLMEnv(env map[string]string) bool {
	for _, name := range []string{"LLM_API_KEY", "LLM_MODEL", "LLM_BASE_URL"} {
		if strings.TrimSpace(env[name]) != "" {
			return true
		}
	}
	return false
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
