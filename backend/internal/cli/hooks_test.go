package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

type activityCapture struct {
	body string
	path string
	hits int
}

func TestClaudeSubmissionContextMatchesDurableNonce(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	previous := ""
	for i := 0; i < 2; i++ {
		stdout, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native","prompt_id":"same-running-prompt","prompt":"continue"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", "claude-code", "user-prompt-submit")
		if err != nil {
			t.Fatal(err)
		}
		var request setActivityAPIRequest
		var output sessionStartHookOutput
		if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(stdout), &output); err != nil {
			t.Fatal(err)
		}
		if _, err := uuid.Parse(request.SubmissionID); err != nil {
			t.Fatal(err)
		}
		if request.SubmissionID == previous || output.HookSpecificOutput.HookEventName != "UserPromptSubmit" ||
			output.HookSpecificOutput.AdditionalContext != domain.NativeSubmissionContext(request.SubmissionID) {
			t.Fatalf("submission identity mismatch: request=%+v output=%+v", request, output)
		}
		previous = request.SubmissionID
	}
}

func TestClaudeHookReportsNativeEntrypoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for _, tc := range []struct{ agent, env, want string }{
		{"claude-code", "sdk-cli", "sdk-cli"},
		{"claude-code", "cli", "cli"},
		{"claude-code", "", ""},
		// Only Claude defines this marker; other harnesses never forward it.
		{"codex", "sdk-cli", ""},
	} {
		t.Setenv("CLAUDE_CODE_ENTRYPOINT", tc.env)
		hits := capture.hits
		if _, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native-side"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", tc.agent, "session-end"); err != nil {
			t.Fatal(err)
		}
		if capture.hits != hits+1 {
			t.Fatalf("%s session-end posted %d activity requests, want 1", tc.agent, capture.hits-hits)
		}
		var request setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
			t.Fatal(err)
		}
		if request.Entrypoint != tc.want {
			t.Fatalf("%s entrypoint %q forwarded as %q, want %q", tc.agent, tc.env, request.Entrypoint, tc.want)
		}
	}
}

func TestClaudeHookReportsItsProcess(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for _, tc := range []struct {
		agent, env string
		want       int
	}{
		{"claude-code", "4242", 4242},
		{"claude-code", "", 0},
		{"claude-code", "not-a-pid", 0},
		{"claude-code", "1", 0},
		// Only Claude names the process running a hook.
		{"codex", "4242", 0},
	} {
		t.Setenv("CLAUDE_PID", tc.env)
		if _, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native-1"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", tc.agent, "stop"); err != nil {
			t.Fatal(err)
		}
		var request setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
			t.Fatal(err)
		}
		if request.ProcessID != tc.want {
			t.Fatalf("%s CLAUDE_PID %q forwarded as %d, want %d", tc.agent, tc.env, request.ProcessID, tc.want)
		}
	}
}

func TestClaudeSubmissionRetryReusesContextNonce(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	var requests []setActivityAPIRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request setActivityAPIRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		requests = append(requests, request)
		w.Header().Set("Content-Type", "application/json")
		if len(requests) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"code":"ACTIVITY_PROJECTION_BUSY","message":"retry","requestId":"nonce-retry"}`)
		} else {
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	stdout, _, err := executeCLI(t, Deps{
		In: strings.NewReader(`{"session_id":"native","prompt":"continue"}`), ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "user-prompt-submit")
	if err != nil {
		t.Fatal(err)
	}
	var output sessionStartHookOutput
	if err := json.Unmarshal([]byte(stdout), &output); err != nil {
		t.Fatal(err)
	}
	if len(requests) != 2 || requests[0].SubmissionID == "" || requests[0].SubmissionID != requests[1].SubmissionID ||
		output.HookSpecificOutput.AdditionalContext != domain.NativeSubmissionContext(requests[0].SubmissionID) {
		t.Fatalf("retry changed submission identity: %+v", requests)
	}
}

func TestHookConversationFactsNativeTurnIdentity(t *testing.T) {
	for _, tt := range []struct {
		name    string
		harness domain.AgentHarness
		event   string
		payload string
		want    string
	}{
		{"prompt", domain.HarnessCodex, "user-prompt-submit", `{"prompt":"continue","turn_id":"turn-1"}`, "turn-1"},
		{"stop", domain.HarnessCodex, "stop", `{"turn_id":"turn-1"}`, "turn-1"},
		{"subagent", domain.HarnessCodex, "stop", `{"turn_id":"turn-1","agent_id":"child"}`, ""},
		{"unrelated event", domain.HarnessCodex, "post-tool-use", `{"turn_id":"turn-1"}`, ""},
		{"other provider", domain.HarnessClaudeCode, "stop", `{"turn_id":"turn-1"}`, ""},
		{"Claude prompt", domain.HarnessClaudeCode, "user-prompt-submit", `{"prompt":"continue","prompt_id":"prompt-1"}`, "prompt-1"},
		{"Claude stop", domain.HarnessClaudeCode, "stop", `{"prompt_id":"prompt-1","turn_id":"unrelated"}`, "prompt-1"},
		{"Claude subagent", domain.HarnessClaudeCode, "stop", `{"prompt_id":"prompt-1","agent_id":"child"}`, ""},
		{"Claude unrelated event", domain.HarnessClaudeCode, "post-tool-use", `{"prompt_id":"prompt-1"}`, ""},
		{"Claude missing ID", domain.HarnessClaudeCode, "stop", `{}`, ""},
		{"Claude invalid ID", domain.HarnessClaudeCode, "stop", `{"prompt_id":"bad\u001b[0mid"}`, ""},
		{"Claude oversized ID", domain.HarnessClaudeCode, "stop", `{"prompt_id":"` + strings.Repeat("a", 257) + `"}`, ""},
		{"missing ID", domain.HarnessCodex, "stop", `{}`, ""},
		{"oversized ID", domain.HarnessCodex, "stop", `{"turn_id":"` + strings.Repeat("a", 257) + `"}`, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := hookConversationFacts(tt.harness, tt.event, []byte(tt.payload)).ProviderTurnID; got != tt.want {
				t.Fatalf("turn ID = %q, want %q", got, tt.want)
			}
		})
	}
}

// activityServer accepts POST /api/v1/sessions/{id}/activity and records what
// the CLI sent. It mirrors sendServer in send_test.go.
func activityServer(t *testing.T, status int, respBody string) (*httptest.Server, *activityCapture) {
	t.Helper()
	capture := &activityCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/activity") {
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		capture.body = string(body)
		capture.path = r.URL.Path
		capture.hits++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, respBody)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

func assertActivityRequest(t *testing.T, got, want setActivityAPIRequest) {
	t.Helper()
	if got.ObservedAt.IsZero() {
		t.Fatal("hook omitted its observation time")
	}
	// The exact timestamp has a separate deterministic wire-contract test.
	got.ObservedAt = time.Time{}
	// Every hook names the agent that sent it; the value has its own test.
	if got.Harness == "" {
		t.Fatal("hook omitted the agent that sent it")
	}
	got.Harness = ""
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("body = %+v, want %+v", got, want)
	}
}

func capturedState(t *testing.T, capture *activityCapture) string {
	t.Helper()
	var req struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	return req.State
}

func TestHooks_ReportsUsageTranscriptMetadata(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("ANTHROPIC_BASE_URL", "")
	t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
	t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
	t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true,"sessionId":"ao-7","state":""}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In: strings.NewReader(`{
			"session_id":"native-7",
			"transcript_path":"/home/user/.claude/projects/p/native-7.jsonl",
			"model":"claude-sonnet",
			"agent_id":"sub-2",
			"agent_transcript_path":"/home/user/.claude/projects/p/agent-sub-2.jsonl",
			"cli_version":"9.4.1"
		}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "subagent-stop")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.AgentSessionID != "native-7" || req.Usage == nil {
		t.Fatalf("request = %+v", req)
	}
	if req.Usage.Harness != "claude-code" ||
		req.Usage.ProviderID != "anthropic" ||
		req.Usage.TranscriptPath != "/home/user/.claude/projects/p/native-7.jsonl" ||
		req.Usage.SubagentID != "sub-2" ||
		req.Usage.SubagentTranscriptPath != "/home/user/.claude/projects/p/agent-sub-2.jsonl" {
		t.Fatalf("usage metadata = %+v", req.Usage)
	}
	if strings.Contains(capture.body, "sourceCliVersion") {
		t.Fatalf("usage request retained obsolete CLI version metadata: %s", capture.body)
	}
}

func TestClaudeHookUsageProviderHintUsesTrustedProcessRouting(t *testing.T) {
	tests := []struct {
		name    string
		baseURL string
		bedrock string
		vertex  string
		foundry string
		want    string
	}{
		{name: "default anthropic", want: "anthropic"},
		{name: "official anthropic api", baseURL: "https://api.anthropic.com/v1/messages", want: "anthropic"},
		{name: "official zai api", baseURL: "https://api.z.ai/api/anthropic", want: "zai"},
		{name: "bedrock precedence", baseURL: "https://custom.invalid", bedrock: "1", want: "bedrock"},
		{name: "vertex precedence", baseURL: "https://api.z.ai", vertex: "true", want: "vertex_ai"},
		{name: "foundry route", foundry: "1", want: pricing.UnidentifiedBillingRoute},
		// A route AO cannot name is still a route. Reporting silence would make
		// it indistinguishable from "no hook has run", which is what lets the
		// legacy repairer fall back to the model that answered — and that
		// fallback would bill a proxied session at Anthropic list rates.
		{name: "conflicting flags", bedrock: "1", vertex: "1", want: pricing.UnidentifiedBillingRoute},
		{name: "unknown custom route", baseURL: "https://token:secret@custom.invalid/v1",
			want: pricing.UnidentifiedBillingRoute},
		{name: "unparseable base url", baseURL: "://nonsense", want: pricing.UnidentifiedBillingRoute},
		{name: "non http scheme", baseURL: "ftp://example.com", want: pricing.UnidentifiedBillingRoute},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("ANTHROPIC_BASE_URL", test.baseURL)
			t.Setenv("CLAUDE_CODE_USE_BEDROCK", test.bedrock)
			t.Setenv("CLAUDE_CODE_USE_VERTEX", test.vertex)
			t.Setenv("CLAUDE_CODE_USE_FOUNDRY", test.foundry)
			t.Setenv("ANTHROPIC_API_KEY", "credential-must-not-persist")
			got := hookUsageMetadata("claude-code", []byte(`{"transcript_path":"/tmp/transcript.jsonl"}`))
			if got == nil || got.ProviderID != test.want {
				t.Fatalf("usage metadata = %+v, want provider %q", got, test.want)
			}
			encoded, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			if test.baseURL != "" && strings.Contains(string(encoded), test.baseURL) ||
				strings.Contains(string(encoded), "credential-must-not-persist") || strings.Contains(string(encoded), "secret") {
				t.Fatalf("usage metadata persisted routing secret or URL: %s", encoded)
			}
		})
	}

	t.Setenv("ANTHROPIC_BASE_URL", "https://api.z.ai")
	if got := hookUsageMetadata("codex", []byte(`{"transcript_path":"/tmp/rollout.jsonl"}`)); got == nil || got.ProviderID != "" {
		t.Fatalf("Codex inherited Claude routing hint: %+v", got)
	}
}

