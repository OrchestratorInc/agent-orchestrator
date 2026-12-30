package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const envBrowserScripts = config.EnvBrowserScripts

type browserScripts struct {
	enabled   func(context.Context) bool
	available func() bool
}

// SetBrowserScripts supplies the Browser scripts setting and whether the
// connected desktop app has the engine that runs them.
func (m *Manager) SetBrowserScripts(enabled func(context.Context) bool, available func() bool) {
	m.browserScripts.Store(&browserScripts{enabled: enabled, available: available})
}

type promptHarnessKey struct{}

// withPromptHarness names the agent a system prompt is for.
func withPromptHarness(ctx context.Context, harness domain.AgentHarness) context.Context {
	return context.WithValue(ctx, promptHarnessKey{}, harness)
}

// browserRoute is how a harness reaches the panel script tool. It also
// determines which tool names are safe to put in its standing instructions.
type browserRoute uint8

const (
	browserCommands browserRoute = iota
	browserManagedMCP
	browserToolOnly
	browserNative
	browserStdin
)

func (m *Manager) browserScriptsAvailable(ctx context.Context) bool {
	scripts := m.browserScripts.Load()
	return m.agentBrowserURL == "" && scripts != nil && scripts.enabled(ctx) && scripts.available()
}

func (m *Manager) browserRoute(ctx context.Context, chat bool) browserRoute {
	if !m.browserScriptsAvailable(ctx) {
		return browserCommands
	}
	harness, _ := ctx.Value(promptHarnessKey{}).(domain.AgentHarness)
	if chat {
		return chatBrowserRoute(harness)
	}
	switch harness {
	case domain.HarnessPi, domain.HarnessOMP, domain.HarnessTau, domain.HarnessVibe:
		return browserNative
	case domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessOpenCode, domain.HarnessOpenCodeV2, domain.HarnessKilocode, domain.HarnessOpenInterpreter,
		domain.HarnessAmp, domain.HarnessQwen, domain.HarnessCopilot, domain.HarnessGoose, domain.HarnessMiMoCode, domain.HarnessCrush, domain.HarnessGemini,
		domain.HarnessKimi, domain.HarnessMastraCode, domain.HarnessCodewhale:
		return browserToolOnly
	}
	return browserStdin
}

func chatBrowserRoute(harness domain.AgentHarness) browserRoute {
	switch harness {
	case domain.HarnessPi, domain.HarnessOMP, domain.HarnessTau, domain.HarnessUnreal, domain.HarnessVibe:
		return browserNative
	case domain.HarnessAmp, domain.HarnessCrush, domain.HarnessMastraCode, domain.HarnessCodewhale:
		return browserToolOnly
	// Bridges don't forward ACP servers. These native clients either ignore
	// session servers or don't pass the browser capability to stdio children.
	case domain.HarnessAider, domain.HarnessContinue, domain.HarnessMemcode,
		domain.HarnessPerplexity,
		domain.HarnessStakpak, domain.HarnessOpenInterpreter,
		domain.HarnessOpenHands:
		return browserStdin
	}
	return browserManagedMCP
}
