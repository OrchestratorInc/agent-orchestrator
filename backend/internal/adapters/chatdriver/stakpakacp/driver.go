// Package stakpakacp binds the user's own Stakpak installation to AO's reusable ACP Chat transport.
package stakpakacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const bindingName = "stakpak-acp"

// launch refuses text-only background calls (task naming): Stakpak has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("Stakpak ACP", configure)

// New launches `stakpak acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:   domain.HarnessStakpak,
		Configure: launch,
		// Stakpak 0.3.88 answers session/load by recording the id only.
		LoadLosesContext: true,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

// configure passes AO's standing instructions through `stakpak acp --system-prompt-file`, the same channel the TUI launch uses.
func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		path, err := acpdriver.WriteSessionPrompt(ctx, cfg, bindingName, "system-prompt.md", prompt)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, "--system-prompt-file", path)
	}
	return args, nil, nil
}
