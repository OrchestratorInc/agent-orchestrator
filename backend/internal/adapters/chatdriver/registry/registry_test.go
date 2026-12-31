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
// detail. Every user-selectable harness except Autohand, Freebuff and JCode has a Chat driver: Codex uses its
// native app-server; Unreal Agent is embedded behind the persistent host; every
// harness with a first-party ACP server uses the reusable ACP transport; and the
// headless one-shot CLIs (Aider, Amp, Crush, Continue, memcode, Codewhale,
// Mastra Code, Tau, Perplexity) run behind AO's own ACP bridge. Autohand stays TUI-only
// until its sign-in check stops counting provider API keys its ACP adapter
// refuses (see docs/harnesses/acp-bindings.md). Freebuff is TUI-only: it has
// no ACP server and no one-shot mode to bridge (see docs/harnesses/freebuff.md).
// JCode stays TUI-only: its ACP cancel leaves the command running (see docs/harnesses/jcode.md).
func TestShippedChatDrivers(t *testing.T) {
	r := Build(nil, nil)

	for _, harness := range domain.AllHarnesses {
		if harness == domain.HarnessAutohand || harness == domain.HarnessFreebuff || harness == domain.HarnessJCode {
			if r.SupportsChat(harness) {
				t.Errorf("%s has a chat driver; it is TUI-only", harness)
			}
			continue
		}
		if !r.SupportsChat(harness) {
			t.Errorf("%s has no chat driver", harness)
		}
		if _, err := r.Driver(harness); err != nil {
			t.Errorf("resolving the %s driver: %v", harness, err)
		}
	}

	// An unknown harness is refused with a typed answer rather than quietly
	// producing a terminal session.
	for _, harness := range []domain.AgentHarness{domain.HarnessFake, "definitely-not-an-agent"} {
		if _, err := r.Driver(harness); err == nil {
			t.Errorf("%s resolved a chat driver", harness)
		} else if !errors.Is(err, ports.ErrChatUnsupported) {
			t.Errorf("%s refused with %v, want ErrChatUnsupported so callers can branch", harness, err)
		}
	}
}
