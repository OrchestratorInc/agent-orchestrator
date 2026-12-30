package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// sendServer wires an httptest server expecting POST /api/v1/sessions/{id}/send
// and captures the request body and path the CLI hit.
type sendCapture struct {
	body string
	path string
}

// writeRunFileFor points the CLI's run-file at srv so postJSON dials the test
// server. It mirrors the run-file convention the other CLI tests use.
func writeRunFileFor(t *testing.T, cfg testConfig, srv *httptest.Server) {
	t.Helper()
	if err := runfile.Write(cfg.runFile, runfile.Info{
		PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(),
	}); err != nil {
		t.Fatalf("write run-file: %v", err)
	}
}

func sendServer(t *testing.T, status int, respBody string) (*httptest.Server, *sendCapture) {
	t.Helper()
	capture := &sendCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/api/v1/sessions/") || !strings.HasSuffix(r.URL.Path, "/send") {
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		capture.body = string(body)
		capture.path = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, respBody)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

func TestSend_Success(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusOK,
		`{"ok":true,"sessionId":"demo-1","message":"hello agent"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "hello agent")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/demo-1/send" {
		t.Errorf("path = %q, want /api/v1/sessions/demo-1/send", capture.path)
	}
	var req struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.Message != "[via ao send] hello agent" {
		t.Errorf("captured message = %q, want %q", req.Message, "[via ao send] hello agent")
	}
	if want := "Orchestrator accepted the message for demo-1; delivery to the agent is not confirmed.\n"; out != want {
		t.Errorf("output = %q, want %q", out, want)
	}
}

func TestSend_ReportsTheDaemonsDeliveryState(t *testing.T) {
	for _, tc := range []struct {
		delivery string
		want     string
	}{
		{`"delivery":"seen_active"`, "Orchestrator delivered the message to demo-1, and the agent was seen taking it up.\n"},
		{`"delivery":"dispatched"`, "Orchestrator started a new turn in demo-1 with the message; the agent has not been seen taking it up yet.\n"},
		{`"delivery":"queued"`, "Orchestrator queued the message for demo-1; delivery to the agent is not confirmed.\n"},
		{`"delivery":"accepted"`, "Orchestrator accepted the message for demo-1; delivery to the agent is not confirmed.\n"},
		// An older daemon reports no state: only acceptance is known.
		{`"message":"hi"`, "Orchestrator accepted the message for demo-1; delivery to the agent is not confirmed.\n"},
		{`"delivery":"something-new"`, "Orchestrator accepted the message for demo-1; delivery to the agent is not confirmed.\n"},
	} {
		t.Run(tc.delivery, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			clearCallerEnv(t)
			cfg := setConfigEnv(t)
			srv, _ := sendServer(t, http.StatusOK, `{"ok":true,"sessionId":"demo-1",`+tc.delivery+`}`)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "send", "demo-1", "hi")
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if out != tc.want {
				t.Errorf("output = %q, want %q", out, tc.want)
			}
		})
	}
}

func TestSend_CutReceiptIsNotAFailedSend(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "500")
		_, _ = io.WriteString(w, `{"ok":true,`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "send", "demo-1", "hi")
	if err != nil {
		t.Fatalf("send failed after the daemon took the message: %v\nstderr=%s", err, errOut)
	}
	if want := "Orchestrator accepted the message for demo-1; delivery to the agent is not confirmed.\n"; out != want {
		t.Errorf("output = %q, want %q", out, want)
	}
}

func TestSend_JSONCarriesTheDeliveryState(t *testing.T) {
	for _, tc := range []struct {
		response string
		want     any
	}{
		{`,"delivery":"queued"`, "queued"},
		// A state this CLI does not know is reported as accepted, as the plain line does.
		{`,"delivery":"something-new"`, "accepted"},
		// An older daemon reports none, and the field stays absent.
		{``, nil},
	} {
		t.Run(tc.response, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			clearCallerEnv(t)
			cfg := setConfigEnv(t)
			srv, _ := sendServer(t, http.StatusOK, `{"ok":true,"sessionId":"demo-1","url":"https://orchestrator.inc/open/session/p/demo-1","message":"hi"`+tc.response+`}`)
			writeRunFileFor(t, cfg, srv)

			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "send", "demo-1", "hi", "--json")
			var got map[string]any
			if err != nil || json.Unmarshal([]byte(out), &got) != nil || got["deliveryState"] != tc.want || got["sessionId"] != "demo-1" ||
				got["url"] != "https://orchestrator.inc/open/session/p/demo-1" {
				t.Fatalf("send --json = %q (%v), want one object with deliveryState %v", out, err, tc.want)
			}
		})
	}
}

func TestSend_PositionalSessionAndMessage(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"quoted message", []string{"send", "demo-1", "hello  agent"}, "[via ao send] hello  agent"},
		{"--session with a message argument", []string{"send", "--session", "demo-1", "hello agent"}, "[via ao send] hello agent"},
		{"message with flag-like text", []string{"send", "demo-1", "document the --steer flag"}, "[via ao send] document the --steer flag"},
		{"-- before a message that starts with a dash", []string{"send", "demo-1", "--", "--steer is broken"}, "[via ao send] --steer is broken"},
		{"session argument with --message", []string{"send", "demo-1", "--message", "hello agent"}, "[via ao send] hello agent"},
		{"--timeout without --wait", []string{"send", "demo-1", "hello agent", "--timeout", "1s"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			clearCallerEnv(t)
			cfg := setConfigEnv(t)
			srv, capture := sendServer(t, http.StatusOK, `{"ok":true,"sessionId":"demo-1","message":"hello agent"}`)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if tc.want == "" {
				// --timeout without --wait stays a usage error in the positional form.
				if ExitCode(err) != 2 || capture.path != "" {
					t.Fatalf("err = %v exit = %d path = %q, want usage error and no request", err, ExitCode(err), capture.path)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if capture.path != "/api/v1/sessions/demo-1/send" {
				t.Errorf("path = %q, want /api/v1/sessions/demo-1/send", capture.path)
			}
			var req struct {
				Message string `json:"message"`
			}
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
			}
			if req.Message != tc.want {
				t.Errorf("message = %q, want %q", req.Message, tc.want)
			}
			if !strings.Contains(out, "accepted the message for demo-1; delivery to the agent is not confirmed") {
				t.Errorf("output = %q", out)
			}
		})
	}
}

func TestSend_PositionalUsageErrors(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"session twice", []string{"send", "demo-1", "hi", "--session", "demo-2"}, "either as an argument or with --session"},
		{"message twice", []string{"send", "demo-1", "hi", "--message", "other"}, "either as an argument or with --message"},
		{"--session and --message with a message argument", []string{"send", "--session", "demo-1", "--message", "a", "b"}, "either as an argument or with --message"},
		{"unquoted words", []string{"send", "demo-1", "hello", "agent"}, `quote the message: ao send demo-1 "<message>"`},
		{"two unquoted words with --session", []string{"send", "--session", "demo-1", "hello", "agent"}, `quote the message: ao send --session demo-1 "<message>"`},
		{"three unquoted words with --session", []string{"send", "--session", "demo-1", "hello", "there", "agent"}, `quote the message: ao send --session demo-1 "<message>"`},
		// Unquoted flag-like words are parsed as flags; the leftover words must
		// still be refused, not sent with the flag applied and the word dropped.
		{"unquoted --steer in the message", []string{"send", "demo-1", "please", "document", "the", "--steer", "flag"}, "quote the message"},
		{"unquoted --wait in the message", []string{"send", "demo-1", "explain", "what", "--wait", "does"}, "quote the message"},
		{"session without message", []string{"send", "demo-1"}, "--message is required"},
		{"blank session argument", []string{"send", " ", "hi"}, "--session is required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, capture := sendServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if ExitCode(err) != 2 || !strings.Contains(fmt.Sprint(err), tc.want) {
				t.Fatalf("err = %v exit = %d, want exit 2 mentioning %q", err, ExitCode(err), tc.want)
			}
			if capture.path != "" || out != "" {
				t.Errorf("a usage error sent %q and printed %q, want neither", capture.path, out)
			}
		})
	}
}

func TestSend_SaysAMessageToASleepingAgentIsQueued(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, _ := sendServer(t, http.StatusOK,
		`{"ok":true,"sessionId":"agent-orchestrator-2","message":"hello","delivery":"queued","status":"queued; waking the agent"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "agent-orchestrator-2", "--message", "hello")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "queued the message for agent-orchestrator-2 and is waking its agent") {
		t.Fatalf("stdout = %q, want the waking line", out)
	}
}

