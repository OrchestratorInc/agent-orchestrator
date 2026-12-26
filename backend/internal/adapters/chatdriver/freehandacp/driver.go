// Package freehandacp binds the user's own Freehand installation to AO's reusable ACP Chat transport.
package freehandacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// launch refuses text-only background calls (task naming): Freehand has no
// way to switch off its bash tool, so naming falls back at once instead of
// running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("Freehand ACP", configure)

// New launches `freehand [--model M] acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness: domain.HarnessFreehand,
		Capabilities: ports.ChatCapabilities{
			// Freehand runs bash without ever sending session/request_permission,
			// so AO's admission floor opens its Chats only in bypass-permissions, as for Pi.
			ports.ChatCapabilityApprovals: false,
		},
		Configure:       launch,
		SessionPreamble: acpdriver.StandingPreamble,
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	var args []string
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return append(args, "acp"), nil, nil
}