func capturedAgentSessionID(t *testing.T, capture *activityCapture) string {
	t.Helper()
	var req struct {
		AgentSessionID string `json:"agentSessionId"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	return req.AgentSessionID
}

func TestHooks_ReviewerRoutesToReviewActivity(t *testing.T) {
	t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-7")
	t.Setenv("AO_REVIEW_HARNESS", "codex")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true,"reviewSessionId":"review-7"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"codex-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/reviews/review-7/activity" {
		t.Fatalf("path = %q, want /api/v1/reviews/review-7/activity", capture.path)
	}
	if got := capturedAgentSessionID(t, capture); got != "codex-native-1" {
		t.Fatalf("agentSessionId = %q, want codex-native-1", got)
	}
}

func TestHooks_ClineReviewerUsesResumableIDs(t *testing.T) {
	for _, tc := range []struct {
		name, payload, want string
	}{
		{"task ID", `{"taskId":"conv_123"}`, ""},
		{"snake task ID", `{"task_id":"conv_123"}`, ""},
		{"root ID", `{"taskId":"conv_123","sessionContext":{"rootSessionId":"native-root"}}`, "native-root"},
		{"legacy ID", `{"taskResume":{"taskMetadata":{"ulid":"native-legacy"}}}`, "native-legacy"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
			t.Setenv("AO_REVIEW_HARNESS", "cline")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(tc.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "cline", "session-start")
			if err != nil {
				t.Fatal(err)
			}
			var req setReviewActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if capture.path != "/api/v1/reviews/review-7/activity" || req.AgentSessionID != tc.want || req.State != "active" {
				t.Fatalf("review hook = %s, %+v; want native ID %q and active state", capture.path, req, tc.want)
			}
		})
	}
}

func TestHooks_ReviewerActivityOmitsToolCorrelationFields(t *testing.T) {
	t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-7")
	t.Setenv("AO_REVIEW_HARNESS", "claude-code")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true,"reviewSessionId":"review-7"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"tool_name":"Bash","tool_use_id":"toolu_42","tool_response":"ok"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "post-tool-use")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/reviews/review-7/activity" {
		t.Fatalf("path = %q, want /api/v1/reviews/review-7/activity", capture.path)
	}
	var req map[string]any
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if _, ok := req["toolName"]; ok {
		t.Fatalf("reviewer activity included toolName: body=%s", capture.body)
	}
	if _, ok := req["toolUseId"]; ok {
		t.Fatalf("reviewer activity included toolUseId: body=%s", capture.body)
	}
}

func TestHooks_MemcodeReportsSessionChangesAfterRestore(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_MEMCODE_INTERACTIVE_RESTORE", "1")
	t.Setenv("AO_MEMCODE_RESTORE_TARGET", "sess_a0a0a0a0")
	t.Setenv("AO_MEMCODE_SESSION", "ao-7")
	t.Setenv("AO_MEMCODE_GENERATION", "launch-1")
	data := t.TempDir()
	t.Setenv("AO_MEMCODE_DATA_DIR", data)
	instructions := filepath.Join(data, "agent-launches", "memcode", "ao-7")
	if err := os.MkdirAll(instructions, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(instructions, "instructions.json"), []byte(`["Y29udGV4dA=="]`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for i, nativeID := range []string{"sess_b1b1b1b1", "sess_a0a0a0a0", "sess_c2c2c2c2"} {
		t.Setenv("MEMCODE_SESSION_ID", nativeID)
		_, stderr, err := executeCLI(t, Deps{In: strings.NewReader(`{}`), ProcessAlive: func(int) bool { return true }}, "hooks", "memcode", "session-start")
		if err != nil {
			t.Fatalf("hook %d: %v: %s", i, err, stderr)
		}
		if want := 0; i == 2 {
			want = 1
			if !strings.Contains(capture.body, nativeID) {
				t.Fatalf("session change was not reported: %s", capture.body)
			}
			if capture.hits != want {
				t.Fatalf("hook %d posted %d times, want %d", i, capture.hits, want)
			}
		} else if capture.hits != want {
			t.Fatalf("handshake hook %d posted %d times", i, capture.hits)
		}
	}
}

func TestHooks_ReviewerRoutingTakesPrecedenceOverWorkerSession(t *testing.T) {
	t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-context-only")
	t.Setenv("AO_SESSION_ID", "worker-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"codex-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/reviews/review-7/activity" {
		t.Fatalf("path = %q, want reviewer route", capture.path)
	}
}

func TestHooks_ReviewWorkerSessionIDDoesNotRouteWithoutReviewSessionID(t *testing.T) {
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-context-only")
	t.Setenv("AO_SESSION_ID", "")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"codex-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.hits != 0 {
		t.Fatalf("review worker context routed unexpectedly: path=%q body=%s", capture.path, capture.body)
	}
}

func TestHooks_NotificationReportsBlocked(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true,"sessionId":"ao-7","state":"blocked"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"notification_type":"permission_prompt"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "notification")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/ao-7/activity" {
		t.Errorf("path = %q, want /api/v1/sessions/ao-7/activity", capture.path)
	}
	if got := capturedState(t, capture); got != "blocked" {
		t.Errorf("state = %q, want blocked", got)
	}
}

func TestHooks_AiderNotificationDoesNotReadInheritedStdin(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	reader, writer := io.Pipe()
	defer writer.Close()
	done := make(chan error, 1)
	go func() {
		_, _, err := executeCLI(t, Deps{
			In:           reader,
			ProcessAlive: func(int) bool { return true },
		}, "hooks", "aider", "notification")
		done <- err
	}()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Aider notification blocked on inherited stdin")
	}
	if capture.hits != 1 || capturedState(t, capture) != "waiting_input" {
		t.Fatalf("activity capture = %+v, want one waiting_input report", *capture)
	}
}

func TestHooks_IdlePromptReportsIdle(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true,"sessionId":"ao-7","state":"idle"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"notification_type":"idle_prompt"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "notification")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if got := capturedState(t, capture); got != "idle" {
		t.Errorf("state = %q, want idle (idle_prompt is not a blocking request)", got)
	}
}

func TestHooks_DottedProjectSessionIDReportsActivity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "acme.dev-2")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/acme.dev-2/activity" {
		t.Fatalf("activity path = %q, want the dotted session's activity endpoint", capture.path)
	}
}

func TestHooks_SessionEndReportsExited(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"reason":"logout"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "session-end")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "exited" {
		t.Errorf("state = %q, want exited", got)
	}
}

func TestHooks_ThreadsRuntimeLaunchID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LaunchID != "launch-3" {
		t.Fatalf("launch id = %q, want launch-3", req.LaunchID)
	}
}

func TestHooks_PayloadLaunchIDFallbackWhenEnvUnset(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"launch_id":"launch-from-payload"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "opencode", "permission-blocked")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LaunchID != "launch-from-payload" {
		t.Fatalf("launch id = %q, want launch-from-payload", req.LaunchID)
	}
	if got := capturedState(t, capture); got != "blocked" {
		t.Errorf("state = %q, want blocked", got)
	}
}

func TestHooks_StopReportsIdle(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "idle" {
		t.Errorf("state = %q, want idle", got)
	}
}

// Claude fires StopFailure instead of Stop when an API error (usage limit,
// unknown model, expired login) ends the turn. It must report idle, tagged so
// lifecycle treats it as a turn boundary, and must not certify the error text
// as the turn's assistant answer.
func TestHooks_ClaudeStopFailureReportsIdle(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"session_id":"native-1","hook_event_name":"StopFailure","error":"rate_limit","error_details":"429 usage limit","last_assistant_message":"API Error: usage limit reached"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop-failure")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.State != "idle" || req.Event != "stop-failure" || req.AgentSessionID != "native-1" {
		t.Fatalf("request = %#v, want idle stop-failure for native-1", req)
	}
	if req.LatestAssistantUpdate != "" || req.LatestUserPrompt != "" {
		t.Fatalf("stop-failure reported conversation facts: %#v", req)
	}
}

// Kimi fires StopFailure, not Stop, when a provider error such as an invalid
// API key ends the turn and Kimi returns to its prompt (#3387). It must report
// idle as a turn boundary without recording the error as the turn's answer.
func TestHooks_KimiStopFailureReportsIdle(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"hook_event_name":"StopFailure","session_id":"kimi-native-1","cwd":"/work","error_type":"ChatProviderError","error_message":"[provider.auth_error] 401 The API Key appears to be invalid or may have expired."}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "kimi", "stop-failure")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.State != "idle" || req.Event != "stop-failure" || req.AgentSessionID != "kimi-native-1" {
		t.Fatalf("request = %#v, want idle stop-failure for kimi-native-1", req)
	}
	if req.FinalAssistantMessage != "" || req.TurnUserRequest != "" || req.LatestAssistantUpdate != "" {
		t.Fatalf("stop-failure reported conversation facts: %#v", req)
	}
}

// Kimi's child hooks derive no state; they reach lifecycle only because the
// payload carries session_id. Lifecycle counts open children from them.
func TestHooks_KimiSubagentHooksReachLifecycle(t *testing.T) {
	for event, payload := range map[string]string{
		"subagent-start": `{"hook_event_name":"SubagentStart","session_id":"kimi-native-1","session_title":"Map the importer","client_type":"kimi_code_cli","cwd":"/work","agent_name":"explore","prompt":"Find the importer"}`,
		"subagent-stop":  `{"hook_event_name":"SubagentStop","session_id":"kimi-native-1","session_title":"Map the importer","client_type":"kimi_code_cli","cwd":"/work","agent_name":"explore","response":"Found it"}`,
	} {
		t.Run(event, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "kimi", event)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if capture.hits != 1 {
				t.Fatalf("daemon calls = %d, want 1", capture.hits)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if req.Event != event || req.Harness != "kimi" || req.AgentSessionID != "kimi-native-1" {
				t.Fatalf("request = %#v, want %s from kimi for kimi-native-1", req, event)
			}
		})
	}
}

func TestHooks_ClaudeStopCarriesRunningSubagents(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	payload := `{"session_id":"native-main","background_tasks":[{"id":"child-1","type":"subagent","status":"running"},{"id":"shell-1","type":"bash","status":"running"}]}`
	_, _, err := executeCLI(t, Deps{
		In: strings.NewReader(payload), ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.State != "idle" || req.RunningSubagentIDs == nil || len(*req.RunningSubagentIDs) != 1 || (*req.RunningSubagentIDs)[0] != "child-1" {
		t.Fatalf("Stop request = %+v", req)
	}
	_, _, err = executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"native-main","background_tasks":[]}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	req = setActivityAPIRequest{}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.RunningSubagentIDs == nil || len(*req.RunningSubagentIDs) != 0 {
		t.Fatalf("empty background snapshot lost: %+v", req)
	}
	_, _, err = executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"native-main"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	req = setActivityAPIRequest{}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.RunningSubagentIDs != nil {
		t.Fatalf("unavailable task registry became an empty snapshot: %+v", req)
	}
	_, _, err = executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"native-main","agent_id":"child-1","background_tasks":[{"id":"child-2","type":"subagent"}]}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "subagent-stop")
	if err != nil {
		t.Fatal(err)
	}
	req = setActivityAPIRequest{}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.SubagentID != "child-1" || req.RunningSubagentIDs == nil || len(*req.RunningSubagentIDs) != 1 || (*req.RunningSubagentIDs)[0] != "child-2" {
		t.Fatalf("SubagentStop parent snapshot = %+v", req)
	}
}

func TestHooks_ClaudeSubagentIdentityDoesNotBecomeMainConversation(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for _, event := range []string{"subagent-start", "pre-tool-use", "subagent-stop"} {
		_, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native-main","agent_id":"child-1","tool_name":"Bash","last_assistant_message":"child answer"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", "claude-code", event)
		if err != nil {
			t.Fatal(err)
		}
		var req setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
			t.Fatal(err)
		}
		if req.SubagentID != "child-1" || req.AgentSessionID != "native-main" || req.LatestAssistantUpdate != "" {
			t.Fatalf("%s request = %+v", event, req)
		}
	}
}

func TestHooks_CodexSubagentEventsCarryChildIdentity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for _, event := range []string{"subagent-start", "user-prompt-submit", "subagent-stop"} {
		_, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native-root","agent_id":"child-1","last_assistant_message":"child answer"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", "codex", event)
		if err != nil {
			t.Fatal(err)
		}
		var req setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
			t.Fatal(err)
		}
		if req.Event != event || req.SubagentID != "child-1" || req.AgentSessionID != "native-root" || req.LaunchID != "launch-3" ||
			req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "" || req.ProviderTurnID != "" {
			t.Fatalf("%s request = %+v", event, req)
		}
	}
}

func TestHooks_CodexSpawnToolResultCarriesProvisionalChild(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	payload := `{"session_id":"native-root","tool_name":"spawn_agent","tool_use_id":"call-1","tool_response":"{\"task_name\":\"/root/worker\"}"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "post-tool-use")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.Event != "subagent-spawn" || req.SubagentID != "call-1" || req.AgentSessionID != "native-root" || req.LaunchID != "launch-3" || req.State != "" {
		t.Fatalf("spawn request = %+v", req)
	}
	for _, payload := range []string{
		`{"tool_name":"spawn_agent","tool_use_id":"call-1","tool_response":"failed"}`,
		`{"tool_name":"spawn_agent","tool_use_id":"call-1","tool_response":"{\"task_name\":\"/root/worker\"}","agent_id":"child-1"}`,
		`{"tool_name":"collaborationspawn_agent","tool_use_id":"call-1","tool_response":"failed"}`,
		`{"tool_name":"collaborationspawn_agent","tool_use_id":"call-1","tool_response":"{\"task_name\":\"/root/worker\"}","agent_id":"child-1"}`,
		`{"tool_name":"exec_command","tool_use_id":"call-1","tool_response":"{\"task_name\":\"/root/worker\"}"}`,
	} {
		if got := codexSpawnToolUseID([]byte(payload)); got != "" {
			t.Fatalf("non-root successful spawn parsed as %q from %s", got, payload)
		}
	}
}

func TestHooks_StopReportsOnlyMainAssistantCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"prompt":"finish the regression test","last_assistant_message":"I updated the generation fence.","transcript_path":"/tmp/provider/session.jsonl"}`
	observedAt := time.Date(2026, 9, 13, 0, 0, 0, 0, time.UTC)
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		Now:          func() time.Time { return observedAt },
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "I updated the generation fence." {
		t.Fatalf("conversation facts = %#v", req)
	}
	if req.TranscriptPath != "/tmp/provider/session.jsonl" {
		t.Fatalf("transcript path = %q", req.TranscriptPath)
	}
	var wire struct {
		ObservedAt time.Time `json:"observedAt"`
	}
	if err := json.Unmarshal([]byte(capture.body), &wire); err != nil || !wire.ObservedAt.Equal(observedAt) {
		t.Fatalf("hook lost its pre-delivery observation time: %v err=%v", wire.ObservedAt, err)
	}
}

func TestHooks_ContinueStopReportsClaudeCompatibleConversationFacts(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"prompt":"finish the Continue fix","last_assistant_message":"I updated the detector.","transcript_path":"/tmp/continue/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "continue", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "I updated the detector." || req.TranscriptPath != "/tmp/continue/session.jsonl" {
		t.Fatalf("conversation facts = %#v", req)
	}
}

func TestHooks_CodexStopDoesNotReportClaudeAssistantCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"last_assistant_message":"Claude-only checkpoint field","transcript_path":"/tmp/provider/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestAssistantUpdate != "" {
		t.Fatalf("Codex Stop promoted Claude-only checkpoint = %q", req.LatestAssistantUpdate)
	}
}

func TestHooks_UserPromptSubmitReportsOnlyMainUserCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"prompt":"finish the regression test","last_assistant_message":"stale answer from the prior turn","transcript_path":"/tmp/provider/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "user-prompt-submit")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "finish the regression test" || req.LatestAssistantUpdate != "" ||
		req.ConversationCheckpointOrigin != domain.ConversationCheckpointOriginHuman {
		t.Fatalf("conversation facts = %#v", req)
	}
}

func TestHookConversationFactsCorrelatesAcceptedReportDelivery(t *testing.T) {
	// Claude transcript lines 1538, 687, 659, and 1303 from the replay
	// investigation. Keep the paste boundaries; shorten unrelated report text.
	tests := []struct {
		name, prompt, deliveryID string
	}{
		{
			name: "fully wrapped",
			prompt: `

