package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

type testRequestCapture struct {
	requests []capturedRequest
}

type capturedRequest struct {
	method, path, body string
}

func testRequestServer(t *testing.T, handler func(method, path, body string) (int, string)) (*httptest.Server, *testRequestCapture) {
	t.Helper()
	capture := &testRequestCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		body := string(raw)
		capture.requests = append(capture.requests, capturedRequest{r.Method, r.URL.Path, body})
		status, resp := handler(r.Method, r.URL.Path, body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, resp)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

const testSessionID = "aa-99"
const testRequestID = "00000000-1111-2222-3333-444444444444"

func testRequestObj(id, status, platform string) string {
	return `{"id":"` + id + `","sessionId":"` + testSessionID +
		`","hostId":"host-mac","platform":"` + platform +
		`","buildRef":"pr-42","testPlan":"com.test/runner","status":"` + status +
		`","expiresAt":"2027-01-01T00:00:00Z","createdAt":"2026-12-29T00:00:00Z","updatedAt":"2026-12-29T00:00:00Z"}`
}

func testRequestJSON(id, status, platform string) string {
	return `{"request":` + testRequestObj(id, status, platform) + `}`
}

func testResultJSON(id, platform string) string {
	return `{"request":{"id":"` + id + `","sessionId":"` + testSessionID +
		`","hostId":"host-mac","platform":"` + platform +
		`","buildRef":"pr-42","testPlan":"com.test/runner","status":"completed",` +
		`"result":{"passed":true,"summary":"all 5 tests passed"},` +
		`"expiresAt":"2027-01-01T00:00:00Z","createdAt":"2026-12-29T00:00:00Z","updatedAt":"2026-12-29T00:00:00Z"}}`
}

func TestDeviceTestRequestCreateListGet(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)

	srv, capture := testRequestServer(t, func(method, path, body string) (int, string) {
		switch {
		case method == http.MethodPost && strings.HasSuffix(path, "/device-test-requests"):
			return http.StatusCreated, testRequestJSON(testRequestID, "pending", "android")
		case method == http.MethodGet && strings.HasSuffix(path, "/device-test-requests"):
			return http.StatusOK, `{"requests":[` + testRequestObj(testRequestID, "pending", "android") + `]}`
		case method == http.MethodGet && strings.Contains(path, testRequestID):
			return http.StatusOK, testRequestJSON(testRequestID, "approved", "android")
		}
		return http.StatusNotFound, `{"error":{"message":"not found"}}`
	})
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "create",
		"--target", "host-mac",
		"--platform", "android",
		"--build-ref", "pr-42",
		"--build-digest", "sha256:abc123",
		"--test-plan", "com.test/runner",
	)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if !strings.Contains(out, testRequestID) || !strings.Contains(out, "pending") {
		t.Fatalf("create output = %q", out)
	}
	if len(capture.requests) < 1 || capture.requests[0].method != http.MethodPost {
		t.Fatalf("expected POST, got %v", capture.requests)
	}
	var createBody map[string]any
	json.Unmarshal([]byte(capture.requests[0].body), &createBody)
	if createBody["hostId"] != "host-mac" || createBody["platform"] != "android" {
		t.Fatalf("create body = %v", createBody)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "list",
	)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if !strings.Contains(out, testRequestID) {
		t.Fatalf("list output = %q", out)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "get", testRequestID,
	)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if !strings.Contains(out, testRequestID) || !strings.Contains(out, "approved") {
		t.Fatalf("get output = %q", out)
	}
}

