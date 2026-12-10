package anthropicnative

import (
	"context"
	"errors"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type Plugin struct{ agentbase.Base }

func (Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: string(domain.HarnessAnthropicNative), Name: "Anthropic Native", Description: "Built-in Anthropic Messages chat harness.", Version: "0.1.0", Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

func (Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Exact model ID for the Anthropic Messages endpoint.")
}

func (Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return os.Executable()
}

func (Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "ANTHROPIC_API_KEY") != "" {
		return ports.AgentAuthStatusConfigured, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}

func (Plugin) GetLaunchCommand(ctx context.Context, _ ports.LaunchConfig) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("anthropic-native supports chat only")
}

func (Plugin) SupportsTerminalVersionRefresh() bool { return false }
