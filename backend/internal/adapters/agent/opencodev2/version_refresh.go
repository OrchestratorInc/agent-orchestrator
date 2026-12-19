package opencodev2

import (
	"context"
	"maps"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// SupportsTerminalVersionRefresh declares unattended exact-conversation resume.
// Restore selects the captured native conversation and preserves session options.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return true }

// NativeConversationExists uses v2's session export command and isolated data
// home and private server, matching the resumed TUI. The v1 export command,
// store and shared background server must never be used for a v2 resume.
func (p *Plugin) NativeConversationExists(ctx context.Context, ref ports.SessionRef, nativeID string, env map[string]string) (bool, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return false, err
	}
	home, err := sessionDataHome(ctx, binary, nativeID, env)
	if err != nil {
		return false, err
	}
	probeEnv := maps.Clone(env)
	if probeEnv == nil {
		probeEnv = map[string]string{}
	}
	SetDataHome(probeEnv, home)
	return agentbase.NativeJSONSessionExists(ctx, binary, []string{"session", "export", nativeID, "--standalone"}, ref, nativeID, probeEnv)
}

var _ ports.AgentInterfaceHandoffHistoryProbe = (*Plugin)(nil)
