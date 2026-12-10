// Package kilocodeacp binds the user's own Kilo Code CLI installation to AO's
// reusable ACP Chat transport.
//
// The Kilo Code CLI (@kilocode/cli, binaries `kilo`/`kilocode`) is a fork of
// sst/opencode and exposes ACP through its native `acp` subcommand. AO launches
// the exact binary resolved by the existing Kilo Code agent plugin and reuses
// its KILO_CONFIG_CONTENT inline-config surface for standing instructions and
// permission modes.
package kilocodeacp

import (
	"context"
	"log/slog"
	"os"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/kilocode"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// New launches `kilocode acp` from the exact binary resolved by the existing
// Kilo Code agent plugin. Models and effort come from the live ACP session
// advertisements; the launch-selected agent keeps AO's standing instructions.
// Kilo Code owns tools, providers, and auth.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessKilocode,
		Configure:            nativeacp.RefuseDisabledTools("Kilo Code ACP", configure),
		SessionOptions:       sessionOptions,
		FixedAgentMode:       true,
		ValidateTurnSettings: acpdriver.ApprovalFixedAtLaunch("Kilo Code ACP permission mode", nil),
	}, log)
}

// configure builds the `kilocode acp` argv. AO's standing instructions and
// permission rules (including explicit Default prompts) ride on
// KILO_CONFIG_CONTENT, the same highest-precedence inline config the TUI path
// uses. Kilo's `acp` subcommand accepts no model flag, so the model is applied
// through session/set_model instead.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	// The launch overlays cfg.Env on the daemon's environment, and the value
	// returned here replaces KILO_CONFIG_CONTENT wholesale. Merge into the
	// inherited value unless the session sets its own (even an empty one).
	existing, ok := cfg.Env["KILO_CONFIG_CONTENT"]
	if !ok {
		existing = os.Getenv("KILO_CONFIG_CONTENT")
	}
	content, err := kilocode.PrepareACPConfigContent(
		existing, cfg.SystemPrompt, string(cfg.SessionID), cfg.Permissions)
	if err != nil {
		return nil, nil, err
	}
	return args, map[string]string{"KILO_CONFIG_CONTENT": content}, nil
}

// sessionOptions maps AO's durable model and effort choices onto Kilo Code's
// advertised config options. Verified against Kilo CLI 7.7.5, whose session/new
// advertises selects with ids "model", "effort", and "mode"; "mode" is Kilo's
// agent mode (code/architect/...), not an approval mode, so AO leaves it alone.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	options := acpdriver.ModelOption(settings)
	if effort := strings.TrimSpace(settings.Effort); effort != "" {
		options = append(options, acpdriver.SessionOption{ID: "effort", Value: effort})
	}
	return options
}
