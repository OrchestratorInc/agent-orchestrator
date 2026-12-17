package mcpserver

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
)

func TestMCPBrowserRunHandoff(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-47")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	t.Run("forwards a trimmed reason and no code", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{respResult: map[string]any{
			"ok": true, "userControl": "returned", "notice": "The user finished in the browser.",
			"output": "Page now: https://a.test/", "untrustedExternalContent": true,
		}}
		got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"handoff": "  Sign in to GitHub  "}))[0].Result
		body := daemon.gotBody.(browserCommandRequest)
		if body.Args["handoff"] != "Sign in to GitHub" || body.Args["code"] != nil {
			t.Fatalf("args = %#v", body.Args)
		}
		if got.IsError || len(got.Content) != 2 || got.Content[0].Text != "The user finished in the browser." ||
			!strings.HasPrefix(got.Content[1].Text, browserUntrustedBegin) {
			t.Fatalf("result = %+v", got)
		}
	})

	t.Run("a person still holding the browser is an error result", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{respResult: map[string]any{"ok": true, "userControl": "held", "notice": "The user still has control."}}
		got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "1"}))[0].Result
		if !got.IsError || got.Meta["ao/userControl"] != "held" || got.Content[0].Text != "The user still has control." {
			t.Fatalf("result = %+v", got)
		}
	})

	t.Run("rejects blank, oversized and mixed handoffs", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{}
		for name, args := range map[string]map[string]any{
			"blank":      {"handoff": "   "},
			"oversized":  {"handoff": strings.Repeat("h", browserRunMaxHandoff+1)},
			"with code":  {"handoff": "Pay", "code": "1"},
			"with reset": {"handoff": "Pay", "reset": true},
		} {
			got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", args))[0].Result
			if !got.IsError {
				t.Fatalf("%s: expected tool error, got %+v", name, got)
			}
		}
		if daemon.gotBody != nil {
			t.Fatalf("invalid handoff reached the daemon: %#v", daemon.gotBody)
		}
	})
}

func TestBrowserBudgetFitsTheMCPCall(t *testing.T) {
	if approval.BrowserCommandBudget >= browserRunMCPTimeout {
		t.Fatalf("daemon budget %s must stay under the MCP call timeout %s", approval.BrowserCommandBudget, browserRunMCPTimeout)
	}
}
