package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/copilot"
)

// Payloads as Copilot CLI 1.0.118 sends them (trimmed).
const (
	copilotPermissionRequestPayload = `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","timestamp":1796154721150,"cwd":"/repo",` +
		`"hookName":"permissionRequest","toolName":"bash","toolInput":{"command":"echo pelican > answer.txt"},"permissionSuggestions":[]}`
	copilotPreToolUsePayload = `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","timestamp":1796154721010,"cwd":"/repo",` +
		`"toolCallId":"call_PF8G1vQjbahCcP5lpOk87FSJ","toolName":"bash","toolArgs":{"command":"echo pelican > answer.txt"}}`
	copilotPermissionPromptPayload = `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","timestamp":1796154721200,"cwd":"/repo",` +
		`"hook_event_name":"Notification","message":"Run command: echo pelican > answer.txt","title":"Permission needed",` +
		`"notification_type":"permission_prompt"}`
)

func decodeActivityRequest(t *testing.T, capture *activityCapture) setActivityAPIRequest {
	t.Helper()
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	return req
}

func runCopilotHook(t *testing.T, event, payload string) setActivityAPIRequest {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	if _, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "copilot", event); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.hits != 1 {
		t.Fatalf("activity posts = %d, want 1", capture.hits)
	}
	return decodeActivityRequest(t, capture)
}

// permissionRequest fires before Copilot's rules engine, so it only names the
// tool; it must not change the session's state.
func TestHooks_CopilotPermissionPendingForwardsTheToolWithoutAState(t *testing.T) {
	req := runCopilotHook(t, "permission-pending", copilotPermissionRequestPayload)
	if req.State != "" || req.Event != "permission-pending" || req.ToolName != "bash" || req.ToolUseID != "" {
		t.Fatalf("state=%q event=%q tool=%q id=%q, want no state, permission-pending on bash", req.State, req.Event, req.ToolName, req.ToolUseID)
	}
}

func TestHooks_CopilotNotificationReportsAShownPromptAsBlocked(t *testing.T) {
	if req := runCopilotHook(t, "notification", copilotPermissionPromptPayload); req.State != "blocked" || req.Event != "notification" {
		t.Fatalf("permission_prompt: state=%q event=%q, want blocked notification", req.State, req.Event)
	}
	elicitation := `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","notification_type":"elicitation_dialog"}`
	if req := runCopilotHook(t, "notification", elicitation); req.State != "waiting_input" {
		t.Fatalf("elicitation_dialog: state=%q, want waiting_input", req.State)
	}
}

func TestHooks_CopilotToolHooksCarryTheirCallID(t *testing.T) {
	for _, event := range []string{"pre-tool-use", "post-tool-use", "post-tool-use-failure"} {
		t.Run(event, func(t *testing.T) {
			req := runCopilotHook(t, event, copilotPreToolUsePayload)
			if req.ToolName != "bash" || req.ToolUseID != "call_PF8G1vQjbahCcP5lpOk87FSJ" {
				t.Fatalf("tool=%q id=%q, want bash call_PF8G1vQjbahCcP5lpOk87FSJ", req.ToolName, req.ToolUseID)
			}
		})
	}
}

// A permissionRequest hook that prints a decision approves or denies the
// prompt, and one that fails may deny it. AO only observes: every Copilot hook
// command must exit 0 with nothing on stdout, on every path.
func TestHooks_CopilotHooksNeverAnswerAPrompt(t *testing.T) {
	paths := []struct {
		name    string
		payload string
		setup   func(t *testing.T)
	}{
		{name: "daemon accepts", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
		}},
		{name: "daemon rejects", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			srv, _ := activityServer(t, http.StatusInternalServerError, `{"error":{"code":"INTERNAL","message":"boom"}}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
		}},
		{name: "daemon unreachable", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
			srv.Close()
		}},
		{name: "no daemon", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			setConfigEnv(t)
		}},
		{name: "malformed payload", payload: "{not json", setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
		}},
		{name: "empty payload", payload: "", setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
		}},
		{name: "outside an AO session", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			setConfigEnv(t)
		}},
		{name: "reviewer session", payload: copilotPermissionRequestPayload, setup: func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
			t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-7")
			t.Setenv("AO_REVIEW_HARNESS", "copilot")
			srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, setConfigEnv(t), srv)
		}},
	}
	commands := copilot.ManagedHookCommands()
	if len(commands) == 0 {
		t.Fatal("copilot installs no hooks")
	}
	for _, event := range commands {
		for _, tc := range paths {
			t.Run(event+"/"+tc.name, func(t *testing.T) {
				t.Setenv("AO_REVIEW_SESSION_ID", "")
				tc.setup(t)
				stdout, _, err := executeCLI(t, Deps{
					In:           strings.NewReader(tc.payload),
					ProcessAlive: func(int) bool { return true },
				}, "hooks", "copilot", event)
				if err != nil {
					t.Fatalf("exit error %v: a failing permissionRequest hook may deny the call", err)
				}
				if stdout != "" {
					t.Fatalf("stdout = %q, want nothing: Copilot reads it as a permission decision", stdout)
				}
			})
		}
	}
}
