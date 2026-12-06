package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type cloudCapture struct {
	calls      int
	method     string
	path       string
	query      string
	body       string
	capability string
}

func cloudServer(t *testing.T, status int, respBody string) (*httptest.Server, *cloudCapture) {
	t.Helper()
	capture := &cloudCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The CLI also reports its own telemetry; that is not a daemon API call.
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		body, _ := io.ReadAll(r.Body)
		capture.calls++
		capture.method, capture.path, capture.query, capture.body = r.Method, r.URL.Path, r.URL.RawQuery, string(body)
		capture.capability = r.Header.Get("X-AO-Browser-Capability")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, respBody)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

const cloudAdviceBody = `{"sessionId":"aa-orchestrator","available":true,"reportedAt":"2026-12-04T01:00:00Z","recommend":true,
"reasons":["memory_high","on_battery"],"wouldShow":true,
"signals":{"memoryUsedPct":86,"onBattery":true,"batteryPct":41,"charging":false,"runningLocalSessions":3,"signedIn":true,"strained":true,"strainMemory":true,"strainBattery":true},
"config":{"enabled":true,"userEnabled":true,"workersMin":4,"memoryUsedPct":85,"onBattery":true,"parallelSessionsMin":5,"longSessionMinutes":30,"batteryLowPct":20,"snoozeDays":7,"maxPerSession":1,"requireGithubRemote":true},
"lastRequest":{"id":"r1","sessionId":"aa-orchestrator","reason":"6 workers","workers":6,"requestedAt":"2026-12-04T00:59:00Z","outcome":"dismissed"}}`

func setCloudSessionEnv(t *testing.T) {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "aa-orchestrator")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-aa")
}

func TestCloudAdviseSendsCapabilityAndWorkers(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := cloudServer(t, http.StatusOK, cloudAdviceBody)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "advise", "--json", "--workers", "6")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodGet || capture.path != "/api/v1/desktop/cloud-suggestions/sessions/aa-orchestrator/advice" {
		t.Fatalf("hit %s %s", capture.method, capture.path)
	}
	if capture.query != "workers=6" {
		t.Fatalf("query = %q, want workers=6", capture.query)
	}
	if capture.capability != "cap-aa" {
		t.Fatalf("capability header = %q, want the session's capability", capture.capability)
	}
	var got cloudAdviceDTO
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("output is not JSON: %v\n%s", err, out)
	}
	if !got.Recommend || !got.WouldShow || got.Signals == nil || *got.Signals.MemoryUsedPct != 86 || got.LastRequest == nil || got.LastRequest.Outcome != "dismissed" {
		t.Fatalf("advice = %+v", got)
	}
}

func TestCloudAdviseWithoutWorkersSendsNoQuery(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := cloudServer(t, http.StatusOK, cloudAdviceBody)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "advise"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.query != "" {
		t.Fatalf("query = %q, want none", capture.query)
	}
}

func TestCloudAdviseHumanOutput(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, _ := cloudServer(t, http.StatusOK, cloudAdviceBody)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "advise")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{"Recommend: yes", "memory_high, on_battery", "Suggestion: would show", "Memory: 86% used", "Power: on battery, battery 41%", "Local sessions running: 3", "Last suggestion: dismissed"} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
}

func TestCloudAdviseWhenTheAppIsClosed(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, _ := cloudServer(t, http.StatusOK, `{"sessionId":"aa-orchestrator","available":false,"recommend":false,"reasons":[],"wouldShow":false,"blockedBy":"app_not_running"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "advise")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "has not reported") {
		t.Fatalf("output = %q", out)
	}
}

func TestCloudSuggestPostsReasonAndWorkers(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := cloudServer(t, http.StatusAccepted, `{"request":{"id":"r2","sessionId":"aa-orchestrator","reason":"6 parallel workers","workers":6,"requestedAt":"2026-12-04T01:00:00Z"},"wouldShow":true}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "suggest", "--reason", "  6 parallel workers  ", "--workers", "6")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/desktop/cloud-suggestions/sessions/aa-orchestrator/requests" {
		t.Fatalf("hit %s %s", capture.method, capture.path)
	}
	if capture.capability != "cap-aa" {
		t.Fatalf("capability header = %q", capture.capability)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(capture.body), &body); err != nil {
		t.Fatalf("body: %v", err)
	}
	if body["reason"] != "6 parallel workers" || body["workers"] != float64(6) {
		t.Fatalf("body = %v", body)
	}
	if !strings.Contains(out, "The user decides") {
		t.Fatalf("output = %q", out)
	}
}

func TestCloudSuggestOmitsWorkersWhenNotGiven(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, capture := cloudServer(t, http.StatusAccepted, `{"request":{"id":"r3","sessionId":"aa-orchestrator","reason":"long task","workers":0,"requestedAt":"2026-12-04T01:00:00Z"},"wouldShow":false,"blockedBy":"snoozed"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "suggest", "--reason", "long task")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(capture.body, "workers") {
		t.Fatalf("body = %s, want no workers", capture.body)
	}
	if !strings.Contains(out, "would not show a suggestion now (snoozed)") {
		t.Fatalf("output = %q", out)
	}
}

func TestCloudCommandsRejectMisuseWithoutCallingTheDaemon(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		args []string
	}{
		{"no session", map[string]string{"AO_SESSION_ID": "", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "advise"}},
		{"no capability", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": ""}, []string{"cloud", "suggest", "--reason", "x"}},
		{"no reason", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "suggest"}},
		{"blank reason", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "suggest", "--reason", "   "}},
		{"long reason", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "suggest", "--reason", strings.Repeat("a", 141)}},
		{"negative workers", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "advise", "--workers", "-1"}},
		{"too many workers", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "suggest", "--reason", "x", "--workers", "101"}},
		{"extra args", map[string]string{"AO_SESSION_ID": "aa-1", "AO_BROWSER_CAPABILITY": "cap"}, []string{"cloud", "advise", "now"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			cfg := setConfigEnv(t)
			srv, capture := cloudServer(t, http.StatusOK, `{}`)
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if ExitCode(err) != 2 {
				t.Fatalf("exit code = %d (err %v), want 2", ExitCode(err), err)
			}
			if capture.calls != 0 {
				t.Fatalf("the daemon was called %d times", capture.calls)
			}
		})
	}
}

func TestCloudSuggestSurfacesDaemonErrors(t *testing.T) {
	setCloudSessionEnv(t)
	cfg := setConfigEnv(t)
	srv, _ := cloudServer(t, http.StatusForbidden, `{"error":"forbidden","code":"CLOUD_SUGGESTION_CAPABILITY_INVALID","message":"Cloud suggestions need the owning session's capability"}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "suggest", "--reason", "6 workers")
	if ExitCode(err) != 1 {
		t.Fatalf("exit code = %d (err %v), want 1", ExitCode(err), err)
	}
	if !strings.Contains(err.Error()+errOut, "capability") {
		t.Fatalf("error = %v, stderr = %s", err, errOut)
	}
}
