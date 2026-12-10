package registry

import (
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// What the daemon ships, stated once.
//
// Registration is the whole capability gate — a harness with no driver here cannot
// run chat mode — so the shipped set is a release decision, not an implementation
// detail. Codex uses its native app-server; Claude, Cursor, OpenCode, Droid,
// Kimi, Kimchi, Pi, OMP, Qwen, and Agy (through Google's Antigravity ACP server)
// use the reusable ACP transport; Unreal Agent is
// embedded behind the persistent host. Every remaining
// harness is deliberately TUI-only.
func TestShippedChatDrivers(t *testing.T) {
	r := Build(nil, nil)
	native, err := r.Driver("anthropic-native")
	if err != nil || native.Harness() != domain.HarnessAnthropicNative || !native.Harness().IsKnown() || !native.Harness().ChatOnly() {
		t.Fatalf("native Messages driver is not independently selectable: %v", err)
	}
	claude, err := r.Driver(domain.HarnessClaudeCode)
	if err != nil || claude.Harness() != domain.HarnessClaudeCode || claude.Harness().ChatOnly() {
		t.Fatalf("Claude Code must retain both its own chat driver and terminal: %v", err)
	}

	for _, harness := range []domain.AgentHarness{
		domain.HarnessCodex,
		domain.HarnessClaudeCode,
		domain.HarnessOpenCode,
		domain.HarnessOpenCodeV2,
		domain.HarnessDroid,
		domain.HarnessGrok,
		domain.HarnessKimi,
		domain.HarnessKimchi,
		domain.HarnessPi,
		domain.HarnessCursor,
		domain.HarnessOMP,
		domain.HarnessQwen,
		domain.HarnessUnreal,
		domain.HarnessDockerAgent,
		domain.HarnessCopilot,
		domain.HarnessAgy,
		domain.HarnessHermes,
	} {
		if !r.SupportsChat(harness) {
			t.Errorf("%s has no chat driver", harness)
		}
		if _, err := r.Driver(harness); err != nil {
			t.Errorf("resolving the %s driver: %v", harness, err)
		}
	}

	// Every other harness stays TUI-only, and asking for chat must be refused with a
	// typed answer rather than quietly producing a terminal session.
	for _, harness := range []domain.AgentHarness{
		domain.HarnessAider,
		domain.HarnessMiniMaxCode,
		"definitely-not-an-agent",
	} {
		if _, err := r.Driver(harness); err == nil {
			t.Errorf("%s resolved a chat driver", harness)
		} else if !errors.Is(err, ports.ErrChatUnsupported) {
			t.Errorf("%s refused with %v, want ErrChatUnsupported so callers can branch", harness, err)
		}
	}
}