<pasted_content id="eead">
<ao-report-delivery id="report-batch:rpt_7bf824eb-2fd9-4b15-a920-04f0469aac0f">
Reports since your previous turn:

[stuck] ao://sessions/ao-agentic-testing/ao-agentic-testing-28
artifact: /evidence/unattended-rebuild-02/create.log
</ao-report-delivery>
</pasted_content id="eead">
`,
			deliveryID: "report-batch:rpt_7bf824eb-2fd9-4b15-a920-04f0469aac0f",
		},
		{
			name: "partially wrapped",
			prompt: `

<pasted_content id="eead">
<ao-report-delivery id="report-batch:rpt_7e0c477b-4631-4357-8763-969d2e2ac026">
Reports since your previous turn:

artifact: /evidence/vnc-headless-6gb-02
</pasted_content id="eead">

/character-fidelity-result-01.json
</ao-report-delivery>`,
			deliveryID: "report-batch:rpt_7e0c477b-4631-4357-8763-969d2e2ac026",
		},
		{
			name: "multiple paste blocks",
			prompt: `

<pasted_content id="eead">
<ao-report-delivery id="report-batch:rpt_7e0c477b-4631-4357-8763-969d2e2ac026">
Reports since your previous turn:

artifact: /evidence/vnc-headless-6gb-02
</pasted_content id="eead">


<pasted_content id="eead">
/character-fidelity-result-01.json
</ao-report-delivery>
</pasted_content id="eead">
`,
			deliveryID: "report-batch:rpt_7e0c477b-4631-4357-8763-969d2e2ac026",
		},
		{
			name:       "unwrapped",
			prompt:     domain.WrapReportDelivery("report-batch:rpt_a0cdacc3-6362-43b0-aa86-9030fcdcecf1", "Reports since your previous turn:"),
			deliveryID: "report-batch:rpt_a0cdacc3-6362-43b0-aa86-9030fcdcecf1",
		},
		{
			name:       "plain closing tag",
			prompt:     "<pasted_content id=\"eead\">\n" + domain.WrapReportDelivery("report-batch:abc123", "worker finished") + "\n</pasted_content>",
			deliveryID: "report-batch:abc123",
		},
		{
			name: "multiple paste blocks with plain closing tags",
			prompt: "<pasted_content id=\"a\"><ao-report-delivery id=\"report-batch:abc123\">worker </pasted_content>\n" +
				"<pasted_content id=\"b\">finished</ao-report-delivery></pasted_content>",
			deliveryID: "report-batch:abc123",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payload := []byte(`{"prompt":` + mustJSONString(t, tt.prompt) + `,"prompt_id":"native-turn"}`)
			got := hookConversationFacts(domain.HarnessClaudeCode, "user-prompt-submit", payload)
			if got.CheckpointOrigin != domain.ConversationCheckpointOriginCoordination ||
				got.CoordinationID != tt.deliveryID || got.LatestUserPrompt != "" || got.ProviderTurnID != "native-turn" {
				t.Fatalf("conversation facts = %+v", got)
			}
		})
	}
}

func TestHookConversationFactsPreservesHumanTextAfterReportPaste(t *testing.T) {
	const deliveryID = "report-batch:abc123"
	report := domain.WrapReportDelivery(deliveryID, "worker finished")
	pasteOpen, pasteClose := "<pasted_content id=\"eead\">\n", "\n</pasted_content id=\"eead\">"
	instruction := "Please stop the worker and wait for my approval."
	tests := []struct {
		name, prompt string
	}{
		{
			name:   "instruction inside paste wrapper",
			prompt: pasteOpen + report + "\n" + instruction + pasteClose,
		},
		{
			name:   "instruction after paste wrapper",
			prompt: pasteOpen + report + pasteClose + "\n" + instruction,
		},
		{
			name: "instruction after multiple paste blocks",
			prompt: pasteOpen +
				"<ao-report-delivery id=\"" + deliveryID + "\">\nworker " + pasteClose +
				"\n\n" + pasteOpen + "finished\n</ao-report-delivery>" + pasteClose + "\n" + instruction,
		},
		{
			name:   "unmatched paste closer",
			prompt: report + "\n</pasted_content id=\"eead\">",
		},
		{
			name:   "unmatched plain paste closer",
			prompt: report + "\n</pasted_content>",
		},
		{
			name: "paste block closed twice",
			prompt: pasteOpen + "<ao-report-delivery id=\"" + deliveryID + "\">\nworker " + pasteClose +
				"\n" + pasteOpen + "finished\n</ao-report-delivery>" + pasteClose + "\n</pasted_content>",
		},
		{
			name: "closer for a block a plain closer already closed",
			prompt: "<ao-report-delivery id=\"" + deliveryID + "\"><pasted_content id=\"a\">worker</pasted_content>" +
				"<pasted_content id=\"b\">finished</ao-report-delivery></pasted_content id=\"a\">",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payload := []byte(`{"prompt":` + mustJSONString(t, tt.prompt) + `}`)
			got := hookConversationFacts(domain.HarnessClaudeCode, "user-prompt-submit", payload)
			if got.CheckpointOrigin != domain.ConversationCheckpointOriginHuman ||
				got.CoordinationID != deliveryID || got.LatestUserPrompt != tt.prompt {
				t.Fatalf("conversation facts = %+v", got)
			}
		})
	}
}

func TestHookConversationFactsRejectsInvalidReportPastes(t *testing.T) {
	report := domain.WrapReportDelivery("report-batch:abc123", "worker finished")
	pasteOpen, pasteClose := "<pasted_content id=\"eead\">\n", "\n</pasted_content id=\"eead\">"
	wrapped := pasteOpen + report + pasteClose
	tests := []struct {
		name, prompt string
	}{
		{name: "missing closing tag", prompt: pasteOpen + report},
		{name: "mismatched paste id", prompt: pasteOpen + report + "\n</pasted_content id=\"other\">"},
		{name: "malformed opening tag", prompt: "<pasted_content id=eead>\n" + report + pasteClose},
		{name: "lookalike opening tag", prompt: "<pasted_content_other id=\"eead\">\n" + report + pasteClose},
		{name: "invalid delivery id", prompt: pasteOpen + domain.WrapReportDelivery("bad value", "worker finished") + pasteClose},
		{name: "empty delivery id", prompt: pasteOpen + domain.WrapReportDelivery("", "worker finished") + pasteClose},
		{name: "long delivery id", prompt: pasteOpen + domain.WrapReportDelivery(strings.Repeat("a", 129), "worker finished") + pasteClose},
		{name: "human text before report", prompt: "Please speed up.\n" + report},
		{name: "human text before paste", prompt: "Please speed up.\n" + wrapped},
		{name: "human text inside paste", prompt: pasteOpen + "Please speed up.\n" + report + pasteClose},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payload := []byte(`{"prompt":` + mustJSONString(t, tt.prompt) + `}`)
			got := hookConversationFacts(domain.HarnessClaudeCode, "user-prompt-submit", payload)
			if got.CheckpointOrigin != domain.ConversationCheckpointOriginHuman ||
				got.CoordinationID != "" || got.LatestUserPrompt != tt.prompt {
				t.Fatalf("conversation facts = %+v", got)
			}
		})
	}
	t.Run("other harness", func(t *testing.T) {
		payload := []byte(`{"prompt":` + mustJSONString(t, wrapped) + `}`)
		got := hookConversationFacts(domain.HarnessCodex, "user-prompt-submit", payload)
		if got.CheckpointOrigin != domain.ConversationCheckpointOriginHuman || got.CoordinationID != "" || got.LatestUserPrompt != wrapped {
			t.Fatalf("conversation facts = %+v", got)
		}
	})
	t.Run("domain parser stays strict", func(t *testing.T) {
		if id, ok := domain.ReportDeliveryID(wrapped); ok || id != "" {
			t.Fatalf("ReportDeliveryID(wrapped) = %q, %v", id, ok)
		}
	})
}

func TestHooks_SubagentStopCannotReportMainConversationCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"session_id":"native-main","agent_id":"subagent-1","prompt":"subagent task","last_assistant_message":"subagent answer","transcript_path":"/tmp/provider/session.jsonl","agent_transcript_path":"/tmp/provider/subagent.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "subagent-stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "" {
		t.Fatalf("subagent conversation facts escaped onto the main checkpoint: %#v", req)
	}
}

func TestHooks_InternalHandoffStopCannotReportAssistantCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"session_id":"native-main","prompt":"<ao-handoff-request switch-id=\"switch-1\">prepare context","last_assistant_message":"internal handoff submitted","transcript_path":"/tmp/provider/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "" {
		t.Fatalf("internal handoff escaped onto the main checkpoint: %#v", req)
	}
}

func TestHooks_InternalContinuationStopCannotReportConversationCheckpoint(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-3")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	prompt := "AO transferred the previous agent's context in hidden system instructions. Continue a clear, safe, already-authorized unfinished action; otherwise, acknowledge the current objective and wait for the user."
	payload := `{"session_id":"native-main","prompt":` + mustJSONString(t, prompt) + `,"last_assistant_message":"AO continuation acknowledged","transcript_path":"/tmp/provider/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "" ||
		req.ConversationCheckpointOrigin != domain.ConversationCheckpointOriginCoordination {
		t.Fatalf("internal continuation escaped onto the completed checkpoint: %#v", req)
	}
}

