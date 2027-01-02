// Package kimiacp binds the user's own Kimi Code installation to AO's
// reusable ACP Chat transport.
package kimiacp

import (
	"context"
	"log/slog"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kimi"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
)

// New launches `kimi acp` from the exact binary resolved by the existing Kimi
// agent plugin. Authentication, model discovery, sessions, and configuration
// remain owned by that installation.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness: domain.HarnessKimi,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityHistory: true,
			ports.ChatCapabilityPlans:   true,
		},
		Configure:           configure,
		SessionPreamble:     sessionPreamble,
		SessionOptions:      sessionOptions,
		ReplaceResumedModel: replaceResumedModel,
		// Subagents are read from Kimi's session store; see subagents.go.
		SubagentJournal:      subagentJournal(plugin),
		ValidateTurnSettings: validateTurnSettings,
	}, log)
}

func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	if err := validateTurnSettings(cfg.Permissions, ports.ChatTurnSettings{Approval: cfg.Permissions}); err != nil {
		return nil, nil, err
	}
	if err := kimi.PrepareACPInstructions(ctx, cfg.WorkspacePath, cfg.SystemPrompt); err != nil {
		return nil, nil, err
	}
	// Imported bindings already hold a private native snapshot. Runtime setup
	// shares OAuth through the ordinary native-store link, without config seeding.
	if kimi.IsImportedHome(cfg.Env["KIMI_CODE_HOME"], cfg.DataDir) {
		overrides, _, err := kimi.ImportedRuntimeEnv(ctx, cfg.Env["KIMI_CODE_HOME"], cfg.DataDir, cfg.ProviderConversationID, cfg.WorkspacePath, cfg.Model, cfg.Env)
		return []string{"acp"}, overrides, err
	}
	// The chat runs in AO's Kimi home, which signs in with the user's own login.
	if err := kimi.ShareCredentials(cfg.DataDir); err != nil {
		return nil, nil, err
	}
	return []string{"acp"}, nil, nil
}

// sessionPreamble carries AO's instructions, with any handoff note, on the
// first prompt when the project owns .kimi-code/AGENTS.md: that file is the only
// one of Kimi Code's that AO writes, and kimi acp reads no session metadata.
func sessionPreamble(cfg acpdriver.LaunchConfig) []acpsdk.ContentBlock {
	standing := strings.TrimSpace(cfg.SystemPrompt)
	if standing == "" || !kimi.CodeInstructionsOwnedByProject(context.Background(), cfg.WorkspacePath) {
		return nil
	}
	return []acpsdk.ContentBlock{acpdriver.StandingInstructionsBlock(standing)}
}

// replaceResumedModel moves a session begun on a saved key to the default model
// once the user has a provider of their own and that key's model is gone.
func replaceResumedModel(cfg acpdriver.LaunchConfig, current string) string {
	if current != kimi.EnvModelAlias || (cfg.Model != "" && cfg.Model != kimi.EnvModelAlias) {
		return ""
	}
	return kimi.DefaultModel(cfg.Env["KIMI_CODE_HOME"])
}

func validateTurnSettings(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
	if mode := ports.NormalizePermissionMode(settings.Approval); mode != ports.PermissionModeDefault {
		return errors.Errorf("%w: Kimi ACP does not offer other session modes; requested %q",
			ports.ErrChatPermissionModeUnsupported, mode)
	}
	return nil
}

// sessionOptions maps AO's durable model choice onto Kimi's advertised legacy
// model selector. The generic ACP transport routes it through session/set_model.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	var options []acpdriver.SessionOption
	// The saved key's model is never a choice: it is the only one while it exists.
	if settings.Model != "" && settings.Model != kimi.EnvModelAlias {
		options = append(options, acpdriver.SessionOption{ID: "model", Value: settings.Model})
	}
	return options
}
