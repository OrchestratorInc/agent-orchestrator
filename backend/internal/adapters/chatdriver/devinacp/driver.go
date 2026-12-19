// Package devinacp binds the user's own Devin for Terminal installation to AO's reusable ACP Chat transport.
package devinacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// permissionModeEnv is Devin's documented permission-mode environment variable; `devin acp` reads it at launch.
const permissionModeEnv = "DEVIN_PERMISSION_MODE"

// launch refuses text-only background calls (task naming): Devin has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("Devin ACP", configure)

// New launches `devin acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessDevin,
		Configure:            launch,
		SessionPreamble:      acpdriver.StandingPreamble,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("Devin permission mode", permissionMode),
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, map[string]string{permissionModeEnv: permissionMode(cfg.Permissions)}, nil
}

// permissionMode maps AO's modes onto Devin's: normal auto-approves read-only tools, accept-edits adds workspace edits, smart lets Devin's fast model run actions it judges safe, and dangerous auto-approves all tools.
func permissionMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits:
		return "accept-edits"
	case ports.PermissionModeAuto:
		return "smart"
	case ports.PermissionModeBypassPermissions:
		return "dangerous"
	default:
		return "normal"
	}
}