func TestHookConversationFactsTrustsOnlyDocumentedClaudeStopAssistantField(t *testing.T) {
	tests := []struct {
		name    string
		payload string
		want    string
	}{
		{name: "documented snake case", payload: `{"last_assistant_message":"trusted"}`, want: "trusted"},
		{name: "camel case lookalike", payload: `{"lastAssistantMessage":"untrusted"}`},
		{name: "assistant snake case lookalike", payload: `{"assistant_message":"untrusted"}`},
		{name: "assistant camel case lookalike", payload: `{"assistantMessage":"untrusted"}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := hookConversationFacts(domain.HarnessClaudeCode, "stop", []byte(tt.payload))
			if got.LatestAssistantUpdate != tt.want {
				t.Fatalf("assistant checkpoint = %q, want %q", got.LatestAssistantUpdate, tt.want)
			}
		})
	}
}

func TestHooks_NonSwitchingHarnessDoesNotReportConversationFacts(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"prompt":"private cursor prompt","last_assistant_message":"private cursor response","transcript_path":"/tmp/cursor/session.jsonl"}`
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cursor", "stop")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.LatestUserPrompt != "" || req.LatestAssistantUpdate != "" || req.TranscriptPath != "" {
		t.Fatalf("non-switching harness reported conversation facts: %#v", req)
	}
}

func TestHookSemanticAcceptanceFacts(t *testing.T) {
	wrapped := domain.WrapReportDelivery("report-batch:abc123", "worker finished")
	for _, harness := range []domain.AgentHarness{
		domain.HarnessOpenCode,
		domain.HarnessGrok,
		domain.HarnessKilocode,
		domain.HarnessOMP,
		domain.HarnessPi,
		domain.HarnessAmp,
		domain.HarnessPrimeAgent,
		domain.HarnessMiniMaxCode,
	} {
		t.Run(string(harness), func(t *testing.T) {
			got := hookSemanticAcceptanceFacts(
				"user-prompt-submit",
				[]byte(`{"prompt":`+mustJSONString(t, wrapped)+`}`),
			)
			if got.CoordinationID != "report-batch:abc123" ||
				got.CheckpointOrigin != domain.ConversationCheckpointOriginCoordination {
				t.Fatalf("semantic acceptance = %#v", got)
			}
			if got.LatestUserPrompt != "" {
				t.Fatalf("accepted report leaked into user prompt: %#v", got)
			}
		})
	}

	ordinary := hookSemanticAcceptanceFacts("user-prompt-submit", []byte(`{"prompt":"private prompt"}`))
	if ordinary != (hookConversationSnapshot{}) {
		t.Fatalf("ordinary prompt became a semantic checkpoint: %#v", ordinary)
	}
}

func TestHookConversationFactsExcludesAOCoordinationUserTurns(t *testing.T) {
	for _, prompt := range []string{
		"<ao-handoff-request>\nprepare context",
		"<ao-handoff-request switch-id=\"switch-1\">\nprepare context",
		"AO transferred the previous agent's context in hidden system instructions. Continue the unfinished action.",
	} {
		got := hookConversationFacts(domain.HarnessClaudeCode, "user-prompt-submit", []byte(`{"prompt":`+mustJSONString(t, prompt)+`,"lastAssistantMessage":"ok"}`))
		if got.LatestUserPrompt != "" {
			t.Fatalf("prompt %q was retained as real user intent", prompt)
		}
		if got.LatestAssistantUpdate != "" {
			t.Fatalf("assistant update = %q, want event-scoped empty value", got.LatestAssistantUpdate)
		}
	}
}

func TestHookMetadataAndConversationFactsTolerateMalformedOtherProjection(t *testing.T) {
	t.Run("malformed usage retains conversation", func(t *testing.T) {
		payload := []byte(`{"prompt":"continue investigating","last_assistant_message":"updated","transcriptPath":"/tmp/conversation.jsonl","model":false}`)
		conversation := hookConversationFacts(domain.HarnessClaudeCode, "stop", payload)
		if conversation.LatestUserPrompt != "" || conversation.LatestAssistantUpdate != "updated" || conversation.TranscriptPath != "/tmp/conversation.jsonl" {
			t.Fatalf("conversation = %+v", conversation)
		}
		if usage := hookUsageMetadata("claude-code", payload); usage != nil {
			t.Fatalf("usage = %+v, want nil", usage)
		}
	})

	t.Run("malformed conversation retains usage", func(t *testing.T) {
		payload := []byte(`{"prompt":false,"transcript_path":"/tmp/usage.jsonl","model":"claude-sonnet","agent_id":"sub-1"}`)
		usage := hookUsageMetadata("claude-code", payload)
		if usage == nil || usage.TranscriptPath != "/tmp/usage.jsonl" || usage.ModelID != "claude-sonnet" || usage.SubagentID != "sub-1" {
			t.Fatalf("usage = %+v", usage)
		}
	})
}

func mustJSONString(t *testing.T, value string) string {
	t.Helper()
	b, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestHookPayloadHelpersTolerateUTF8BOM(t *testing.T) {
	payload := append([]byte("\xef\xbb\xbf"), []byte(`{"session_id":"native-bom-1","tool_name":"Bash","tool_use_id":"toolu_1","launch_id":"launch-1","prompt":"do it","transcript_path":"/tmp/t.jsonl"}`)...)
	if got := hookAgentSessionID(payload); got != "native-bom-1" {
		t.Fatalf("hookAgentSessionID = %q, want native-bom-1", got)
	}
	if tool, useID := activityMeta(payload); tool != "Bash" || useID != "toolu_1" {
		t.Fatalf("activityMeta = (%q, %q), want (Bash, toolu_1)", tool, useID)
	}
	if got := hookLaunchID(payload); got != "launch-1" {
		t.Fatalf("hookLaunchID = %q, want launch-1", got)
	}
	facts := hookConversationFacts(domain.HarnessClaudeCode, "user-prompt-submit", payload)
	if facts.LatestUserPrompt != "do it" || facts.TranscriptPath != "/tmp/t.jsonl" {
		t.Fatalf("hookConversationFacts = %+v", facts)
	}
}

func TestHookAgentSessionIDPrefersClineDurableRootSession(t *testing.T) {
	payload := []byte(`{"taskId":"conv_internal","conversationId":"conv_internal","sessionContext":{"rootSessionId":"1792275014518_yyjbm"}}`)
	if got := hookAgentSessionID(payload); got != "1792275014518_yyjbm" {
		t.Fatalf("native resume ID = %q, want durable Cline CLI root session, not internal task ID", got)
	}
}

func TestHooksClineReportsDurableRootSession(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"taskId":"conv_internal","sessionContext":{"rootSessionId":"1792275014518_yyjbm"}}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cline", "session-start")
	if err != nil {
		t.Fatal(err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.AgentSessionID != "1792275014518_yyjbm" {
		t.Fatalf("reported native ID = %q", req.AgentSessionID)
	}
}

func TestHookAgentSessionIDReadsClineTaskID(t *testing.T) {
	if got := hookAgentSessionID([]byte(`{"taskId":"cline-task-abc123"}`)); got != "cline-task-abc123" {
		t.Fatalf("hookAgentSessionID(taskId) = %q, want cline-task-abc123", got)
	}
	if got := hookAgentSessionID([]byte(`{"task_id":"cline-task-snake"}`)); got != "cline-task-snake" {
		t.Fatalf("hookAgentSessionID(task_id) = %q, want cline-task-snake", got)
	}
	// Existing aliases keep precedence over the Cline task handle.
	if got := hookAgentSessionID([]byte(`{"session_id":"sess-1","taskId":"cline-task-abc123"}`)); got != "sess-1" {
		t.Fatalf("hookAgentSessionID precedence = %q, want sess-1", got)
	}
}

func TestHooks_ClineSessionStartIgnoresTaskID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"taskId":"cline-task-abc123"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cline", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "session-start"}
	assertActivityRequest(t, req, want)
}

func TestHooks_SessionStartReportsNativeSessionIDWithoutActivity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"019f6af0-codex-session"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{Event: "session-start", AgentSessionID: "019f6af0-codex-session"}
	assertActivityRequest(t, req, want)
}

func TestHooks_ActivityAlsoReportsNativeSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"claude-session-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "stop")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "idle", Event: "stop", AgentSessionID: "claude-session-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_UnknownAgentCannotReportNativeSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"untrusted-session"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "unknown-agent", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Fatalf("unknown agent reported metadata; hits=%d body=%s", capture.hits, capture.body)
	}
}

func TestHooks_ClaudeCodePermissionRequestReportsBlocked(t *testing.T) {
	// claude-code installs the pre/post-tool-use trio, so a permission-request
	// blocked state can be correlated and cleared — it is the one harness that
	// reports blocked.
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"tool_name":"Bash"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "permission-request")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "blocked" {
		t.Errorf("state = %q, want blocked", got)
	}
}

func TestHooks_PostToolUseCarriesCorrelationFields(t *testing.T) {
	// Tool-use signals must carry the event and the native tool identity so
	// lifecycle can clear a stale blocked only on the approved tool's post.
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"tool_name":"Bash","tool_use_id":"toolu_42","tool_response":"ok"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "post-tool-use")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "post-tool-use", ToolName: "Bash", ToolUseID: "toolu_42"}
	assertActivityRequest(t, req, want)
}

func TestHooks_ClineTaskIDDoesNotBecomeAgentSessionID(t *testing.T) {
	for _, payload := range []string{`{"taskId":"conv_123"}`, `{"task_id":"conv_123"}`, `{"session_id":"conv_123"}`} {
		t.Run(payload, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "cline", "session-start")
			if err != nil {
				t.Fatal(err)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if req.AgentSessionID != "" || req.State != "active" {
				t.Fatalf("hook must report activity without replacing native ID: %+v", req)
			}
		})
	}
}

func TestHooks_ClineTaskStartCarriesAgentSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"taskId":"conv_123","sessionContext":{"rootSessionId":"cline-session-123"},"hookName":"agent_start","taskStart":{"task":"fix restore"}}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cline", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.ObservedAt.IsZero() {
		t.Fatal("hook omitted its observation time")
	}
	req.ObservedAt = time.Time{}
	want := setActivityAPIRequest{State: "active", Event: "session-start", AgentSessionID: "cline-session-123", Harness: "cline"}
	if !reflect.DeepEqual(req, want) {
		t.Errorf("body = %+v, want %+v", req, want)
	}
}

func TestHooks_EventWithoutToolIdentityOmitsIt(t *testing.T) {
	// Adapters whose payloads carry no tool fields (codex permission-request
	// payload here has tool_name only) still tag the event; missing identity
	// fields stay empty rather than inventing values.
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"tool_name":"Bash"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "permission-request")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "waiting_input", Event: "permission-request", ToolName: "Bash", ToolUseID: ""}
	assertActivityRequest(t, req, want)
}

func TestHooks_OpenCodeToolUseReportsIdentity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	// The plugin forwards only the correlation identity; arguments never reach
	// the CLI, and the event name is what gates AO's flight/step tracking.
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"ses-1","tool_name":"Bash","tool_use_id":"call_1","args":{"command":"rm -rf /"}}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "opencode", "pre-tool-use")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "active" {
		t.Errorf("state = %q, want active", got)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.Event != "pre-tool-use" || req.ToolName != "Bash" || req.ToolUseID != "call_1" {
		t.Fatalf("request = %+v, want pre-tool-use with Bash/call_1", req)
	}
}

func TestHooks_OpenCodePermissionBlockedReportsBlockedToolIdentity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	// opencode 1 sends the blocked call in the ask payload. Forwarding it is what
	// lets the lifecycle clear the block when that exact tool finishes instead of
	// waiting for the turn boundary.
	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"ses-1","tool_use_id":"call_1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "opencode", "permission-blocked")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "blocked" {
		t.Errorf("state = %q, want blocked", got)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.Event != "permission-blocked" || req.ToolUseID != "call_1" {
		t.Fatalf("request = %+v, want permission-blocked with call_1", req)
	}
}

func TestHooks_OpenCodeUserPromptReportsActive(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"ses-1","prompt":"fix this"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "opencode", "user-prompt-submit")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "active" {
		t.Errorf("state = %q, want active", got)
	}
}

func TestHooks_CodexSessionStartReportsAgentSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"codex-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{Event: "session-start", AgentSessionID: "codex-native-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_PiSessionStartReportsUsageTranscriptPath(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In: strings.NewReader(`{
			"session_id":"pi-native-1",
			"transcript_path":"/ao/data/pi/sessions/pi-native-1.jsonl"
		}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "pi", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.AgentSessionID != "pi-native-1" || req.TranscriptPath != "/ao/data/pi/sessions/pi-native-1.jsonl" || req.Usage == nil ||
		req.Usage.Harness != "pi" || req.Usage.TranscriptPath != "/ao/data/pi/sessions/pi-native-1.jsonl" {
		t.Fatalf("body = %+v", req)
	}
}

func TestHooks_CodexBlankSessionIDIsIgnored(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"   "}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "codex", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Fatalf("daemon calls = %d, want 0", capture.hits)
	}
}

func TestHooks_ClaudeCodeSessionStartReportsAgentSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"claude-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{Event: "session-start", AgentSessionID: "claude-native-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_ClaudeCodeBlankSessionIDIsIgnored(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"   "}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Fatalf("daemon calls = %d, want 0", capture.hits)
	}
}

func TestHooks_ClaudeCompatibleSessionStartReportsAgentSessionID(t *testing.T) {
	for _, agent := range []string{"grok", "muse"} {
		t.Run(agent, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"` + agent + `-native-1"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", agent, "session-start")
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if capture.hits != 1 {
				t.Fatalf("daemon calls = %d, want 1", capture.hits)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			want := setActivityAPIRequest{Event: "session-start", AgentSessionID: agent + "-native-1"}
			assertActivityRequest(t, req, want)
		})
	}
}

func TestHooks_MuseUserPromptReportsActive(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"muse-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "muse", "user-prompt-submit")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "user-prompt-submit", AgentSessionID: "muse-native-1"}
	assertActivityRequest(t, req, want)
}

// Every mid-turn sub-command Kimi's managed hook config installs must reach
// the daemon as an active signal: the tool-use trio and PermissionResult,
// which the config maps onto AO's canonical permission-resolved event.
func TestHooks_KimiMidTurnEventsReportActive(t *testing.T) {
	for _, event := range []string{"pre-tool-use", "post-tool-use", "post-tool-use-failure", "permission-resolved"} {
		t.Run(event, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"kimi-native-1"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "kimi", event)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			want := setActivityAPIRequest{State: "active", Event: event, AgentSessionID: "kimi-native-1"}
			assertActivityRequest(t, req, want)
		})
	}
}

// A tool call alone cannot identify an approval. Old payloads without native
// approval identity must retain the ID-less compatibility path.
func TestHooks_KimiToolCallAloneDoesNotIdentifyApproval(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"kimi-native-1","tool_call_id":"call-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "kimi", "permission-resolved")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "permission-resolved", AgentSessionID: "kimi-native-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_KimiApprovalIdentityIsScopedAndStable(t *testing.T) {
	var first string
	for _, tt := range []struct {
		name    string
		event   string
		payload string
		same    bool
	}{
		{"request", "permission-request", `{"session_id":"native","agent_id":"main","turn_id":1,"id":"approval_a","tool_call_id":"call"}`, true},
		{"matching result", "permission-resolved", `{"session_id":"native","agent_id":"main","turn_id":1,"id":"approval_a","tool_call_id":"call","decision":"approved"}`, true},
		{"another approval for same tool", "permission-request", `{"session_id":"native","agent_id":"main","turn_id":1,"id":"approval_b","tool_call_id":"call"}`, false},
		{"another turn", "permission-request", `{"session_id":"native","agent_id":"main","turn_id":2,"id":"approval_a","tool_call_id":"call"}`, false},
		{"background agent", "permission-request", `{"session_id":"native","agent_id":"worker","turn_id":1,"id":"approval_a","tool_call_id":"call"}`, false},
		{"another native session", "permission-request", `{"session_id":"other","agent_id":"main","turn_id":1,"id":"approval_a","tool_call_id":"call"}`, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{In: strings.NewReader(tt.payload), ProcessAlive: func(int) bool { return true }}, "hooks", "kimi", tt.event)
			if err != nil {
				t.Fatal(err)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if !strings.HasPrefix(req.ToolUseID, "kimi-approval:") || len(req.ToolUseID) > maxActivityMetaLen {
				t.Fatalf("missing bounded native approval identity: %q", req.ToolUseID)
			}
			if first == "" {
				first = req.ToolUseID
			}
			if (req.ToolUseID == first) != tt.same {
				t.Fatalf("identity equality = %v, want %v", req.ToolUseID == first, tt.same)
			}
		})
	}
}

func TestActivityMetaDoesNotLiftOtherAgentsToolCallID(t *testing.T) {
	_, id := activityMeta([]byte(`{"tool_call_id":"unrelated"}`))
	if id != "" {
		t.Fatalf("tool_call_id changed shared mapper behavior: %q", id)
	}
	_, id = activityMeta([]byte(`{"tool_call_id":"unrelated","tool_use_id":"toolu_1"}`))
	if id != "toolu_1" {
		t.Fatalf("tool_use_id was not preserved: %q", id)
	}
}

func TestKimiApprovalIncompleteIdentityUsesCompatibilityPath(t *testing.T) {
	for _, payload := range []string{
		`{}`, `not json`,
		`{"session_id":"s","agent_id":"main","turn_id":1}`,
		`{"id":"a","agent_id":"main","turn_id":1}`,
		`{"id":"a","session_id":"s","turn_id":1}`,
		`{"id":"a","session_id":"s","agent_id":"main"}`,
		`{"id":"a","session_id":"s","agent_id":"main","turn_id":-1}`,
		`{"id":"a","session_id":"s","agent_id":"main","turn_id":1.5}`,
		`{"id":"a\u0000b","session_id":"s","agent_id":"main","turn_id":1}`,
		`{"id":"` + strings.Repeat("a", 257) + `","session_id":"s","agent_id":"main","turn_id":1}`,
	} {
		if id := kimiApprovalID([]byte(payload)); id != "" {
			t.Fatalf("incomplete identity produced correlation %q for %s", id, payload)
		}
	}
}

func TestHooks_RegisteredHarnessSessionStartReportsAgentSessionID(t *testing.T) {
	// Command Code is the one harness here whose SessionStart carries metadata
	// only: it also fires on resume and clear, and a native restore delivers no
	// prompt, so reporting it as active would strand a restored session at an
	// empty prompt reading as working. It must still report the native id.
	sessionStartState := map[string]string{
		"opencode": "active", "qwen": "active", "gemini": "active",
		"kimi": "active", "kilocode": "active", "goose": "active",
		"command-code": "",
	}
	for agent, wantState := range sessionStartState {
		t.Run(agent, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"` + agent + `-native-1"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", agent, "session-start")
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if capture.hits != 1 {
				t.Fatalf("daemon calls = %d, want 1", capture.hits)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			want := setActivityAPIRequest{State: wantState, Event: "session-start", AgentSessionID: agent + "-native-1"}
			assertActivityRequest(t, req, want)
		})
	}
}

func TestHooks_GeminiBeforeAgentReturnsStandingInstructions(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	dir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "system.md"), []byte("Follow AO instructions."), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{In: strings.NewReader(`{"session_id":"gemini-native-1"}`), ProcessAlive: func(int) bool { return true }}, "hooks", "gemini", "user-prompt-submit")
	if err != nil {
		t.Fatal(err)
	}
	var response sessionStartHookOutput
	if err := json.Unmarshal([]byte(out), &response); err != nil {
		t.Fatalf("invalid Gemini hook output %q: %v", out, err)
	}
	if response.HookSpecificOutput.HookEventName != "BeforeAgent" || response.HookSpecificOutput.AdditionalContext != "Follow AO instructions." {
		t.Fatalf("response = %+v", response)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.AgentSessionID != "gemini-native-1" || req.State != "active" {
		t.Fatalf("request = %+v", req)
	}
}

// Command Code's SessionStart hook reports activity and the native session id,
// but no longer carries AO's standing instructions. Memory is the delivery
// channel now, so emitting context here would duplicate the role prompt in the
// Terminal surface while Chat never received it at all.
func TestHooks_CommandCodeSessionStartReportsActivityWithoutSystemPromptContext(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	promptDir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(promptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(promptDir, "system.md"), []byte("follow AO standing instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"command-code-native-1","source":"startup"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "command-code", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.TrimSpace(out) != "" {
		t.Fatalf("hook output = %q, want no SessionStart context payload", out)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var request setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
		t.Fatalf("decode activity request: %v\n%s", err, capture.body)
	}
	want := setActivityAPIRequest{Event: "session-start", AgentSessionID: "command-code-native-1"}
	assertActivityRequest(t, request, want)
}

func TestHooks_VibePostAgentReportsSessionIDAndIdle(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"vibe-native-1","hook_event_name":"post_agent"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "vibe", "post-agent")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "idle", Event: "post-agent", AgentSessionID: "vibe-native-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_AgySessionStartReportsConversationID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	promptDir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(promptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(promptDir, "system.md"), []byte("follow AO standing instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"conversationId":"agy-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "agy", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.TrimSpace(out) == "" {
		t.Fatal("expected Agy session-start context output")
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{Event: "session-start", AgentSessionID: "agy-native-1"}
	assertActivityRequest(t, req, want)
}

// OpenHands' hook payload (openhands.sdk.hooks.types.HookEvent) carries the
// conversation id as session_id, and its executor reads additionalContext from
// the top level of stdout; hookSpecificOutput is ignored.
func TestHooks_OpenHandsUserPromptSubmitInjectsInstructions(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	promptDir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(promptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(promptDir, "system.md"), []byte("follow AO standing instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	payload := `{"event_type":"UserPromptSubmit","message":"fix the bug","session_id":"0b6c1f5e-5a4e-4d8b-9c55-0d5c2b1f7a10","working_dir":"/ws","metadata":{}}`
	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(payload),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "openhands", "user-prompt-submit")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var response map[string]any
	if err := json.Unmarshal([]byte(out), &response); err != nil {
		t.Fatalf("hook output is not one JSON object: %q: %v", out, err)
	}
	if response["additionalContext"] != "follow AO standing instructions" {
		t.Fatalf("additionalContext = %#v, want top-level instructions; output %q", response["additionalContext"], out)
	}
	if _, nested := response["hookSpecificOutput"]; nested {
		t.Fatalf("OpenHands ignores hookSpecificOutput: %q", out)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "user-prompt-submit", AgentSessionID: "0b6c1f5e-5a4e-4d8b-9c55-0d5c2b1f7a10"}
	assertActivityRequest(t, req, want)
}

func TestHooks_OpenHandsSessionStartAndStopEmitNoOutput(t *testing.T) {
	for _, tc := range []struct {
		event string
		state string
	}{
		{"session-start", "active"},
		// Any stdout on Stop is parsed as a decision; OpenHands must be left
		// free to stop.
		{"stop", "idle"},
	} {
		t.Run(tc.event, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			out, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"oh-native-1"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "openhands", tc.event)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if strings.TrimSpace(out) != "" {
				t.Fatalf("unexpected hook output %q", out)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			assertActivityRequest(t, req, setActivityAPIRequest{State: tc.state, Event: tc.event, AgentSessionID: "oh-native-1"})
		})
	}
}

func TestHooks_AgyModernEventsReturnValidJSON(t *testing.T) {
	for _, tc := range []struct {
		name    string
		event   string
		payload string
		state   string
	}{
		{"pre-invocation", "pre-invocation", `{"conversationId":"agy-native-1"}`, "active"},
		{"post-tool-use", "post-tool-use", `{"conversationId":"agy-native-1"}`, "active"},
		{"legacy stop", "stop", `{"conversationId":"agy-native-1"}`, "idle"},
		{"fully idle stop", "stop", `{"conversationId":"agy-native-1","fullyIdle":true}`, "idle"},
		{"busy stop", "stop", `{"conversationId":"agy-native-1","fullyIdle":false}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			out, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(tc.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "agy", tc.event)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			var response map[string]any
			if err := json.Unmarshal([]byte(out), &response); err != nil {
				t.Fatalf("hook output is not valid JSON: %q: %v", out, err)
			}
			if len(response) != 0 {
				t.Fatalf("hook output = %s, want empty JSON object", out)
			}
			if tc.state == "" {
				if capture.hits != 0 {
					t.Fatalf("daemon calls = %d, want 0: %s", capture.hits, capture.body)
				}
				return
			}
			if capture.hits != 1 {
				t.Fatalf("daemon calls = %d, want 1", capture.hits)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			assertActivityRequest(t, req, setActivityAPIRequest{State: tc.state, Event: tc.event, AgentSessionID: "agy-native-1"})
		})
	}

	t.Run("outside AO session", func(t *testing.T) {
		t.Setenv("AO_SESSION_ID", "")
		out, _, err := executeCLI(t, Deps{}, "hooks", "agy", "stop")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		var response map[string]any
		if err := json.Unmarshal([]byte(out), &response); err != nil {
			t.Fatalf("hook output is not valid JSON: %q: %v", out, err)
		}
		if len(response) != 0 {
			t.Fatalf("hook output = %s, want empty JSON object", out)
		}
	})
}

func TestHooks_CopilotSessionStartReportsSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"sessionId":"copilot-native-1"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "copilot", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 1 {
		t.Fatalf("daemon calls = %d, want 1", capture.hits)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := setActivityAPIRequest{State: "active", Event: "session-start", AgentSessionID: "copilot-native-1"}
	assertActivityRequest(t, req, want)
}

func TestHooks_DevinSessionStartInjectsSystemPromptContext(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	promptDir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(promptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(promptDir, "system.md"), []byte("follow AO standing instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"source":"startup"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "devin", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var got struct {
		HookSpecificOutput struct {
			HookEventName     string `json:"hookEventName"`
			AdditionalContext string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode Devin hook output: %v\n%s", err, out)
	}
	if got.HookSpecificOutput.HookEventName != "SessionStart" {
		t.Fatalf("hookEventName = %q", got.HookSpecificOutput.HookEventName)
	}
	if got.HookSpecificOutput.AdditionalContext != "follow AO standing instructions" {
		t.Fatalf("additionalContext = %q", got.HookSpecificOutput.AdditionalContext)
	}
	if got := capturedState(t, capture); got != "active" {
		t.Errorf("state = %q, want active", got)
	}
}

func TestHooks_AgySessionStartInjectsSystemPromptContext(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	promptDir := filepath.Join(cfg.dataDir, "prompts", "ao-7")
	if err := os.MkdirAll(promptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(promptDir, "system.md"), []byte("follow AO standing instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"source":"startup"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "agy", "session-start")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var got struct {
		HookSpecificOutput struct {
			HookEventName     string `json:"hookEventName"`
			AdditionalContext string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode Agy hook output: %v\n%s", err, out)
	}
	if got.HookSpecificOutput.HookEventName != "SessionStart" {
		t.Fatalf("hookEventName = %q", got.HookSpecificOutput.HookEventName)
	}
	if got.HookSpecificOutput.AdditionalContext != "follow AO standing instructions" {
		t.Fatalf("additionalContext = %q", got.HookSpecificOutput.AdditionalContext)
	}
	if capture.hits != 0 {
		t.Errorf("Agy session-start should only inject context, got %d daemon calls", capture.hits)
	}
}

func TestHooks_RejectsMalformedSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "../etc/passwd")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"reason":"logout"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "session-end")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Errorf("expected no daemon call for an out-of-alphabet session id, got %d", capture.hits)
	}
}

func TestHooks_NoSessionIDIsNoOp(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"notification_type":"idle_prompt"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "notification")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Errorf("expected no daemon call for a non-AO session, got %d", capture.hits)
	}
}

func TestHooks_UntrackedEventIsNoOp(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"notification_type":"auth_success"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "notification")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if capture.hits != 0 {
		t.Errorf("expected no daemon call for an untracked notification, got %d", capture.hits)
	}
}

func TestHooks_DaemonDownIsBestEffort(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	setConfigEnv(t) // no run-file written: daemon is "not running"

	_, _, err := executeCLI(t, Deps{
		In: strings.NewReader(`{"reason":"logout"}`),
	}, "hooks", "claude-code", "session-end")
	if err != nil {
		t.Fatalf("hooks must be best-effort (exit 0) when the daemon is down, got: %v", err)
	}
}

