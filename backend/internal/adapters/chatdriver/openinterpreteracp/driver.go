// Package openinterpreteracp binds the user's own Open Interpreter (Rust) installation to AO's reusable ACP Chat transport.
package openinterpreteracp

import (
	"context"
	"log/slog"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `interpreter acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessOpenInterpreter,
		Configure:        configure,
		SessionOptions:   acpdriver.ModelOption,
		SessionPreamble:  acpdriver.StandingPreamble,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

func configure(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	return []string{"acp", "-c", "check_for_update_on_startup=false"}, nil, nil
}