func TestSend_SteerActiveTurnUsesProviderSteeringWithoutQueueing(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "source-2")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	var paths, bodies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		paths = append(paths, r.URL.Path)
		raw, _ := io.ReadAll(r.Body)
		bodies = append(bodies, string(raw))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"outcome":"steered","providerTurnId":"provider-turn-1","activityId":"activity-1"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "correct course")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if len(paths) != 1 || paths[0] != "/api/v1/sessions/demo-1/conversation/steer-or-send" {
		t.Fatalf("paths = %v, want one atomic steer-or-send request", paths)
	}
	var req conversationMessageAPIRequest
	if err := json.Unmarshal([]byte(bodies[0]), &req); err != nil {
		t.Fatal(err)
	}
	if req.Text != "[from source-2] correct course" || req.ClientMessageID == "" || req.SenderSessionID != "source-2" {
		t.Errorf("request = %+v", req)
	}
	if !strings.Contains(out, "accepted by provider") || !strings.Contains(out, "action is not confirmed") {
		t.Errorf("output = %q", out)
	}
}

func TestSend_SteerIdleStartsOneNormalChatTurn(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	var paths, ids []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		paths = append(paths, r.URL.Path)
		var req struct {
			Text string `json:"text"`
			ID   string `json:"clientMessageId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		ids = append(ids, req.ID)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"outcome":"sent","turnId":"turn-2","state":"running","duplicate":false}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "next work")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	wantPaths := []string{
		"/api/v1/sessions/demo-1/conversation/steer-or-send",
	}
	if strings.Join(paths, ",") != strings.Join(wantPaths, ",") {
		t.Fatalf("paths = %v, want %v", paths, wantPaths)
	}
	if len(ids) != 1 || ids[0] == "" {
		t.Fatalf("delivery ids = %v, want one stable non-empty id", ids)
	}
	if !strings.Contains(out, "normal Chat turn in running state") || !strings.Contains(out, "not confirmed") {
		t.Errorf("output = %q", out)
	}
	if strings.Contains(out, "Orchestrator accepted") {
		t.Errorf("steering printed the plain send line too: %q", out)
	}
}

func TestSend_SteerStateChangeRaceUsesOneAtomicRequest(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		paths = append(paths, r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"outcome":"steered","providerTurnId":"provider-running"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "race correction")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	wantPaths := []string{
		"/api/v1/sessions/demo-1/conversation/steer-or-send",
	}
	if strings.Join(paths, ",") != strings.Join(wantPaths, ",") {
		t.Fatalf("paths = %v, want %v", paths, wantPaths)
	}
	if !strings.Contains(out, "accepted by provider for active turn provider-running") {
		t.Fatalf("output = %q", out)
	}
}

func TestSend_SteerFailureDoesNotSilentlyQueue(t *testing.T) {
	tests := []struct {
		name   string
		status int
		code   string
	}{
		{name: "unsupported", status: http.StatusConflict, code: "CHAT_STEER_UNSUPPORTED"},
		{name: "provider failure", status: http.StatusBadGateway, code: "CHAT_PROVIDER_FAILED"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var calls int
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasPrefix(r.URL.Path, "/internal/") {
					w.WriteHeader(http.StatusNoContent)
					return
				}
				calls++
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tt.status)
				_, _ = fmt.Fprintf(w, `{"error":"failure","code":%q,"message":"steer failed"}`, tt.code)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"send", "--session", "demo-1", "--steer", "--message", "correction")
			if err == nil || !strings.Contains(err.Error(), tt.code) {
				t.Fatalf("err = %v, want %s", err, tt.code)
			}
			if calls != 1 {
				t.Fatalf("calls = %d, failed steer must not queue", calls)
			}
		})
	}
}

func TestSend_SteerUncertainExposesHandleForRecovery(t *testing.T) {
	cfg := setConfigEnv(t)
	var req conversationMessageAPIRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"error":"conflict","code":"CHAT_STEER_UNCERTAIN","message":"delivery uncertain"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "correction")
	if err == nil || !strings.Contains(err.Error(), "CHAT_STEER_UNCERTAIN") {
		t.Fatalf("err = %v, want uncertain steering error", err)
	}
	if req.ClientMessageID == "" {
		t.Fatal("clientMessageId is empty")
	}
	wantRecovery := "--steer --recover-only --client-message-id " + req.ClientMessageID
	if !strings.Contains(err.Error(), wantRecovery) {
		t.Fatalf("err = %q, want recovery command containing %q", err, wantRecovery)
	}
}

func TestSend_SteerTransportFailureExposesRetryHandle(t *testing.T) {
	cfg := setConfigEnv(t)
	captured := make(chan conversationMessageAPIRequest, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var req conversationMessageAPIRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		captured <- req
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Errorf("hijack response: %v", err)
			return
		}
		_ = conn.Close()
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "correction")
	req := <-captured
	if err == nil || req.ClientMessageID == "" {
		t.Fatalf("err = %v clientMessageId = %q", err, req.ClientMessageID)
	}
	if !strings.Contains(err.Error(), "outcome is unknown") ||
		!strings.Contains(err.Error(), "--client-message-id "+req.ClientMessageID) {
		t.Fatalf("err = %q, want safe retry handle %q", err, req.ClientMessageID)
	}
}

func TestSend_SteerMalformedSuccessExposesRetryHandle(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{name: "missing body"},
		{name: "truncated body", body: `{"outcome":"steered"`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var req conversationMessageAPIRequest
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasPrefix(r.URL.Path, "/internal/") {
					w.WriteHeader(http.StatusNoContent)
					return
				}
				_ = json.NewDecoder(r.Body).Decode(&req)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusAccepted)
				_, _ = io.WriteString(w, tt.body)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"send", "--session", "demo-1", "--steer", "--message", "correction")
			if err == nil || req.ClientMessageID == "" {
				t.Fatalf("err = %v clientMessageId = %q", err, req.ClientMessageID)
			}
			if !strings.Contains(err.Error(), "outcome is unknown") ||
				!strings.Contains(err.Error(), "--client-message-id "+req.ClientMessageID) {
				t.Fatalf("err = %q, want safe retry handle %q", err, req.ClientMessageID)
			}
		})
	}
}

func TestSend_SteerServerFailureExposesRetryHandle(t *testing.T) {
	cfg := setConfigEnv(t)
	var req conversationMessageAPIRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `{"error":"internal","code":"INTERNAL","message":"server failed"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--message", "correction")
	if err == nil || req.ClientMessageID == "" {
		t.Fatalf("err = %v clientMessageId = %q", err, req.ClientMessageID)
	}
	if !strings.Contains(err.Error(), "outcome is unknown") ||
		!strings.Contains(err.Error(), "--client-message-id "+req.ClientMessageID) {
		t.Fatalf("err = %q, want safe retry handle %q", err, req.ClientMessageID)
	}
}

func TestSend_SteerRecoverOnlyReusesHandleWithoutMessage(t *testing.T) {
	cfg := setConfigEnv(t)
	var req conversationMessageAPIRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"outcome":"steered","providerTurnId":"provider-turn-1"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--recover-only", "--client-message-id", "steer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if req.ClientMessageID != "steer-1" || !req.RecoverOnly || req.Text != "" {
		t.Fatalf("request = %+v, want recover-only request with original handle and no message", req)
	}
	if !strings.Contains(out, "Recovered steering receipt") || !strings.Contains(out, "steer-1") {
		t.Fatalf("output = %q", out)
	}
}

func TestSend_SteerRecoverOnlyRequiresHandle(t *testing.T) {
	_, _, err := executeCLI(t, Deps{},
		"send", "--session", "demo-1", "--steer", "--recover-only")
	var usage usageError
	if !errors.As(err, &usage) || !strings.Contains(err.Error(), "--client-message-id") {
		t.Fatalf("err = %v, want client message id usage error", err)
	}
}

func TestSend_SteerRecoverOnlyNeverFallsBackToNewMessage(t *testing.T) {
	cfg := setConfigEnv(t)
	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		calls++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"error":"conflict","code":"CHAT_NO_ACTIVE_TURN","message":"idle"}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"send", "--session", "demo-1", "--steer", "--recover-only", "--client-message-id", "steer-1")
	if err == nil || !strings.Contains(err.Error(), "CHAT_NO_ACTIVE_TURN") {
		t.Fatalf("err = %v, want recovered no-active-turn result", err)
	}
	if calls != 1 {
		t.Fatalf("calls = %d, recovery must never start a new delivery", calls)
	}
}

func TestSend_PrefixesMessageWithSenderSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusOK,
		`{"ok":true,"sessionId":"demo-1","message":"hi"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "  hi  ")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	want := "[from aa-47]   hi  "
	if req.Message != want {
		t.Errorf("captured message = %q, want %q", req.Message, want)
	}
}

func TestSend_BlankSenderSessionIDIsAnUnknownCaller(t *testing.T) {
	t.Setenv("AO_SESSION_ID", " \t ")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusOK,
		`{"ok":true,"sessionId":"demo-1","message":"hello agent"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "hello agent")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.Message != "[via ao send] hello agent" {
		t.Errorf("captured message = %q, want %q", req.Message, "[via ao send] hello agent")
	}
}

