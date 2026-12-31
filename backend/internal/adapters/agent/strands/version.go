package strands

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// The draft is deliberately pinned to the CLI release whose private config,
// persistence layout and lifecycle have been inspected. Requalify upgrades.
func checkVersion(ctx context.Context, binary string) error {
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := aoprocess.CommandContext(probe, binary, "--version")
	cmd.Env = agentlaunch.ProcessEnvForLaunchBinary(probe, binary)
	output, err := cmd.Output()
	if err != nil {
		return errors.Errorf("strands: check CLI version: %w", err)
	}
	if strings.TrimSpace(string(output)) != "0.2.0" {
		return refuseConfig("Orchestrator supports only Strands CLI 0.2.0, but another version is installed. Reinstall Strands in Settings, Agents, then try again.")
	}
	return nil
}

// SupportsTerminalVersionRefresh refuses unattended upgrades of the pinned
// experimental CLI. A new release needs native lifecycle requalification first.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return false }
