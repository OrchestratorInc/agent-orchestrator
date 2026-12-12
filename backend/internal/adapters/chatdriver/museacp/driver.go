// Package museacp binds the user's own Muse Code installation to AO's reusable ACP Chat transport.
package museacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `muse acp --trust-workspace`, matching the TUI launch, which already trusts the AO-created session workspace.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessMuse,
		Configure:        configure,
		SessionPreamble:  acpdriver.StandingPreamble,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp", "--trust-workspace"}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, nil, nil
}