func TestSend_PreservesMessageWhitespace(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusOK, `{"ok":true,"sessionId":"demo-1","message":"hi"}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "  hi  ")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var req struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v\nbody=%s", err, capture.body)
	}
	if req.Message != "[via ao send]   hi  " {
		t.Errorf("server received %q, want preserved whitespace", req.Message)
	}
}

func TestSend_EmptyMessageIsUsageError(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{}, "send", "--session", "demo-1", "--message", "   ")
	if err == nil {
		t.Fatal("expected usage error for empty message")
	}
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2", got)
	}
	if !strings.Contains(err.Error(), "--message is required") {
		t.Fatalf("error missing usage message: %v", err)
	}
}

func TestSend_MissingSessionIsUsageError(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{}, "send", "--message", "hi")
	if err == nil {
		t.Fatal("expected usage error for missing --session")
	}
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2", got)
	}
}

func TestSend_ServerBadRequestExits1(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sendServer(t, http.StatusBadRequest,
		`{"error":"bad_request","code":"MESSAGE_REQUIRED","message":"Message is required"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "hi")
	if err == nil {
		t.Fatal("expected runtime error from 400")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
	if out != "" {
		t.Errorf("a refused send printed %q, want nothing on stdout", out)
	}
	if !strings.Contains(err.Error(), "MESSAGE_REQUIRED") && !strings.Contains(errOut, "MESSAGE_REQUIRED") {
		t.Fatalf("error did not surface the server error envelope: %v\nstderr=%s", err, errOut)
	}
}

func TestSend_ServerNotFoundExits1(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sendServer(t, http.StatusNotFound,
		`{"error":"not_found","code":"SESSION_NOT_FOUND","message":"Unknown session"}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "missing", "--message", "hi")
	if err == nil {
		t.Fatal("expected runtime error from 404")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
}

func TestSend_ServerInternalErrorExits1(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sendServer(t, http.StatusInternalServerError,
		`{"error":"internal","code":"SESSION_OPERATION_FAILED","message":"Session operation failed"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "hi")
	if err == nil {
		t.Fatal("expected runtime error from 500")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
	// Regression guard: a future change that swallows the API envelope and
	// prints only "daemon returned HTTP 500" would silently hide what the
	// daemon was trying to tell the operator.
	if !strings.Contains(err.Error(), "SESSION_OPERATION_FAILED") && !strings.Contains(errOut, "SESSION_OPERATION_FAILED") {
		t.Fatalf("error did not surface the server error envelope: %v\nstderr=%s", err, errOut)
	}
}

func TestSend_DaemonNotRunningExits1(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{}, "send", "--session", "demo-1", "--message", "hi")
	if err == nil {
		t.Fatal("expected error when daemon is not running")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
}

func TestSend_NetworkErrorExits1(t *testing.T) {
	cfg := setConfigEnv(t)
	// Start and immediately close a server so the run-file points at a closed port.
	srv, _ := sendServer(t, http.StatusOK, "{}")
	writeRunFileFor(t, cfg, srv)
	srv.Close()

	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "send", "--session", "demo-1", "--message", "hi")
	if err == nil {
		t.Fatal("expected runtime error from network failure")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
}

func TestSendNamesWhoSentIt(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
		want sendAPIRequest
	}{
		{"unknown caller", nil, sendAPIRequest{Message: "[via ao send] continue", SenderName: "ao send", UserAuthored: true}},
		{"agent session", map[string]string{"AO_SESSION_ID": "project-1"}, sendAPIRequest{Message: "[from project-1] continue", SenderSessionID: "project-1"}},
		{"terminal tab", map[string]string{"AO_SESSION_ID": "project-1", "AO_SHELL_TERMINAL": "1"}, sendAPIRequest{Message: "[via ao send] continue", SenderName: "ao send", UserAuthored: true}},
		{"outside agent", map[string]string{"CLAUDECODE": "1"}, sendAPIRequest{Message: "[via claude-code] continue", SenderName: "claude-code", UserAuthored: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "")
			clearCallerEnv(t)
			for key, value := range tc.env {
				t.Setenv(key, value)
			}
			cfg := setConfigEnv(t)
			srv, capture := sendServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			args := []string{"send", "--session", "demo-1", "--message", "continue"}
			_, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err != nil {
				t.Fatalf("err=%v stderr=%s", err, stderr)
			}
			var req sendAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			if req != tc.want {
				t.Fatalf("request = %+v, want %+v", req, tc.want)
			}
		})
	}
}

func TestSendDropsATypedHeaderOnlyWhenItNamesTheSender(t *testing.T) {
	for _, tc := range []struct {
		name, session, message, want string
		flags                        []string
	}{
		{name: "own id", session: "project-1", message: "[from project-1] continue", want: "[from project-1] continue"},
		{name: "own id repeated, steered", session: "project-1", message: "[from project-1 \"Docs\"]\n[via project-1] continue", want: "[from project-1] continue", flags: []string{"--steer"}},
		{name: "another session", session: "project-1", message: "[from project-12] continue", want: "[from project-1] [from project-12] continue"},
		{name: "own id over another", session: "project-1", message: "[from project-1] [from project-2] continue", want: "[from project-1] [from project-2] continue"},
		{name: "same id on another machine", session: "project-1", message: "[via project-1 on box] continue", want: "[from project-1] [via project-1 on box] continue"},
		{name: "outside caller naming a session", message: "[from project-1] continue", want: "[via ao send] [from project-1] continue"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clearCallerEnv(t)
			t.Setenv("AO_SESSION_ID", tc.session)
			cfg := setConfigEnv(t)
			var body []byte
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/send") || strings.HasSuffix(r.URL.Path, "/steer-or-send") {
					body, _ = io.ReadAll(r.Body)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"ok":true}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			args := append([]string{"send", "--session", "demo-1", "--message", tc.message}, tc.flags...)
			if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...); err != nil {
				t.Fatalf("err=%v stderr=%s", err, stderr)
			}
			var req struct{ Message, Text string }
			if err := json.Unmarshal(body, &req); err != nil {
				t.Fatal(err)
			}
			if got := req.Message + req.Text; got != tc.want {
				t.Fatalf("sent %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSendLeavesAnOutsideSlashCommandBare(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "send", "--session", "demo-1", "--message", "/compact"); err != nil {
		t.Fatalf("err=%v stderr=%s", err, stderr)
	}
	var req sendAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if want := (sendAPIRequest{Message: "/compact", SenderName: "ao send", UserAuthored: true}); req != want {
		t.Fatalf("request = %+v, want %+v", req, want)
	}
}

func TestHostFlagGoesToAHostedDaemon(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	var hosts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/send") {
			hosts = append(hosts, r.Header.Get(caller.HostHeader))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1"}`)
	}))
	t.Cleanup(srv.Close)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	for _, hosted := range []bool{true, false} {
		hosts = nil
		if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: hosted}); err != nil {
			t.Fatal(err)
		}
		_, _, err := executeCLI(t, deps, "send", "--session", "demo-1", "--message", "hi", "--host", "build")
		if hosted && (err != nil || len(hosts) != 1 || hosts[0] != "build") {
			t.Fatalf("hosted daemon: err = %v, host headers = %q; want one send carrying build", err, hosts)
		}
		if !hosted && (err == nil || len(hosts) != 0) {
			t.Fatalf("plain daemon: err = %v, host headers = %q; want the sign-in error and nothing sent to this daemon", err, hosts)
		}
	}
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	hosts = nil
	_, _, err := executeCLI(t, deps, "send", "--session", "demo-1", "--message", "hi", "--host", "build", "--wait")
	if ExitCode(err) != 2 || err.Error() != "--host doesn't take --wait" || len(hosts) != 0 {
		t.Fatalf("send --wait --host: err = %v (exit %d), sends = %d; want the usage error and no send", err, ExitCode(err), len(hosts))
	}
}

