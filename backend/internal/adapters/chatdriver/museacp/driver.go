// Package museacp binds the user's own Muse Code installation to AO's reusable ACP Chat transport.
package museacp

import (
	"context"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/muse"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	experimentalACPEnv = "MUSE_EXPERIMENTAL_ACP"
	modeOnRequest      = "onRequest"
	modeAllowAll       = "allowAll"
)

var hiddenCommands = acpdriver.HideCommands(
	"manage-settings",
	"import",
	"migrate",
	"resume-claude",
	"resume-codex",
)

var launch = nativeacp.RefuseDisabledTools("Muse ACP", configure)

// New launches `muse acp --trust-workspace`, matching the TUI launch, which already trusts the AO-created session workspace.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, driverConfig(), log)
}

func driverConfig() nativeacp.Config {
	return nativeacp.Config{
		Harness:              domain.HarnessMuse,
		Configure:            launch,
		SessionMode:          sessionMode,
		SessionOptions:       acpdriver.ModelOption,
		SessionPreamble:      acpdriver.StandingPreamble,
		VersionProbe:         versionProbe,
		SuppressSessionModes: true,
		HideCommand:          hiddenCommands,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("Muse ACP sandbox", sandboxState),
	}
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp", "--trust-workspace"}
	if ports.NormalizePermissionMode(cfg.Permissions) == ports.PermissionModeBypassPermissions {
		args = append(args, "--disable-sandbox")
	}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	env := map[string]string{experimentalACPEnv: "on"}
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		env[muse.DeveloperPromptEnvVar] = prompt
	}
	return args, env, nil
}

func sessionMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return modeAllowAll
	default:
		return modeOnRequest
	}
}

func sandboxState(mode ports.PermissionMode) string {
	if ports.NormalizePermissionMode(mode) == ports.PermissionModeBypassPermissions {
		return "disabled"
	}
	return "enabled"
}
