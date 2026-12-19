// Package clineacp binds the user's own Cline CLI installation to AO's reusable
// ACP Chat transport.
//
// Cline exposes ACP natively via `cline --acp`; AO launches the exact binary
// resolved by the existing Cline agent plugin, so sign-in, models, providers,
// organization billing, and settings remain the user's own.
package clineacp

import (
	"context"
	"log/slog"
	"os"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/cline"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// New launches `cline --acp` from the exact binary resolved by the existing
// Cline agent plugin. Model and provider catalogs, Plan/Act modes, and the
// per-session auto-approve toggle come from the live ACP session
// advertisements. Cline owns tools and credentials; AO resolves permissions
// through ACP.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessCline,
		Configure:            nativeacp.RefuseDisabledTools("Cline ACP", configure),
		PermissionPolicy:     acpdriver.StandardPermissionPolicy(),
		SessionOptions:       acpdriver.ModelOption,
		EmptyTurnNotice:      "Cline returned no response. Check the selected provider's credits and sign-in, then retry.",
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("Cline ACP auto-approval", autoApprove),
	}, log)
}

// autoApprove is the `--auto-approve` value a mode launches with. Default and
// accept-edits launch identically and differ only in the live permission
// policy, as do auto and bypass, so switching within a pair needs no restart.
func autoApprove(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return "true"
	}
	return ""
}

// configure builds the `cline --acp` argv. Cline's ACP entrypoint reads its
// launch defaults from CLINE_MODEL/CLINE_PROVIDER rather than the `--model`
// flag, which is ignored once `--acp` is set, so the model is delivered as an
// environment override. AO also forwards the saved provider selection so ACP
// cannot substitute the first available OAuth account. Explicit CLINE_PROVIDER
// overrides take precedence. ACP also ignores the model saved for the provider,
// so without an AO model choice or an explicit CLINE_MODEL the saved model is
// forwarded. Only an explicit auto/bypass choice enables `--auto-approve true`;
// Cline deliberately refuses to auto-approve ACP sessions otherwise.
//
// A provider outside Cline's own sign-ins needs CLINE_API_KEY: ACP ignores the
// key saved in providers.json, so cline.CheckACPCredential refuses the launch.
//
// Standing instructions are not injectable in ACP mode: Cline ignores `--system`
// there and reads its rules from the workspace, so AO's role prompt is not
// forwarded. This is documented in docs/harnesses/acp-bindings.md.
func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"--acp"}
	if value := autoApprove(cfg.Permissions); value != "" {
		args = append(args, "--auto-approve", value)
	}
	selection, err := cline.ResolveACPSelection(ctx, cfg.WorkspacePath, cfg.Env)
	if err != nil {
		return nil, nil, err
	}
	if err := cline.CheckACPCredential(selection.Provider, cfg.Env); err != nil {
		return nil, nil, err
	}
	var env map[string]string
	if selection.Provider != "" {
		env = map[string]string{"CLINE_PROVIDER": selection.Provider}
	}
	model := strings.TrimSpace(cfg.Model)
	if model == "" && !modelOverridden(cfg.Env) {
		model = selection.Model
	}
	if model != "" {
		if env == nil {
			env = make(map[string]string)
		}
		env["CLINE_MODEL"] = model
	}
	return args, env, nil
}

// modelOverridden reports an explicit CLINE_MODEL in the launch overlay or the
// daemon environment, which the saved model must not replace.
func modelOverridden(env map[string]string) bool {
	if value, ok := env["CLINE_MODEL"]; ok {
		return strings.TrimSpace(value) != ""
	}
	return strings.TrimSpace(os.Getenv("CLINE_MODEL")) != ""
}