func TestHooks_RetryOnlyUncommittedActivityProjection(t *testing.T) {
	for _, tt := range []struct {
		name      string
		code      string
		failures  int32
		wantCalls int32
	}{
		{"transient contention", "ACTIVITY_PROJECTION_BUSY", 2, 3},
		{"persistent contention", "ACTIVITY_PROJECTION_BUSY", 9, 4},
		{"other unavailable error is not safe to repeat", "SERVICE_UNAVAILABLE", 2, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			payloads := make(chan string, 10)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				payloads <- string(body)
				if calls.Add(1) <= tt.failures {
					w.WriteHeader(http.StatusServiceUnavailable)
					_ = json.NewEncoder(w).Encode(map[string]string{"code": tt.code, "message": "try again", "requestId": "hook-request"})
					return
				}
				_, _ = io.WriteString(w, `{"ok":true}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{In: strings.NewReader(`{"session_id":"native-1","last_assistant_message":"answer"}`),
				ProcessAlive: func(int) bool { return true }}, "hooks", "claude-code", "stop")
			if err != nil || calls.Load() != tt.wantCalls {
				t.Fatalf("hook delivery = %d calls, %v; want %d", calls.Load(), err, tt.wantCalls)
			}
			first := <-payloads
			for i := int32(1); i < tt.wantCalls; i++ {
				if got := <-payloads; got != first {
					t.Fatalf("retry changed original signal: %s != %s", got, first)
				}
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if tt.failures < tt.wantCalls {
				if !errors.Is(logErr, fs.ErrNotExist) {
					t.Fatalf("successful retry logged a failed delivery: %s %v", failure, logErr)
				}
			} else if logErr != nil || !strings.Contains(string(failure), "hook-request") {
				t.Fatalf("exhausted retry lost request-correlated evidence: %s %v", failure, logErr)
			}
		})
	}
}

// TestHooks_ClaudeDeadlineIsUnderClaudeHookTimeout pins the margin: Claude Code
// kills the hook at the timeout AO installs, so the hook must give up first.
func TestHooks_ClaudeDeadlineIsUnderClaudeHookTimeout(t *testing.T) {
	claudeKill := time.Duration(claudecode.HookTimeoutSeconds) * time.Second
	if claudeHookDeadline <= 0 || claudeHookDeadline > claudeKill-5*time.Second {
		t.Fatalf("claude hook deadline = %v, want positive and at least 5s under Claude's %v kill", claudeHookDeadline, claudeKill)
	}
	if claudeHookDeadline >= commandTimeout {
		t.Fatalf("claude hook deadline %v must be shorter than the generic CLI timeout %v", claudeHookDeadline, commandTimeout)
	}
	// Claude Code runs the tool hooks synchronously around every tool call, so
	// they get a few seconds; the once-per-turn hooks keep the outer cap.
	for _, event := range []string{"pre-tool-use", "post-tool-use", "post-tool-use-failure"} {
		if got := claudeHookDeadlineFor(event); got <= 0 || got > 5*time.Second {
			t.Fatalf("%s deadline = %v, want a few seconds", event, got)
		}
	}
	for _, event := range []string{"session-start", "user-prompt-submit", "permission-request", "stop", "stop-failure"} {
		if got := claudeHookDeadlineFor(event); got != claudeHookDeadline {
			t.Fatalf("%s deadline = %v, want the outer cap %v", event, got, claudeHookDeadline)
		}
	}
}

// setClaudeHookDeadlines shortens the Claude hook deadlines for one test.
func setClaudeHookDeadlines(t *testing.T, tool, outer time.Duration) {
	t.Helper()
	previousTool, previousOuter := claudeToolHookDeadline, claudeHookDeadline
	claudeToolHookDeadline, claudeHookDeadline = tool, outer
	t.Cleanup(func() { claudeToolHookDeadline, claudeHookDeadline = previousTool, previousOuter })
}

// TestHooks_ClaudeHooksFailOpenWhenDaemonHangs covers #9637: a daemon that
// never answers used to hold a Claude hook for the 2-minute CLI timeout, past
// Claude Code's kill. A tool hook now gives up at the short tool budget and a
// turn hook at the outer cap; each exits 0, gives no verdict on stdout, and
// logs the failure.
func TestHooks_ClaudeHooksFailOpenWhenDaemonHangs(t *testing.T) {
	for _, tt := range []struct {
		name, event, payload string
		tool, outer          time.Duration
	}{
		{"tool hook uses the tool budget", "pre-tool-use", `{"session_id":"native-1","tool_name":"Bash","tool_use_id":"tool-1"}`, 200 * time.Millisecond, time.Minute},
		{"turn hook uses the outer cap", "stop", `{"session_id":"native-1","last_assistant_message":"answer"}`, time.Minute, 200 * time.Millisecond},
	} {
		t.Run(tt.name, func(t *testing.T) {
			setClaudeHookDeadlines(t, tt.tool, tt.outer)
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				select {
				case <-r.Context().Done():
				case <-release:
				}
			}))
			t.Cleanup(srv.Close)
			t.Cleanup(func() { close(release) })
			writeRunFileFor(t, cfg, srv)

			start := time.Now()
			stdout, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(tt.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "claude-code", tt.event)
			elapsed := time.Since(start)
			if err != nil {
				t.Fatalf("hook must fail open, got %v", err)
			}
			if elapsed > 10*time.Second {
				t.Fatalf("hook waited %v on a hung daemon; want it bounded by its 200ms deadline", elapsed)
			}
			if stdout != "" {
				t.Fatalf("a timed-out hook must give no verdict, got stdout %q", stdout)
			}
			if calls.Load() != 1 {
				t.Fatalf("daemon calls = %d, want 1 (a transport failure is not safe to resend)", calls.Load())
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if logErr != nil || !strings.Contains(string(failure), tt.event) {
				t.Fatalf("timed-out delivery was not logged: %s %v", failure, logErr)
			}
		})
	}
}

// TestHooks_ClaudeStdinThatNeverClosesFailsOpen: the hook deadline also bounds
// reading the payload, for worker and reviewer hooks, so a stdin the agent
// never closes can't hold the hook until Claude Code kills it.
func TestHooks_ClaudeStdinThatNeverClosesFailsOpen(t *testing.T) {
	for _, tt := range []struct {
		name, env, event string
	}{
		{"worker", "AO_SESSION_ID", "pre-tool-use"},
		{"reviewer", "AO_REVIEW_SESSION_ID", "post-tool-use"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			setClaudeHookDeadlines(t, 200*time.Millisecond, 200*time.Millisecond)
			t.Setenv(tt.env, "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				_, _ = io.WriteString(w, `{"ok":true}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			stdin, stdinWriter := io.Pipe()
			t.Cleanup(func() { _ = stdinWriter.Close() })

			start := time.Now()
			stdout, _, err := executeCLI(t, Deps{In: stdin, ProcessAlive: func(int) bool { return true }},
				"hooks", "claude-code", tt.event)
			if err != nil || stdout != "" {
				t.Fatalf("hook must fail open with no verdict, got stdout %q, err %v", stdout, err)
			}
			if elapsed := time.Since(start); elapsed > 10*time.Second {
				t.Fatalf("hook waited %v on an open stdin; want it bounded by its 200ms deadline", elapsed)
			}
			if calls.Load() != 0 {
				t.Fatalf("daemon calls = %d, want 0 without a payload", calls.Load())
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if logErr != nil || !strings.Contains(string(failure), "read stdin") {
				t.Fatalf("timed-out stdin read was not logged: %s %v", failure, logErr)
			}
		})
	}
}

// TestReadHookPayloadReportsDeadlineAfterCompleteRead: a payload read in full
// just as the deadline passes still returns the deadline error, so the hook
// logs why it stopped instead of dropping the report silently.
func TestReadHookPayloadReportsDeadlineAfterCompleteRead(t *testing.T) {
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	c := &commandContext{deps: Deps{In: strings.NewReader(`{"session_id":"native-1"}`)}}
	if _, err := c.readHookPayload(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("readHookPayload error = %v, want %v", err, context.DeadlineExceeded)
	}
}

// TestHooks_ClaudeBusyRetriesStayInsideDeadline: ACTIVITY_PROJECTION_BUSY
// resends stop when one more would not fit before the Claude hook deadline,
// and the busy response stays the logged failure. The injected clock puts the
// hook near its deadline without waiting for it.
func TestHooks_ClaudeBusyRetriesStayInsideDeadline(t *testing.T) {
	for _, tt := range []struct {
		name      string
		remaining time.Duration
		wantCalls int32
	}{
		{"no room for a resend", 2 * time.Second, 1},
		{"room for one resend", 4 * time.Second, 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": "ACTIVITY_PROJECTION_BUSY", "message": "try again", "requestId": "busy-request"})
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			skew := claudeHookDeadlineFor("pre-tool-use") - tt.remaining
			stdout, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"native-1","tool_name":"Bash","tool_use_id":"tool-1"}`),
				ProcessAlive: func(int) bool { return true },
				Now:          func() time.Time { return time.Now().Add(skew) },
			}, "hooks", "claude-code", "pre-tool-use")
			if err != nil || stdout != "" {
				t.Fatalf("hook must fail open with no verdict, got stdout %q, err %v", stdout, err)
			}
			if calls.Load() != tt.wantCalls {
				t.Fatalf("daemon calls = %d, want %d", calls.Load(), tt.wantCalls)
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if logErr != nil || !strings.Contains(string(failure), "busy-request") {
				t.Fatalf("busy failure lost its request id: %s %v", failure, logErr)
			}
		})
	}
}

// TestHooks_ClaudeBusyResendCutOffKeepsBusyError: a resend that passed the
// time check can still be cut off when the daemon is slow to answer. The log
// keeps the earlier busy answer and its request id, not a bare deadline error.
func TestHooks_ClaudeBusyResendCutOffKeepsBusyError(t *testing.T) {
	setClaudeHookDeadlines(t, 2*time.Second, 2*time.Second)
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	var calls atomic.Int32
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) > 1 {
			select {
			case <-r.Context().Done():
			case <-release:
			}
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]string{"code": "ACTIVITY_PROJECTION_BUSY", "message": "try again", "requestId": "busy-request"})
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	writeRunFileFor(t, cfg, srv)
	stdout, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"session_id":"native-1","tool_name":"Bash","tool_use_id":"tool-1"}`),
		ProcessAlive: func(int) bool { return true },
		// The clock reports plenty of time left, so the resend starts and the
		// real 2s deadline cuts it off.
		Now: func() time.Time { return time.Now().Add(-time.Minute) },
	}, "hooks", "claude-code", "pre-tool-use")
	if err != nil || stdout != "" {
		t.Fatalf("hook must fail open with no verdict, got stdout %q, err %v", stdout, err)
	}
	if calls.Load() != 2 {
		t.Fatalf("daemon calls = %d, want 2 (busy, then a resend cut off by the deadline)", calls.Load())
	}
	failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
	if logErr != nil || !strings.Contains(string(failure), "busy-request") || !strings.Contains(string(failure), "cut off by the hook deadline") {
		t.Fatalf("cut-off resend lost the busy answer: %s %v", failure, logErr)
	}
}

// TestHooks_CodexDeadlineIsUnderCodexHookTimeout pins the margin: Codex kills
// the hook at the timeout AO installs, so the hook must give up first, with
// room left for one ACTIVITY_PROJECTION_BUSY resend.
func TestHooks_CodexDeadlineIsUnderCodexHookTimeout(t *testing.T) {
	codexKill := time.Duration(codex.HookTimeoutSeconds) * time.Second
	if codexHookDeadline <= 0 || codexHookDeadline > codexKill-time.Second {
		t.Fatalf("codex hook deadline = %v, want positive and at least 1s under Codex's %v kill", codexHookDeadline, codexKill)
	}
	if codexHookDeadline < activityBusyRetryDelay+minActivityAttemptBudget {
		t.Fatalf("codex hook deadline %v leaves no room for a busy resend", codexHookDeadline)
	}
	for _, event := range []string{"session-start", "user-prompt-submit", "permission-request", "post-tool-use", "subagent-start", "subagent-stop", "stop"} {
		if got := hookDeadline("codex", event); got != codexHookDeadline {
			t.Fatalf("%s deadline = %v, want %v", event, got, codexHookDeadline)
		}
	}
	if got := hookDeadline("cursor", "stop"); got != 0 {
		t.Fatalf("cursor deadline = %v, want none", got)
	}
}

// setCodexHookDeadline shortens the Codex hook deadline for one test.
func setCodexHookDeadline(t *testing.T, deadline time.Duration) {
	t.Helper()
	previous := codexHookDeadline
	codexHookDeadline = deadline
	t.Cleanup(func() { codexHookDeadline = previous })
}

// TestHooks_CodexHooksFailOpenWhenDaemonHangs covers #10396: a daemon that
// never answers used to hold a Codex hook for the 2-minute CLI timeout, so
// Codex killed it at 5s before the failure reached hooks.log. The hook now
// gives up at its deadline, exits 0, and logs the failure.
func TestHooks_CodexHooksFailOpenWhenDaemonHangs(t *testing.T) {
	for _, event := range []string{"user-prompt-submit", "stop"} {
		t.Run(event, func(t *testing.T) {
			setCodexHookDeadline(t, 200*time.Millisecond)
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				select {
				case <-r.Context().Done():
				case <-release:
				}
			}))
			t.Cleanup(srv.Close)
			t.Cleanup(func() { close(release) })
			writeRunFileFor(t, cfg, srv)

			start := time.Now()
			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"native-1","prompt":"continue"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "codex", event)
			if err != nil {
				t.Fatalf("hook must fail open, got %v", err)
			}
			if elapsed := time.Since(start); elapsed > 3*time.Second {
				t.Fatalf("hook waited %v on a hung daemon; want it bounded by its 200ms deadline, well under Codex's 5s kill", elapsed)
			}
			if calls.Load() != 1 {
				t.Fatalf("daemon calls = %d, want 1 (a transport failure is not safe to resend)", calls.Load())
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if logErr != nil || !strings.Contains(string(failure), event) {
				t.Fatalf("timed-out delivery was not logged: %s %v", failure, logErr)
			}
		})
	}
}