func TestDeviceTestRequestDispatchPollResult(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)

	callNum := 0
	srv, capture := testRequestServer(t, func(method, path, _ string) (int, string) {
		switch {
		case method == http.MethodPost && strings.HasSuffix(path, "/dispatch"):
			return http.StatusAccepted, testRequestJSON(testRequestID, "running", "android")
		case method == http.MethodPost && strings.HasSuffix(path, "/poll"):
			callNum++
			if callNum == 1 {
				return http.StatusAccepted, testRequestJSON(testRequestID, "running", "android")
			}
			return http.StatusOK, testResultJSON(testRequestID, "android")
		case method == http.MethodGet && strings.Contains(path, "/result"):
			return http.StatusOK, testResultJSON(testRequestID, "android")
		}
		return http.StatusNotFound, `{"error":{"message":"not found"}}`
	})
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "dispatch", testRequestID,
	)
	if err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	if !strings.Contains(out, "running") {
		t.Fatalf("dispatch output = %q", out)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "poll", testRequestID,
	)
	if err != nil {
		t.Fatalf("poll 1: %v", err)
	}
	if !strings.Contains(out, "running") {
		t.Fatalf("poll 1 output = %q", out)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "poll", testRequestID,
	)
	if err != nil {
		t.Fatalf("poll 2: %v", err)
	}
	if !strings.Contains(out, "PASS") || !strings.Contains(out, "all 5 tests passed") {
		t.Fatalf("poll 2 output = %q", out)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "result", testRequestID,
	)
	if err != nil {
		t.Fatalf("result: %v", err)
	}
	if !strings.Contains(out, "PASS") {
		t.Fatalf("result output = %q", out)
	}

	paths := make([]string, len(capture.requests))
	for i, r := range capture.requests {
		paths[i] = r.method + " " + r.path
	}
	wantRoutes := []string{
		"POST /api/v1/sessions/" + testSessionID + "/device-test-requests/" + testRequestID + "/dispatch",
		"POST /api/v1/sessions/" + testSessionID + "/device-test-requests/" + testRequestID + "/poll",
		"POST /api/v1/sessions/" + testSessionID + "/device-test-requests/" + testRequestID + "/poll",
		"GET /api/v1/sessions/" + testSessionID + "/device-test-requests/" + testRequestID + "/result",
	}
	for i, want := range wantRoutes {
		found := false
		for _, got := range paths {
			if got == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("missing route %d: %s\ngot: %v", i, want, paths)
		}
	}
}

func TestDeviceTestRequestJSONOutput(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)
	srv, _ := testRequestServer(t, func(method, path, _ string) (int, string) {
		return http.StatusOK, testRequestJSON(testRequestID, "approved", "ios")
	})
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"--json", "device", "test-request", "get", testRequestID,
	)
	if err != nil {
		t.Fatal(err)
	}
	var resp map[string]json.RawMessage
	if err := json.Unmarshal([]byte(out), &resp); err != nil {
		t.Fatalf("json output not parseable: %v\nraw: %s", err, out)
	}
	if _, ok := resp["request"]; !ok {
		t.Fatalf("json output missing request key: %s", out)
	}
}

func TestDeviceTestRequestMissingSession(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	setConfigEnv(t)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "create",
		"--target", "host-mac",
		"--platform", "android",
		"--build-ref", "pr-42",
		"--build-digest", "sha256:abc123",
		"--test-plan", "com.test/runner",
	)
	if err == nil || !strings.Contains(err.Error(), "AO_SESSION_ID") {
		t.Fatalf("create outside session: err = %v", err)
	}
}

func TestDeviceTestRequestDaemonError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)
	srv, _ := testRequestServer(t, func(_, _, _ string) (int, string) {
		return http.StatusConflict, `{"error":{"code":"NOT_APPROVED","message":"This request is not approved."}}`
	})
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "dispatch", testRequestID,
	)
	if err == nil {
		t.Fatal("dispatch should fail on conflict")
	}
	var apiErr apiResponseError
	if !isAPIError(err, &apiErr) || apiErr.StatusCode != http.StatusConflict {
		t.Fatalf("err = %v, want 409 apiResponseError", err)
	}
}

func TestDeviceTestRequestListEmpty(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)
	srv, _ := testRequestServer(t, func(_, _, _ string) (int, string) {
		return http.StatusOK, `{"requests":[]}`
	})
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "list",
	)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "No device test requests") {
		t.Fatalf("list empty output = %q", out)
	}
}

func TestDeviceTestRequestRevoke(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)
	srv, capture := testRequestServer(t, func(method, path, _ string) (int, string) {
		if method == http.MethodPost && strings.HasSuffix(path, "/poll") {
			return http.StatusConflict, `{"error":{"code":"REVOKED","message":"This request was revoked."}}`
		}
		return http.StatusOK, testRequestJSON(testRequestID, "running", "android")
	})
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "poll", testRequestID,
	)
	if err == nil {
		t.Fatal("poll should fail on revoked request")
	}
	_ = capture
}

