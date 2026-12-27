package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type browserScripts struct {
	enabled   func(context.Context) bool
	available func() bool
}

// SetBrowserScripts supplies the Browser scripts setting and whether the
// connected desktop app has the engine that runs them.
func (m *Manager) SetBrowserScripts(enabled func(context.Context) bool, available func() bool) {
	m.browserScripts.Store(&browserScripts{enabled: enabled, available: available})
}

func (m *Manager) browserScriptsEnabled(ctx context.Context) bool {
	scripts := m.browserScripts.Load()
	return scripts == nil || scripts.enabled(ctx)
}

type promptHarnessKey struct{}

// withPromptHarness names the agent a system prompt is for.
func withPromptHarness(ctx context.Context, harness domain.AgentHarness) context.Context {
	return context.WithValue(ctx, promptHarnessKey{}, harness)
}

// offersBrowserRun reports whether the chat a prompt is for can call
// browser_run, so the prompt may name it.
func (m *Manager) offersBrowserRun(ctx context.Context) bool {
	harness, _ := ctx.Value(promptHarnessKey{}).(domain.AgentHarness)
	if !chatConnectsAOTools(harness) || !m.browserScriptsEnabled(ctx) {
		return false
	}
	scripts := m.browserScripts.Load()
	return scripts == nil || scripts.available()
}

// chatConnectsAOTools is false for chats that never reach AO's tool server:
// bridged ones drop it, Pi does not connect it and Unreal has no MCP client.
func chatConnectsAOTools(harness domain.AgentHarness) bool {
	switch harness {
	case domain.HarnessAider, domain.HarnessAmp, domain.HarnessCrush, domain.HarnessContinue, domain.HarnessMemcode,
		domain.HarnessCodewhale, domain.HarnessMastraCode, domain.HarnessTau, domain.HarnessPerplexity,
		domain.HarnessPi, domain.HarnessUnreal:
		return false
	}
	return true
}

func (m *Manager) addBrowserScriptsEnv(ctx context.Context, env map[string]string) {
	if !m.browserScriptsEnabled(ctx) {
		env[config.EnvBrowserScripts] = "0"
	}
}