func TestHostFlagInACloudSessionNeverReadsTheComputersProjectFromCloud(t *testing.T) {
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "orch-1")
	t.Setenv("AO_PROJECT_ID", "proj-1")
	var reads, claims []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Header.Get(caller.HostHeader)
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v1/projects/"):
			reads = append(reads, strings.TrimPrefix(r.URL.Path, "/api/v1/projects/")+" host="+host)
			if r.URL.Path != "/api/v1/projects/proj-1" || host != "" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"error":"PROJECT_NOT_FOUND","message":"A session reaches only its own project."}`)
				return
			}
			_, _ = io.WriteString(w, `{"project":{"id":"proj-1","repo":"https://github.com/o/r"}}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/m-1":
			_, _ = io.WriteString(w, `{"session":{"id":"m-1","projectId":"t765-mac","kind":"worker"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"session":{"id":"m-1","status":"working","provisionState":"ready"}}`)
		case strings.HasSuffix(r.URL.Path, "/pr/claim"):
			claims = append(claims, string(raw)+" host="+host)
			if strings.Contains(string(raw), "/pull/13") {
				w.WriteHeader(http.StatusBadGateway)
				_, _ = io.WriteString(w, `{"error":"HOST_UNREACHABLE","message":"The computer could not be reached."}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"m-1","prs":[]}`)
		default:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"HOST_NOT_SUPPORTED","message":"not here"}`)
		}
	}))
	t.Cleanup(srv.Close)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	for _, tc := range []struct {
		args              []string
		wantErr, wantOut  string
		wantReads, wantPR string
	}{
		{[]string{"session", "claim-pr", "m-1", "https://github.com/o/web/pull/9"}, "", "asked session m-1 to claim PR https://github.com/o/web/pull/9", "", `"pr":"https://github.com/o/web/pull/9"`},
		{[]string{"session", "claim-pr", "m-1", "9"}, "", "asked session m-1 to claim PR 9", "", `"pr":"9"`},
		{[]string{"spawn", "--skip-agent-check", "--name", "fix", "--prompt", "fix it", "--claim-pr", "9"}, "", "spawned session m-1", "proj-1 host=", `"pr":"https://github.com/o/r/pull/9"`},
		{[]string{"spawn", "--skip-agent-check", "--name", "fix", "--prompt", "fix it", "--claim-pr", "13"}, "worker m-1 keeps running on build, maybe without it: claim it with `ao session claim-pr --host 'build' m-1 'https://github.com/o/r/pull/13'`, which is safe to repeat", "", "proj-1 host=", `"pr":"https://github.com/o/r/pull/13"`},
		{[]string{"spawn", "--skip-agent-check", "--name", "fix", "--prompt", "fix it", "--claim-pr", "13", "--no-takeover"}, "claim it with `ao session claim-pr --host 'build' m-1 'https://github.com/o/r/pull/13' --no-takeover`", "", "proj-1 host=", `"pr":"https://github.com/o/r/pull/13"`},
		{[]string{"task", "start", "--project", "proj-1", "fix it"}, "not here", "", "proj-1 host=", ""},
	} {
		reads, claims = nil, nil
		out, _, err := executeCLI(t, deps, append(tc.args, "--host", "build")...)
		if tc.wantErr == "" && err != nil || tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
			t.Fatalf("%v --host build: err = %v, want %q", tc.args, err, tc.wantErr)
		}
		if !strings.Contains(out, tc.wantOut) {
			t.Fatalf("%v --host build printed %q, want %q", tc.args, out, tc.wantOut)
		}
		if strings.Join(reads, ",") != tc.wantReads {
			t.Fatalf("%v --host build read projects %q, want %q", tc.args, reads, tc.wantReads)
		}
		if tc.wantPR != "" && (len(claims) != 1 || !strings.Contains(claims[0], tc.wantPR) || !strings.HasSuffix(claims[0], "host=build")) {
			t.Fatalf("%v --host build claimed %q, want one claim on build with %s", tc.args, claims, tc.wantPR)
		}
	}
}

func TestSendFilesRefusesUnsupportedAndInvalidFiles(t *testing.T) {
	clearCallerEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := sendServer(t, http.StatusBadRequest, `{"code":"INVALID_JSON","message":"Invalid JSON body"}`)
	writeRunFileFor(t, cfg, srv)
	file := t.TempDir() + "/test.svg"
	if err := os.WriteFile(file, []byte("<svg/>"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"--attach", file}, {"--attach", t.TempDir()}, {"--attach", file, "--recover-only", "--steer", "--client-message-id", "abc"}, strings.Fields(strings.Repeat("--attach x ", 9))} {
		if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"send", "demo-1", "hello"}, args...)...); ExitCode(err) != 2 || capture.path != "" {
			t.Fatalf("invalid files sent: %v %v", args, err)
		}
	}
	if err := os.WriteFile(file+".txt", []byte("sample"), 0600); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "send", "demo-1", "hello", "--attach", file+".txt")
	if err == nil || !strings.Contains(err.Error(), "not supported yet") || !strings.HasPrefix(capture.body, "--") {
		t.Fatalf("old daemon: %q, %v", capture.body, err)
	}
}
