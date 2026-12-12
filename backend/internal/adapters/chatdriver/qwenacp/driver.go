// Package qwenacp binds the user's own Qwen Code installation to AO's reusable
// ACP Chat transport.
package qwenacp

import (
	"context"
	"log/slog"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/qwen"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// New launches `qwen --acp` from the binary resolved by the Qwen Code agent
// plugin. Login, models, settings, and updates stay with the user's install.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return newDriver(plugin, versionProbe, log)
}

func newDriver(plugin nativeacp.Plugin, probe nativeacp.VersionProbe, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		// Subagents are tagged in Qwen's own way; see subagents.go.
		RewriteUpdates: newSubagentRewriter,
		Harness:        domain.HarnessQwen,
		HideCommand:    hiddenCommand,
		Configure:      configure,
		SessionMode:    sessionMode,
		SessionOptions: sessionOptions,
		VersionProbe:   probe,
		SteerDrain:     steerDrain,
		// Qwen reports compression as reply text; one row says it instead.
		CompactionMessage: compactionMessage,
		// Qwen lists and cancels its own tasks; see background_tasks.go.
		BackgroundTasks:    backgroundTasks,
		StopBackgroundTask: stopBackgroundTask,
		Capabilities: ports.ChatCapabilities{
			// Qwen enforces approval modes over session/request_permission.
			ports.ChatCapabilityApprovals: true,
		},
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"--acp"}
	qwen.AppendSessionFlags(&args, cfg.Permissions, cfg.Model)
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		args = append(args, "--append-system-prompt", prompt)
	}
	return args, nil, nil
}

// sessionMode maps AO's permission vocabulary onto Qwen Code's ACP mode ids.
// Qwen's own default is auto, so AO's default selects Ask Permissions.
func sessionMode(permission ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(permission) {
	case ports.PermissionModeDefault:
		return "default"
	case ports.PermissionModeAcceptEdits:
		return "auto-edit"
	case ports.PermissionModeAuto:
		return "auto"
	case ports.PermissionModeBypassPermissions:
		return "yolo"
	default:
		return ""
	}
}

func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	if model := strings.TrimSpace(settings.Model); model != "" {
		return []acpdriver.SessionOption{{ID: "model", Value: model}}
	}
	return nil
}
