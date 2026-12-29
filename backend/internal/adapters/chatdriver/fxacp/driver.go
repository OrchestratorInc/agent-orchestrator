// Package fxacp binds the user's own fx installation to AO's reusable ACP Chat transport.
package fxacp

import (
	"context"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
)

// launch refuses text-only background calls (task naming): fx has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("fx ACP", configure)

// New launches `fx acp --permission-mode <mode>`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessFX,
		Configure:            launch,
		SessionPreamble:      acpdriver.StandingPreamble,
		ReopenOnStop:         true,
		SuppressSessionModes: true,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("fx permission mode", permissionMode),
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp", "--permission-mode", permissionMode(cfg.Permissions)}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, nil, nil
}

// permissionMode maps AO's modes onto fx's ask, auto (fx reviews unresolved requests itself) and full-access.
func permissionMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto:
		return "auto"
	case ports.PermissionModeBypassPermissions:
		return "full-access"
	default:
		return "ask"
	}
}