// isAPIError unwraps a chain looking for apiResponseError.
func isAPIError(err error, target *apiResponseError) bool {
	for err != nil {
		if ae, ok := err.(apiResponseError); ok {
			*target = ae
			return true
		}
		if u, ok := err.(interface{ Unwrap() error }); ok {
			err = u.Unwrap()
		} else {
			return false
		}
	}
	return false
}

func TestDeviceTestRequestHostedCreateListGet(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)

	srv, capture := testRequestServer(t, func(method, path, body string) (int, string) {
		switch {
		case method == http.MethodPost && strings.HasSuffix(path, "/device-test-requests"):
			return http.StatusCreated, testRequestJSON(testRequestID, "pending", "ios")
		case method == http.MethodGet && strings.HasSuffix(path, "/device-test-requests") && !strings.Contains(path, testRequestID):
			return http.StatusOK, `{"requests":[` + testRequestObj(testRequestID, "pending", "ios") + `]}`
		case method == http.MethodGet && strings.Contains(path, testRequestID) && !strings.Contains(path, "/result"):
			return http.StatusOK, testRequestJSON(testRequestID, "approved", "ios")
		}
		return http.StatusNotFound, `{"error":{"message":"not found"}}`
	})

	if err := runfile.Write(cfg.runFile, runfile.Info{
		PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true,
	}); err != nil {
		t.Fatal(err)
	}

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "create",
		"--target", "host-mac",
		"--platform", "ios",
		"--build-ref", "pr-99",
		"--build-digest", "sha256:def456",
		"--test-plan", "com.ios.UITests",
	)
	if err != nil {
		t.Fatalf("hosted create: %v", err)
	}
	if !strings.Contains(out, testRequestID) {
		t.Fatalf("hosted create output = %q", out)
	}
	if len(capture.requests) < 1 {
		t.Fatal("expected at least 1 request")
	}
	createReq := capture.requests[0]
	if createReq.method != http.MethodPost {
		t.Fatalf("expected POST, got %s", createReq.method)
	}
	if !strings.Contains(createReq.path, "/sessions/"+testSessionID+"/device-test-requests") {
		t.Fatalf("hosted create path = %q, want session-scoped device-test-requests", createReq.path)
	}
	var createBody map[string]any
	json.Unmarshal([]byte(createReq.body), &createBody)
	if createBody["platform"] != "ios" || createBody["hostId"] != "host-mac" {
		t.Fatalf("hosted create body = %v", createBody)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "list",
	)
	if err != nil {
		t.Fatalf("hosted list: %v", err)
	}
	if !strings.Contains(out, testRequestID) {
		t.Fatalf("hosted list output = %q", out)
	}

	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"device", "test-request", "get", testRequestID,
	)
	if err != nil {
		t.Fatalf("hosted get: %v", err)
	}
	if !strings.Contains(out, testRequestID) || !strings.Contains(out, "approved") {
		t.Fatalf("hosted get output = %q", out)
	}
}

func testRequestObjWithCancel(id, status, platform, cancelState string) string {
	base := `{"id":"` + id + `","sessionId":"` + testSessionID +
		`","hostId":"host-mac","platform":"` + platform +
		`","buildRef":"pr-42","testPlan":"com.test/runner","status":"` + status + `"`
	if cancelState != "" {
		base += `,"cancelState":"` + cancelState + `"`
	}
	base += `,"expiresAt":"2027-01-01T00:00:00Z","createdAt":"2026-12-29T00:00:00Z","updatedAt":"2026-12-29T00:00:00Z"}`
	return base
}

