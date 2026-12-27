// Package minimaxcodeacp binds the user's own MiniMax Code installation to AO's reusable ACP Chat transport.
package minimaxcodeacp

import (
	"context"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/minimaxcode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
)

const bindingName = "minimax-code-acp"

// launch refuses text-only background calls (task naming): MiniMax Code has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("MiniMax Code ACP", configure)

// New launches `mcode acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessMiniMaxCode,
		Configure:        launch,
		SessionOptions:   acpdriver.ModelOption,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
	}, log)
}

// configure appends AO's standing instructions to MiniMax Code's own identity prompt through its documented --append-system-prompt-file flag.
// A key saved in AO reaches Chat, which runs on the user's own profile, through a private config that refers to it.
func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		path, err := acpdriver.WriteSessionPrompt(ctx, cfg, bindingName, "standing.md", prompt)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, "--append-system-prompt-file", path)
	}
	config, ok, err := minimaxcode.SavedKeyConfig(cfg.Env)
	if err != nil {
		return nil, nil, err
	}
	if ok {
		if err := minimaxcode.CheckSavedKeyChat(ctx, cfg.ResolvedBinary); err != nil {
			return nil, nil, err
		}
		path, err := acpdriver.WriteSessionPrompt(ctx, cfg, bindingName, "saved-key-config.yaml", string(config))
		if err != nil {
			return nil, nil, err
		}
		args = append(args, "--config", path)
	}
	return args, nil, nil
}
