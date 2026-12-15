// Package geminiacp binds the user's own Gemini CLI installation to AO's reusable ACP Chat transport.
package geminiacp

import (
	"context"
	"log/slog"
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// launch refuses text-only background calls (task naming): Gemini has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("Gemini ACP", configure)

// New launches `gemini --acp` from the exact binary resolved by the existing Gemini agent plugin.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:         domain.HarnessGemini,
		Configure:       launch,
		SessionPreamble: acpdriver.StandingPreamble,
		// Gemini's modes are its approval modes, fixed at launch and chosen with AO's permission picker; offering
		// them as provider modes too would let the live mode drift from the approval AO stores and relaunches with.
		SuppressSessionModes: true,
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("Gemini CLI approval mode", approvalMode),
	}, log)
}

// configure mirrors the TUI launch: the session workspace is trusted for this process only (--skip-trust), and AO's mode selects --approval-mode.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"--acp", "--skip-trust", "--approval-mode", approvalMode(cfg.Permissions)}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, nil, nil
}

// approvalMode maps AO's permission mode onto Gemini's --approval-mode.
func approvalMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		// Like the TUI, auto keeps Gemini's shell and tool approvals; only bypass is yolo.
		return "auto_edit"
	case ports.PermissionModeBypassPermissions:
		return "yolo"
	default:
		return "default"
	}
}