func TestDeviceTestRequestCancelStateHostedGetList(t *testing.T) {
	cases := []struct {
		name        string
		cancelState string
		wantText    string
		wantAbsent  string
	}{
		{"confirmed", "confirmed", "confirmed by host", "awaiting"},
		{"stopping", "stopping", "stop sent, awaiting host confirmation", "confirmed by host"},
		{"unknown", "unknown", "host stop unconfirmed", "confirmed by host"},
		{"absent", "", "", "cancel:"},
	}

	for _, tc := range cases {
		t.Run("get_"+tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", testSessionID)
			cfg := setConfigEnv(t)

			srv, _ := testRequestServer(t, func(method, path, _ string) (int, string) {
				obj := testRequestObjWithCancel(testRequestID, "revoked", "android", tc.cancelState)
				return http.StatusOK, `{"request":` + obj + `}`
			})
			if err := runfile.Write(cfg.runFile, runfile.Info{
				PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true,
			}); err != nil {
				t.Fatal(err)
			}

			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"device", "test-request", "get", testRequestID,
			)
			if err != nil {
				t.Fatalf("get: %v", err)
			}
			if !strings.Contains(out, "revoked") {
				t.Fatalf("get output missing status 'revoked':\n%s", out)
			}
			if tc.wantText != "" && !strings.Contains(out, tc.wantText) {
				t.Fatalf("get output missing %q:\n%s", tc.wantText, out)
			}
			if tc.wantAbsent != "" && strings.Contains(out, tc.wantAbsent) {
				t.Fatalf("get output should not contain %q:\n%s", tc.wantAbsent, out)
			}
		})

		t.Run("list_"+tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", testSessionID)
			cfg := setConfigEnv(t)

			srv, _ := testRequestServer(t, func(method, path, _ string) (int, string) {
				obj := testRequestObjWithCancel(testRequestID, "revoked", "android", tc.cancelState)
				return http.StatusOK, `{"requests":[` + obj + `]}`
			})
			if err := runfile.Write(cfg.runFile, runfile.Info{
				PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true,
			}); err != nil {
				t.Fatal(err)
			}

			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"device", "test-request", "list",
			)
			if err != nil {
				t.Fatalf("list: %v", err)
			}
			if !strings.Contains(out, "revoked") {
				t.Fatalf("list output missing status 'revoked':\n%s", out)
			}
			if tc.wantText != "" && !strings.Contains(out, tc.wantText) {
				t.Fatalf("list output missing %q:\n%s", tc.wantText, out)
			}
			if tc.wantAbsent != "" && strings.Contains(out, tc.wantAbsent) {
				t.Fatalf("list output should not contain %q:\n%s", tc.wantAbsent, out)
			}
		})
	}
}

func TestDeviceTestRequestCancelStateJSON(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)

	srv, _ := testRequestServer(t, func(method, path, _ string) (int, string) {
		obj := testRequestObjWithCancel(testRequestID, "revoked", "android", "confirmed")
		return http.StatusOK, `{"request":` + obj + `}`
	})
	if err := runfile.Write(cfg.runFile, runfile.Info{
		PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true,
	}); err != nil {
		t.Fatal(err)
	}

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"--json", "device", "test-request", "get", testRequestID,
	)
	if err != nil {
		t.Fatal(err)
	}
	var resp struct {
		Request struct {
			Status      string `json:"status"`
			CancelState string `json:"cancelState"`
		} `json:"request"`
	}
	if err := json.Unmarshal([]byte(out), &resp); err != nil {
		t.Fatalf("json parse: %v\nraw: %s", err, out)
	}
	if resp.Request.Status != "revoked" {
		t.Fatalf("status = %q, want %q", resp.Request.Status, "revoked")
	}
	if resp.Request.CancelState != "confirmed" {
		t.Fatalf("cancelState = %q, want %q", resp.Request.CancelState, "confirmed")
	}
}

func TestDeviceTestRequestCancelStateJSONOmitted(t *testing.T) {
	t.Setenv("AO_SESSION_ID", testSessionID)
	cfg := setConfigEnv(t)

	srv, _ := testRequestServer(t, func(method, path, _ string) (int, string) {
		obj := testRequestObjWithCancel(testRequestID, "pending", "android", "")
		return http.StatusOK, `{"request":` + obj + `}`
	})
	if err := runfile.Write(cfg.runFile, runfile.Info{
		PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true,
	}); err != nil {
		t.Fatal(err)
	}

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"--json", "device", "test-request", "get", testRequestID,
	)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "cancelState") {
		t.Fatalf("cancelState should be omitted from JSON when empty:\n%s", out)
	}
}

var _ = time.Now
