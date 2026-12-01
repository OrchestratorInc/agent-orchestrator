package copilot

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Payloads as Copilot CLI 1.0.118 sends them (trimmed).
const (
	permissionRequestPayload = `{"sessionId":"98ba6600","timestamp":1796154721150,"cwd":"/repo","hookName":"permissionRequest",` +
		`"toolName":"bash","toolInput":{"command":"echo pelican > answer.txt"},"permissionSuggestions":[]}`
	preToolUsePayload = `{"sessionId":"98ba6600","timestamp":1796154721010,"cwd":"/repo","toolCallId":"call_PF8G1vQjbahCcP5lpOk87FSJ",` +
		`"toolName":"bash","toolArgs":{"command":"echo pelican > answer.txt"}}`
)

func TestDeriveActivityStateReadsAPermissionRequestAsBlocked(t *testing.T) {
	for _, tc := range []struct {
		event string
		want  domain.ActivityState
	}{
		{"session-start", domain.ActivityActive},
		{"user-prompt-submit", domain.ActivityActive},
		{"pre-tool-use", domain.ActivityActive},
		{"permission-request", domain.ActivityBlocked},
		{"post-tool-use", domain.ActivityActive},
		{"stop", domain.ActivityIdle},
	} {
		got, ok := DeriveActivityState(tc.event, []byte(permissionRequestPayload))
		if !ok || got != tc.want {
			t.Errorf("%s = (%q, %v), want %q", tc.event, got, ok, tc.want)
		}
	}
	if _, ok := DeriveActivityState("notification", nil); ok {
		t.Error("notification derived a state; Copilot does not install it")
	}
}

func TestHookToolIdentityReadsCopilotsCamelCaseFields(t *testing.T) {
	if name, id := HookToolIdentity([]byte(preToolUsePayload)); name != "bash" || id != "call_PF8G1vQjbahCcP5lpOk87FSJ" {
		t.Errorf("preToolUse identity = (%q, %q), want (bash, call_PF8G1vQjbahCcP5lpOk87FSJ)", name, id)
	}
	// permissionRequest names the tool but carries no call id; lifecycle
	// matches it to the one bash call in flight.
	if name, id := HookToolIdentity([]byte(permissionRequestPayload)); name != "bash" || id != "" {
		t.Errorf("permissionRequest identity = (%q, %q), want (bash, \"\")", name, id)
	}
	if name, id := HookToolIdentity([]byte("not json")); name != "" || id != "" {
		t.Errorf("malformed payload identity = (%q, %q), want empty", name, id)
	}
}
