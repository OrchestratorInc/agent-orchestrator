// Package unrealagent finds the user-installed Unreal Agent. Only its headless
// runner is supported, behind AO Chat.
package unrealagent

import (
	"context"
	"runtime"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const adapterID = "unreal-agent"

var runnerSpec = binaryutil.BinarySpec{
	Label:         "Unreal Agent",
	Names:         []string{"unreal-agent-runner"},
	UnixPaths:     []string{"/opt/homebrew/bin/unreal-agent-runner", "/usr/local/bin/unreal-agent-runner", "/home/linuxbrew/.linuxbrew/bin/unreal-agent-runner"},
	UnixHomePaths: [][]string{{".local", "bin", "unreal-agent-runner"}, {"go", "bin", "unreal-agent-runner"}},
}

// Plugin supplies installation discovery and provider metadata for Chat.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	goos           string
}

// New returns the Unreal Agent metadata plugin.
func New() *Plugin { return &Plugin{goos: runtime.GOOS} }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentBinaryResolver = (*Plugin)(nil)
var _ ports.AgentBinaryResolutionInvalidator = (*Plugin)(nil)

// Manifest describes the user-installed harness.
func (*Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID: adapterID, Name: "Unreal Agent",
		Description:  "User-installed Unreal Agent, Chat only.",
		Version:      "0.0.1",
		Capabilities: []adapters.Capability{adapters.CapabilityAgent},
	}
}

// GetConfigSpec exposes the model override supported by the harness.
func (*Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Model passed to Unreal Agent.")
}

// GetLaunchCommand rejects terminal launches because AO runs Unreal in Chat only.
func (*Plugin) GetLaunchCommand(ctx context.Context, _ ports.LaunchConfig) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("unreal agent is available in chat mode only")
}

// ResolveBinary finds the installed headless runner. Unreal has no Windows build.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if p.goos == "windows" {
		return "", errors.Errorf("%w: Unreal Agent supports macOS and Linux", ports.ErrAgentBinaryNotFound)
	}
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	binary, err := binaryutil.ResolveBinary(ctx, runnerSpec)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// InvalidateBinaryResolution clears the cached runner path.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}
