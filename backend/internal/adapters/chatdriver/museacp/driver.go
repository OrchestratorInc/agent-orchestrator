// Package museacp binds the user's own Muse Code installation to AO's reusable
// ACP Chat transport.
package museacp

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/muse"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `muse acp` from the binary resolved by the Muse agent plugin.
// Login, models and updates stay with the user's Muse installation.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:        domain.HarnessMuse,
		Configure:      configure,
		SessionMode:    sessionMode,
		SessionOptions: sessionOptions,
	}, log)
}

// configure starts the ACP server with a trusted workspace and the requested
// reasoning effort. AO's standing instructions use the same process-local
// developer-prompt channel as terminal sessions, so no project file changes.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp", "--trust-workspace"}
	if effort := strings.TrimSpace(cfg.Effort); effort != "" {
		quoted, err := json.Marshal(effort)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, "-c", "reasoning_effort="+string(quoted))
	}
	return args, muse.DeveloperPromptEnv(cfg.SystemPrompt), nil
}

// sessionMode maps AO's permission vocabulary onto Muse's ACP mode ids.
func sessionMode(permission ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(permission) {
	case ports.PermissionModeDefault:
		return "promptUnmatched"
	case ports.PermissionModeAcceptEdits:
		return "onRequest"
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		// The ACP host sets the sandbox at launch. This mode only changes approvals.
		return "allowAll"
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