// TestHooks_CodexStdinThatNeverClosesFailsOpen: the deadline also bounds
// reading the payload, so a stdin Codex never closes can't hold the hook
// until Codex kills it.
func TestHooks_CodexStdinThatNeverClosesFailsOpen(t *testing.T) {
	setCodexHookDeadline(t, 200*time.Millisecond)
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	stdin, stdinWriter := io.Pipe()
	t.Cleanup(func() { _ = stdinWriter.Close() })

	start := time.Now()
	if _, _, err := executeCLI(t, Deps{In: stdin, ProcessAlive: func(int) bool { return true }}, "hooks", "codex", "stop"); err != nil {
		t.Fatalf("hook must fail open, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("hook waited %v on an open stdin; want it bounded by its 200ms deadline, well under Codex's 5s kill", elapsed)
	}
	if calls.Load() != 0 {
		t.Fatalf("daemon calls = %d, want 0 without a payload", calls.Load())
	}
	failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
	if logErr != nil || !strings.Contains(string(failure), "read stdin") {
		t.Fatalf("timed-out stdin read was not logged: %s %v", failure, logErr)
	}
}

// TestHooks_CodexBusyRetriesStayInsideDeadline runs the real Codex budget: a
// daemon that keeps answering ACTIVITY_PROJECTION_BUSY gets one resend, and
// the busy answer is logged well before Codex's kill. With less time left,
// the hook logs the first busy answer without resending.
func TestHooks_CodexBusyRetriesStayInsideDeadline(t *testing.T) {
	for _, tt := range []struct {
		name      string
		skew      time.Duration
		wantCalls int32
	}{
		{"room for one resend", 0, 2},
		{"no room for a resend", codexHookDeadline - 2*time.Second, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": "ACTIVITY_PROJECTION_BUSY", "message": "try again", "requestId": "busy-request"})
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			start := time.Now()
			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"session_id":"native-1"}`),
				ProcessAlive: func(int) bool { return true },
				Now:          func() time.Time { return time.Now().Add(tt.skew) },
			}, "hooks", "codex", "stop")
			if err != nil {
				t.Fatalf("hook must fail open, got %v", err)
			}
			if elapsed, kill := time.Since(start), time.Duration(codex.HookTimeoutSeconds)*time.Second; elapsed >= kill {
				t.Fatalf("hook ran %v, past Codex's %v kill", elapsed, kill)
			}
			if calls.Load() != tt.wantCalls {
				t.Fatalf("daemon calls = %d, want %d", calls.Load(), tt.wantCalls)
			}
			failure, logErr := os.ReadFile(filepath.Join(cfg.dataDir, "hooks.log"))
			if logErr != nil || !strings.Contains(string(failure), "busy-request") {
				t.Fatalf("busy failure lost its request id: %s %v", failure, logErr)
			}
		})
	}
}

// TestHooks_DeliveryFailureGoesToHooksLog covers the durable failure sink:
// agents swallow hook stderr, so a delivery failure must also land in
// $AO_DATA_DIR/hooks.log — and a delivered hook must not write the file at all.
func TestHooks_DeliveryFailureGoesToHooksLog(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		wantLog bool
		wantIn  []string
	}{
		{
			name:    "daemon error is appended",
			status:  http.StatusInternalServerError,
			body:    `{"error":"internal","code":"BOOM","message":"boom"}`,
			wantLog: true,
			wantIn:  []string{"ao hooks claude-code session-end", "session=ao-7"},
		},
		{
			name:   "successful delivery writes nothing",
			status: http.StatusOK,
			body:   `{"ok":true}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, _ := activityServer(t, tc.status, tc.body)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"reason":"logout"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "claude-code", "session-end")
			if err != nil {
				t.Fatalf("hooks must exit 0, got: %v", err)
			}

			logPath := filepath.Join(cfg.dataDir, "hooks.log")
			data, err := os.ReadFile(logPath)
			if !tc.wantLog {
				if !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("hooks.log should not exist after a delivered hook, got err=%v data=%q", err, data)
				}
				return
			}
			if err != nil {
				t.Fatalf("hooks.log not written: %v", err)
			}
			for _, want := range tc.wantIn {
				if !strings.Contains(string(data), want) {
					t.Errorf("hooks.log missing %q:\n%s", want, data)
				}
			}
		})
	}
}

// TestHooks_HooksLogTruncatesPastCap asserts the size guard: an append against
// a hooks.log already past the cap truncates it first, so a persistently
// failing hook cannot grow the file without bound.
func TestHooks_HooksLogTruncatesPastCap(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t) // no run file written: every delivery fails
	logPath := filepath.Join(cfg.dataDir, "hooks.log")
	if err := os.MkdirAll(cfg.dataDir, 0o750); err != nil {
		t.Fatal(err)
	}
	oversized := strings.Repeat("x", maxHooksLogBytes+1)
	if err := os.WriteFile(logPath, []byte(oversized), 0o600); err != nil {
		t.Fatal(err)
	}

	_, _, err := executeCLI(t, Deps{
		In: strings.NewReader(`{"reason":"logout"}`),
	}, "hooks", "claude-code", "session-end")
	if err != nil {
		t.Fatalf("hooks must exit 0, got: %v", err)
	}

	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) > maxHooksLogBytes {
		t.Fatalf("hooks.log = %d bytes, want truncated below the %d cap", len(data), maxHooksLogBytes)
	}
	if !strings.Contains(string(data), "ao hooks claude-code session-end") {
		t.Errorf("truncated hooks.log missing the new failure line:\n%s", data)
	}
}

func TestHooks_DaemonErrorIsSwallowed(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, _ := activityServer(t, http.StatusInternalServerError,
		`{"error":"internal","code":"BOOM","message":"boom"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"reason":"logout"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "session-end")
	if err != nil {
		t.Fatalf("hooks must exit 0 even on a daemon error, got: %v", err)
	}
	if !strings.Contains(errOut, "ao hooks") {
		t.Errorf("expected the failure surfaced to stderr, got %q", errOut)
	}
}

func TestHooks_CursorBeforeShellDefaultModeReportsBlocked(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_PERMISSION_MODE", "default")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	stdout, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"command":"git status"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cursor", "before-shell-execution")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "blocked" {
		t.Fatalf("state = %q, want blocked", got)
	}
	var out cursorPermissionHookOutput
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout)), &out); err != nil {
		t.Fatalf("decode stdout: %v\nstdout=%q", err, stdout)
	}
	if out.Permission != "ask" {
		t.Fatalf("permission = %q, want ask", out.Permission)
	}
}

func TestHooks_CursorBeforeShellAutoModeReportsActive(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	t.Setenv("AO_PERMISSION_MODE", "auto")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	stdout, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"command":"git status"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cursor", "before-shell-execution")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "active" {
		t.Fatalf("state = %q, want active", got)
	}
	var out cursorPermissionHookOutput
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout)), &out); err != nil {
		t.Fatalf("decode stdout: %v\nstdout=%q", err, stdout)
	}
	if out.Permission != "allow" {
		t.Fatalf("permission = %q, want allow", out.Permission)
	}
}

func TestHooks_CursorAskFailsClosedWhenBlockedActivityWriteFails(t *testing.T) {
	tests := []struct {
		name        string
		status      int
		closeServer bool
	}{
		{name: "daemon 500", status: http.StatusInternalServerError},
		{name: "daemon unreachable", status: http.StatusOK, closeServer: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			t.Setenv("AO_PERMISSION_MODE", "default")
			cfg := setConfigEnv(t)
			srv, _ := activityServer(t, tt.status, `{"ok":false,"code":"WRITE_FAILED","message":"write failed"}`)
			writeRunFileFor(t, cfg, srv)
			if tt.closeServer {
				srv.Close()
			}

			stdout, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"command":"git push"}`),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "cursor", "before-shell-execution")
			if err == nil {
				t.Fatal("permission hook error = nil, want fail-closed error")
			}
			if strings.TrimSpace(stdout) != "" {
				t.Fatalf("permission hook stdout = %q, want no permission response", stdout)
			}
		})
	}
}

func TestHooks_CursorAfterShellExecutionReportsActive(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"command":"git status","output":"ok"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "cursor", "after-shell-execution")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := capturedState(t, capture); got != "active" {
		t.Fatalf("state = %q, want active", got)
	}
}

func TestHooks_CursorTerminalFailureReportsCorrelatedCompletion(t *testing.T) {
	tests := []struct {
		name      string
		payload   string
		wantEvent string
		wantTool  string
	}{
		{
			name:      "shell permission denied",
			payload:   `{"tool_name":"Shell","tool_input":{"command":"git push"},"failure_type":"permission_denied"}`,
			wantEvent: "cursor-shell-terminal-failure",
			wantTool:  "git push",
		},
		{
			name:      "shell error",
			payload:   `{"tool_name":"Shell","tool_input":{"command":"npm test"},"failure_type":"error"}`,
			wantEvent: "cursor-shell-terminal-failure",
			wantTool:  "npm test",
		},
		{
			name:      "shell timeout",
			payload:   `{"tool_name":"Shell","tool_input":{"command":"sleep 60"},"failure_type":"timeout"}`,
			wantEvent: "cursor-shell-terminal-failure",
			wantTool:  "sleep 60",
		},
		{
			name:      "shell interrupt",
			payload:   `{"tool_name":"Shell","tool_input":{"command":"go test ./..."},"is_interrupt":true}`,
			wantEvent: "cursor-shell-terminal-failure",
			wantTool:  "go test ./...",
		},
		{
			name:      "mcp permission denied",
			payload:   `{"tool_name":"MCP:deploy","failure_type":"permission_denied"}`,
			wantEvent: "cursor-mcp-terminal-failure",
			wantTool:  "deploy",
		},
		{
			name:      "mcp error",
			payload:   `{"tool_name":"MCP:search","failure_type":"error"}`,
			wantEvent: "cursor-mcp-terminal-failure",
			wantTool:  "search",
		},
		{
			name:      "mcp timeout",
			payload:   `{"tool_name":"MCP:deploy","tool_input":{"environment":"prod"},"failure_type":"timeout"}`,
			wantEvent: "cursor-mcp-terminal-failure",
			wantTool:  "deploy",
		},
		{
			name:      "mcp interrupt",
			payload:   `{"tool_name":"MCP:fetch","is_interrupt":true}`,
			wantEvent: "cursor-mcp-terminal-failure",
			wantTool:  "fetch",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{
				In:           strings.NewReader(tt.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "cursor", "post-tool-use-failure")
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			var req struct {
				State    string `json:"state"`
				Event    string `json:"event"`
				ToolName string `json:"toolName"`
			}
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			if req.State != "active" || req.Event != tt.wantEvent || req.ToolName != tt.wantTool {
				t.Fatalf("terminal-failure activity = %+v, want state=active event=%q toolName=%q", req, tt.wantEvent, tt.wantTool)
			}
		})
	}
}

func TestHooks_DaemonNotRunningStaysOutOfStderr(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, cfg testConfig)
		alive func(int) bool
	}{
		{
			name: "stale run-file",
			setup: func(t *testing.T, cfg testConfig) {
				if err := runfile.Write(cfg.runFile, runfile.Info{
					PID: 999999, Port: 3001, StartedAt: time.Unix(100, 0).UTC(),
				}); err != nil {
					t.Fatalf("write run-file: %v", err)
				}
			},
			alive: func(int) bool { return false },
		},
		{
			name:  "no run-file",
			setup: func(t *testing.T, cfg testConfig) {},
			alive: func(int) bool { return true },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			cfg := setConfigEnv(t)
			tc.setup(t, cfg)

			_, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(`{"reason":"logout"}`),
				ProcessAlive: tc.alive,
			}, "hooks", "claude-code", "session-end")
			if err != nil {
				t.Fatalf("hooks must exit 0 when the daemon is down, got: %v", err)
			}
			if errOut != "" {
				t.Errorf("daemon-down must not reach the agent's stderr, got %q", errOut)
			}

			logged, err := os.ReadFile(filepath.Join(cfg.dataDir, hooksLogName))
			if err != nil {
				t.Fatalf("daemon-down must still be recorded in hooks.log: %v", err)
			}
			if !strings.Contains(string(logged), "daemon is not running") {
				t.Errorf("hooks.log missing the daemon-down notice, got %q", logged)
			}
		})
	}
}

