// Package openhandsacp binds the user's own OpenHands CLI installation to AO's reusable ACP Chat transport.
package openhandsacp

import (
	"context"
	"log/slog"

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

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	if flag := confirmationFlag(cfg.Permissions); flag != "" {
		args = append(args, flag)
	}
	return args, nil, nil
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
