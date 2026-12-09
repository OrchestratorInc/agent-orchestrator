// Package minimaxcodeacp binds the user's own MiniMax Code installation to AO's reusable ACP Chat transport.
package minimaxcodeacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const bindingName = "minimax-code-acp"

// New launches `mcode acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessMiniMaxCode,
		Configure:        configure,
		SessionOptions:   acpdriver.ModelOption,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

// configure appends AO's standing instructions to MiniMax Code's own identity prompt through its documented --append-system-prompt-file flag.
func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		path, err := acpdriver.WriteSessionPrompt(ctx, cfg, bindingName, "standing.md", prompt)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, "--append-system-prompt-file", path)
	}
	return args, nil, nil
}