func TestHooks_ReviewerPermissionRequestAnswersInsteadOfBlocking(t *testing.T) {
	// Claude Code ≥ 2.1.257 prompts on Bash commands its analyzer cannot verify
	// even when an allow rule matches (#4810). A headless reviewer has nobody to
	// answer, so the hook decides: the exact submit shapes are allowed, anything
	// else is denied, and no blocked activity is reported either way.
	// The shell literal, JSON-escaped for the hook payload; `it'\''s` is the
	// printf fallback's shell-escaped single quote. Heredoc bodies carry quotes,
	// $(...), and backticks verbatim because the quoted delimiter disables
	// expansion.
	const submitJSON = `'{ \"reviews\": [ { \"runId\": \"run-1\", \"verdict\": \"approved\", \"body\": \"it'\\''s fine\" } ] }'`
	cases := []struct {
		name    string
		payload string
		want    string
	}{
		{"ao review submit pipe", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' ` + submitJSON + ` | ao review submit --session worker-7 --reviews -"}}`, "deny"},
		{"gh api review post", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' '{ \"event\": \"COMMENT\", \"body\": \"ok\" }' | gh api --method POST repos/acme/app/pulls/12/reviews --input - --jq '.id'"}}`, "allow"},
		{"other worker session", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' '{}' | ao review submit --session worker-9 --run run-1 --verdict approved --body -"}}`, "deny"},
		{"unset worker session id", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' '{}' | ao review submit --session worker-7 --run run-1 --verdict approved --body -"}}`, "deny"},
		{"command substitution in operand", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' '{}'$(id) | ao review submit --session worker-7 --run run-1 --verdict approved --body -"}}`, "deny"},
		{"single-run body pipe", `{"tool_name":"Bash","tool_input":{"command":"printf '%s' 'it'\\''s fine' | ao review submit --session worker-7 --run run-1 --verdict approved --review-id 42 --body -"}}`, "allow"},
		{"gh api review heredoc", `{"tool_name":"Bash","tool_input":{"command":"gh api --method POST repos/acme/app/pulls/12/reviews --input - --jq '.id' <<'AO_REVIEW_EOF'\n{\n  \"event\": \"COMMENT\",\n  \"body\": \"it's $(fine) ` + "`ok`" + `\"\n}\nAO_REVIEW_EOF"}}`, "allow"},
		{"single-run body heredoc", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict changes_requested --review-id 42 --body - <<'AO_REVIEW_EOF'\n## Review\nThe worker's nil check doesn't run.\nAO_REVIEW_EOF\n"}}`, "allow"},
		{"single-run heredoc without review id", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nLooks good.\nAO_REVIEW_EOF"}}`, "allow"},
		{"batch heredoc", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --reviews - <<'AO_REVIEW_EOF'\n{ \"reviews\": [] }\nAO_REVIEW_EOF"}}`, "deny"},
		{"heredoc for other worker session", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-9 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF"}}`, "deny"},
		{"heredoc body ends early then runs a command", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF\ntouch /tmp/pwned\nAO_REVIEW_EOF"}}`, "deny"},
		{"heredoc with command after terminator", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF\ntouch /tmp/pwned"}}`, "deny"},
		{"unquoted heredoc delimiter", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<AO_REVIEW_EOF\n$(id)\nAO_REVIEW_EOF"}}`, "deny"},
		{"other heredoc delimiter", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<'EOF'\nok\nEOF"}}`, "deny"},
		{"indented heredoc terminator", `{"tool_name":"Bash","tool_input":{"command":"ao review submit --session worker-7 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nok\n    AO_REVIEW_EOF"}}`, "deny"},
		{"heredoc into a file", `{"tool_name":"Bash","tool_input":{"command":"cat > /tmp/r.json <<'AO_REVIEW_EOF'\n{}\nAO_REVIEW_EOF\nao review submit --session worker-7 --reviews - < /tmp/r.json"}}`, "deny"},
		{"env inspection", `{"tool_name":"Bash","tool_input":{"command":"pip3 show pkg | sed -n 1p; cat \"$(pip3 show pkg)\" || python3 -c \"print(1)\""}}`, "deny"},
		{"non-bash tool", `{"tool_name":"Read","tool_input":{"file_path":"/etc/passwd"}}`, "deny"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_REVIEW_SESSION_ID", "review-7")
			t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "worker-7")
			if tc.name == "unset worker session id" {
				t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "")
			}
			t.Setenv("AO_REVIEW_HARNESS", "claude-code")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(tc.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", "claude-code", "permission-request")
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if capture.hits != 0 {
				t.Fatalf("reviewer permission-request reported activity; body=%s", capture.body)
			}
			var res claudePermissionHookOutput
			if err := json.Unmarshal([]byte(out), &res); err != nil {
				t.Fatalf("decode hook output: %v\nout=%s", err, out)
			}
			if res.HookSpecificOutput.HookEventName != "PermissionRequest" {
				t.Fatalf("hookEventName = %q", res.HookSpecificOutput.HookEventName)
			}
			if got := res.HookSpecificOutput.Decision.Behavior; got != tc.want {
				t.Fatalf("behavior = %q, want %q\nout=%s", got, tc.want, out)
			}
			if tc.want == "deny" && res.HookSpecificOutput.Decision.Message == "" {
				t.Fatalf("deny carried no message: %s", out)
			}
		})
	}
}

func TestHooksSessionDeliveryPreservesCoordinationOrigin(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessMiniMaxCode} {
		t.Run(string(harness), func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-worker")
			t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			payload, _ := json.Marshal(map[string]string{"session_id": "native-1", "prompt": domain.WrapSessionDelivery("session-send:1", "orchestrator direction")})
			_, _, err := executeCLI(t, Deps{In: strings.NewReader(string(payload)), ProcessAlive: func(int) bool { return true }}, "hooks", string(harness), "user-prompt-submit")
			if err != nil {
				t.Fatal(err)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if req.ConversationCheckpointOrigin != "coordination" || req.CoordinationID != "session-send:1" || req.LatestUserPrompt != "" {
				t.Fatalf("hook facts=%+v", req)
			}
		})
	}
}

func TestClaudeHookDeniesFirstArtifactUseOnly(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_DATA_DIR", t.TempDir())
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	run := func(agent, event, tool string) string {
		t.Helper()
		stdout, _, err := executeCLI(t, Deps{
			In:           strings.NewReader(`{"session_id":"native","tool_name":"` + tool + `","tool_use_id":"tu-1"}`),
			ProcessAlive: func(int) bool { return true },
		}, "hooks", agent, event)
		if err != nil {
			t.Fatal(err)
		}
		return stdout
	}

	if out := run("claude-code", "pre-tool-use", "Bash"); out != "" {
		t.Fatalf("non-Artifact tool produced output: %q", out)
	}
	if out := run("codex", "pre-tool-use", "Artifact"); out != "" {
		t.Fatalf("non-Claude harness produced output: %q", out)
	}
	if out := run("claude-code", "post-tool-use", "Artifact"); out != "" {
		t.Fatalf("post-tool-use produced output: %q", out)
	}

	hits := capture.hits
	var got claudePreToolUseDenyOutput
	if err := json.Unmarshal([]byte(run("claude-code", "pre-tool-use", "Artifact")), &got); err != nil {
		t.Fatal(err)
	}
	if got.HookSpecificOutput.HookEventName != "PreToolUse" ||
		got.HookSpecificOutput.PermissionDecision != "deny" ||
		!strings.Contains(got.HookSpecificOutput.PermissionDecisionReason, "html_render") ||
		!strings.Contains(got.HookSpecificOutput.PermissionDecisionReason, "call Artifact again") ||
		strings.Contains(got.HookSpecificOutput.PermissionDecisionReason, "ao report") {
		t.Fatalf("unexpected decision: %+v", got)
	}
	if capture.hits != hits+1 {
		t.Fatalf("activity still reports on a denied Artifact: %d hits", capture.hits-hits)
	}
	if out := run("claude-code", "pre-tool-use", "Artifact"); out != "" {
		t.Fatalf("second Artifact use was blocked: %q", out)
	}
}

func TestClaudeHookArtifactNudgeFailsOpen(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	setConfigEnv(t)
	t.Setenv("AO_DATA_DIR", "")
	// No daemon run file and no data dir: the hook must still exit cleanly with no decision.
	stdout, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(`{"tool_name":"Artifact"}`),
		ProcessAlive: func(int) bool { return true },
	}, "hooks", "claude-code", "pre-tool-use")
	if err != nil || stdout != "" {
		t.Fatalf("stdout=%q err=%v", stdout, err)
	}
}

// Claude Code's built-in computer use tells the user to grant "the Claude
// desktop app"; inside AO macOS checks Orchestrator. The hook answers that
// refusal with a notice for the user and corrected guidance for the model,
// and stays silent for every other tool result.
func TestClaudeHookAnswersComputerUsePermissionRefusal(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv(envDesktopApp, "1")
	cfg := setConfigEnv(t)
	srv, _ := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	run := func(agent, event string, payload map[string]any) string {
		t.Helper()
		body, _ := json.Marshal(payload)
		stdout, _, err := executeCLI(t, Deps{In: strings.NewReader(string(body)), ProcessAlive: func(int) bool { return true }}, "hooks", agent, event)
		if err != nil {
			t.Fatal(err)
		}
		return stdout
	}
	refused := map[string]any{
		"session_id": "native",
		"tool_name":  "mcp__computer-use__request_access",
		"tool_response": []map[string]string{{"type": "text", "text": "The user saw the permission prompt but macOS Accessibility permission(s) are still not granted. " +
			"Do not retry in this turn. Let the user know these permissions need to be granted in the Claude desktop app."}},
	}

	for _, event := range []string{"post-tool-use", "post-tool-use-failure"} {
		var got claudePostToolUseOutput
		if err := json.Unmarshal([]byte(run("claude-code", event, refused)), &got); err != nil {
			t.Fatalf("%s: %v", event, err)
		}
		wantEvent := map[string]string{"post-tool-use": "PostToolUse", "post-tool-use-failure": "PostToolUseFailure"}[event]
		if got.HookSpecificOutput.HookEventName != wantEvent ||
			!strings.Contains(got.SystemMessage, "Settings > Computer use agents > Native computer use > Grant macOS permissions to Orchestrator") ||
			!strings.Contains(got.HookSpecificOutput.AdditionalContext, "Ignore the advice to grant Claude") ||
			!strings.Contains(got.HookSpecificOutput.AdditionalContext, "restart") {
			t.Fatalf("%s: unexpected output %+v", event, got)
		}
	}

	failure := map[string]any{"session_id": "native", "tool_name": "mcp__computer-use__screenshot", "error": "Screen Recording permission(s) are still not granted"}
	if out := run("claude-code", "post-tool-use-failure", failure); !strings.Contains(out, "Grant macOS permissions to Orchestrator") {
		t.Fatalf("refusal in error field not answered: %q", out)
	}

	granted := map[string]any{"session_id": "native", "tool_name": "mcp__computer-use__screenshot", "tool_response": "ok"}
	otherTool := map[string]any{"session_id": "native", "tool_name": "Bash", "tool_response": "permission not granted"}
	// The user declining one app is not a macOS refusal: Claude's own
	// explanation stands.
	appDeclined := map[string]any{"session_id": "native", "tool_name": "mcp__computer-use__request_access", "tool_response": "Access to Safari was not granted."}
	onScreenText := map[string]any{"session_id": "native", "tool_name": "mcp__computer-use__screenshot", "tool_response": "Window text: permission not granted"}
	for name, tc := range map[string]struct {
		agent, event string
		payload      map[string]any
	}{
		"granted result":   {"claude-code", "post-tool-use", granted},
		"other tool":       {"claude-code", "post-tool-use", otherTool},
		"pre-tool-use":     {"claude-code", "pre-tool-use", refused},
		"non-Claude agent": {"codex", "post-tool-use", refused},
		"app declined":     {"claude-code", "post-tool-use", appDeclined},
		"on-screen text":   {"claude-code", "post-tool-use", onScreenText},
	} {
		if out := run(tc.agent, tc.event, tc.payload); out != "" {
			t.Fatalf("%s produced output: %q", name, out)
		}
	}

	// A daemon started from a terminal: macOS checks that terminal, so
	// Claude's own advice is left alone.
	t.Setenv(envDesktopApp, "")
	if out := run("claude-code", "post-tool-use", refused); out != "" {
		t.Fatalf("CLI-started daemon produced output: %q", out)
	}
}

func TestHooksDroidTaskChildEventsKeepRootResumeIDAndActivity(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-7")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	// run reports whether the hook posted, and what.
	run := func(event, payload string) (setActivityAPIRequest, bool) {
		t.Helper()
		capture.body = ""
		hits := capture.hits
		if _, _, err := executeCLI(t, Deps{In: strings.NewReader(payload), ProcessAlive: func(int) bool { return true }}, "hooks", "droid", event); err != nil {
			t.Fatal(err)
		}
		if capture.hits == hits {
			return setActivityAPIRequest{}, false
		}
		var req setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
			t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
		}
		return req, true
	}

	if req, _ := run("session-start", `{"session_id":"droid-root","hook_event_name":"SessionStart","source":"startup"}`); req.AgentSessionID != "droid-root" {
		t.Fatalf("root start reported native ID %q, want droid-root", req.AgentSessionID)
	}
	// The Task child's start names its parent; nothing about it is reported.
	if req, posted := run("session-start", `{"session_id":"droid-child","calling_session_id":"droid-root","hook_event_name":"SessionStart","source":"startup"}`); posted {
		t.Fatalf("Task child start posted %+v, want nothing", req)
	}
	// Its later hooks carry no parent field, only the child's own ID.
	for _, child := range []struct{ event, payload string }{
		{"stop", `{"session_id":"droid-child","hook_event_name":"Stop"}`},
		{"notification", `{"session_id":"droid-child","hook_event_name":"Notification","message":"needs input"}`},
		{"session-end", `{"session_id":"droid-child","hook_event_name":"SessionEnd","reason":"other"}`},
	} {
		if req, posted := run(child.event, child.payload); posted {
			t.Fatalf("Task child %s posted %+v, want nothing", child.event, req)
		}
	}
	// The root's own events still report, with the root's ID.
	if req, posted := run("stop", `{"session_id":"droid-root","hook_event_name":"Stop"}`); !posted || req.AgentSessionID != "droid-root" || req.State != "idle" {
		t.Fatalf("root stop = %+v posted=%v, want idle with droid-root", req, posted)
	}
	// A real root restart (no parent link) still replaces the ID.
	if req, _ := run("session-start", `{"session_id":"droid-root-2","hook_event_name":"SessionStart","source":"startup"}`); req.AgentSessionID != "droid-root-2" {
		t.Fatalf("root restart reported native ID %q, want droid-root-2", req.AgentSessionID)
	}
}

func TestDroidTaskChildRecordIsScopedToItsAOSession(t *testing.T) {
	t.Setenv("AO_DATA_DIR", t.TempDir())
	for _, step := range []struct {
		name, agent, aoSession, payload, wantID string
		wantDropped                             bool
	}{
		{"child start", "droid", "ao-7", `{"session_id":"child","calling_session_id":"root"}`, "", true},
		{"recorded child's later event", "droid", "ao-7", `{"session_id":"child"}`, "", true},
		{"another AO session", "droid", "ao-8", `{"session_id":"child"}`, "child", false},
		{"blank parent field", "droid", "ao-7", `{"session_id":"root","calling_session_id":"  "}`, "root", false},
		{"other harness", "codex", "ao-7", `{"session_id":"child"}`, "child", false},
	} {
		id, dropped := hookSessionIdentity(step.agent, step.aoSession, []byte(step.payload))
		if id != step.wantID || dropped != step.wantDropped {
			t.Fatalf("%s = (%q, %v), want (%q, %v)", step.name, id, dropped, step.wantID, step.wantDropped)
		}
	}
}
