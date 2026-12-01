package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// Payloads as Copilot CLI 1.0.118 sends them (trimmed).
const (
	copilotPermissionRequestPayload = `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","timestamp":1796154721150,"cwd":"/repo",` +
		`"hookName":"permissionRequest","toolName":"bash","toolInput":{"command":"echo pelican > answer.txt"},"permissionSuggestions":[]}`
	copilotPreToolUsePayload = `{"sessionId":"98ba6600-510b-4940-a75d-413774e63681","timestamp":1796154721010,"cwd":"/repo",` +
		`"toolCallId":"call_PF8G1vQjbahCcP5lpOk87FSJ","toolName":"bash","toolArgs":{"command":"echo pelican > answer.txt"}}`
)

func decodeActivityRequest(t *testing.T, capture *activityCapture) setActivityAPIRequest {
	t.Helper()
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	return req
}

// permissionRequest names the tool waiting for approval but carries no call id,
// so lifecycle matches it to the one call of that tool in flight.
func TestHooks_CopilotPermissionRequestReportsBlockedOnTheNamedTool(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(copilotPermissionRequestPayload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "copilot", "permission-request"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	req := decodeActivityRequest(t, capture)
	if req.State != "blocked" || req.Event != "permission-request" || req.ToolName != "bash" || req.ToolUseID != "" {
		t.Fatalf("state=%q event=%q tool=%q id=%q, want blocked permission-request on bash with no id",
			req.State, req.Event, req.ToolName, req.ToolUseID)
	}
}

func TestHooks_CopilotToolHooksCarryTheirCallID(t *testing.T) {
	for _, event := range []string{"pre-tool-use", "post-tool-use"} {
		t.Run(event, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			if _, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(copilotPreToolUsePayload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "copilot", event); err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			req := decodeActivityRequest(t, capture)
			if req.ToolName != "bash" || req.ToolUseID != "call_PF8G1vQjbahCcP5lpOk87FSJ" {
				t.Fatalf("tool=%q id=%q, want bash call_PF8G1vQjbahCcP5lpOk87FSJ", req.ToolName, req.ToolUseID)
			}
		})
	}
}

// A permissionRequest hook that prints a decision approves or denies the
// prompt, and one that fails may deny it. AO only observes the prompt: the hook
// must exit 0 with nothing on stdout on every path.
func TestHooks_CopilotPermissionRequestNeverAnswersThePrompt(t *testing.T) {
	for _, tc := range []struct {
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
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_REVIEW_SESSION_ID", "")
			tc.setup(t)
			stdout, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(tc.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "copilot", "permission-request")
			if err != nil {
				t.Fatalf("exit error %v: a failing permissionRequest hook may deny the call", err)
			}
			if stdout != "" {
				t.Fatalf("stdout = %q, want nothing: Copilot reads it as a permission decision", stdout)
			}
		})
	}
}
