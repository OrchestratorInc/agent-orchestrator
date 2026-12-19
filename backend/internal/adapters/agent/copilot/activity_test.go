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
	permissionPromptPayload = `{"sessionId":"98ba6600","timestamp":1796154721200,"cwd":"/repo","hook_event_name":"Notification",` +
		`"message":"Run command: echo pelican > answer.txt","title":"Permission needed","notification_type":"permission_prompt"}`
)

func TestDeriveActivityStateReadsAShownPromptAsBlocked(t *testing.T) {
	for _, tc := range []struct {
		event   string
		payload string
		want    domain.ActivityState
		ok      bool
	}{
		{"session-start", "", domain.ActivityActive, true},
		{"user-prompt-submit", "", domain.ActivityActive, true},
		{"pre-tool-use", preToolUsePayload, domain.ActivityActive, true},
		// permissionRequest fires before Copilot's rules engine, also for calls
		// approved without a prompt, so it only names the tool.
		{"permission-pending", permissionRequestPayload, "", false},
		{"notification", permissionPromptPayload, domain.ActivityBlocked, true},
		{"notification", `{"notification_type":"elicitation_dialog"}`, domain.ActivityWaitingInput, true},
		{"notification", `{"notification_type":"agent_idle"}`, "", false},
		{"notification", `{"notification_type":"shell_completed"}`, "", false},
		{"notification", `not json`, "", false},
		{"post-tool-use", preToolUsePayload, domain.ActivityActive, true},
		{"post-tool-use-failure", preToolUsePayload, domain.ActivityActive, true},
		{"stop", "", domain.ActivityIdle, true},
		// The preToolUse callback AO installed before, in a workspace not yet
		// reinstalled.
		{"permission-request", preToolUsePayload, domain.ActivityActive, true},
	} {
		got, ok := DeriveActivityState(tc.event, []byte(tc.payload))
		if ok != tc.ok || got != tc.want {
			t.Errorf("%s %s = (%q, %v), want (%q, %v)", tc.event, tc.payload, got, ok, tc.want, tc.ok)
		}
	}
}

func TestHookToolIdentityReadsCopilotsCamelCaseFields(t *testing.T) {
	if name, id := HookToolIdentity([]byte(preToolUsePayload)); name != "bash" || id != "call_PF8G1vQjbahCcP5lpOk87FSJ" {
		t.Errorf("preToolUse identity = (%q, %q), want (bash, call_PF8G1vQjbahCcP5lpOk87FSJ)", name, id)
	}
	// permissionRequest names the tool but carries no call id.
	if name, id := HookToolIdentity([]byte(permissionRequestPayload)); name != "bash" || id != "" {
		t.Errorf("permissionRequest identity = (%q, %q), want (bash, \"\")", name, id)
	}
	if name, id := HookToolIdentity([]byte("not json")); name != "" || id != "" {
		t.Errorf("malformed payload identity = (%q, %q), want empty", name, id)
	}
}
