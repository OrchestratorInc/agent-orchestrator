// Package primeagentacp binds the user's own Prime Agent installation to AO's reusable ACP Chat transport.
package primeagentacp

import (
	"context"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
)

// launch refuses text-only background calls (task naming): Prime Agent has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
func launch(plugin *primeagent.Plugin) nativeacp.Configure {
	return nativeacp.RefuseDisabledTools("Prime Agent ACP", func(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
		// Reopening a chat skips PreLaunch.
		if !cfg.ReconnectOnly {
			plugin.RetireStaleDaemon(ctx, cfg.DataDir, cfg.Env)
		}
		return configure(ctx, cfg)
	})
}

// New launches `prime-agent --mode acp`.
func New(plugin *primeagent.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessPrimeAgent,
		Configure:        launch(plugin),
		VersionProbe:     versionProbe,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"--mode", "acp"}
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		args = append(args, "--append-system-prompt", prompt)
	}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, nil, nil
}
