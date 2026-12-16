package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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

type offloadDaemon struct {
	mu          sync.Mutex
	settings    string
	patches     []string
	callers     []string
	reasons     []string
	invoked     []map[string]string
	patchStatus int
	patchBody   string
}

// newOffloadDaemon fakes the daemon routes the offload commands use; it answers advice with cloudAdviceBody.
func newOffloadDaemon(t *testing.T, settings string) *offloadDaemon {
	t.Helper()
	d := &offloadDaemon{settings: settings}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		switch {
		case r.URL.Path == "/internal/telemetry/cloud-offload-unavailable":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			d.reasons = append(d.reasons, body["reason"])
			w.WriteHeader(http.StatusAccepted)
		case r.URL.Path == "/internal/telemetry/cli-invoked":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			d.invoked = append(d.invoked, body)
			w.WriteHeader(http.StatusAccepted)
		case strings.HasPrefix(r.URL.Path, "/internal/"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/settings":
			_, _ = io.WriteString(w, d.settings)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/settings/cloud-offload":
			body, _ := io.ReadAll(r.Body)
			d.patches = append(d.patches, string(body))
			d.callers = append(d.callers, r.Header.Get("X-AO-Caller-Session"))
			if d.patchStatus != 0 {
				w.WriteHeader(d.patchStatus)
				_, _ = io.WriteString(w, d.patchBody)
				return
			}
			_, _ = io.WriteString(w, d.settings)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/advice"):
			_, _ = io.WriteString(w, cloudAdviceBody)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, testConfig{runFile: os.Getenv("AO_RUN_FILE")}, srv)
	return d
}

func offloadSettings(cloudEnabled, enabled bool, maxWorkers int) string {
	return fmt.Sprintf(`{"cloudEnabled":%v,"cloudOffload":{"enabled":%v,"maxCloudWorkers":%d}}`, cloudEnabled, enabled, maxWorkers)
}

func runOffload(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	return out, err
}

// Turning offload on or raising the limit spends the person's plan, so an
// agent session may only turn it off or lower the limit.
func TestCloudOffloadInsideAnAgentSessionMayOnlyTurnItOffOrLower(t *testing.T) {
	for _, tc := range []struct {
		name     string
		settings string
		args     []string
		refused  bool
	}{
		{"turn on", offloadSettings(true, false, 2), []string{"on"}, true},
		{"raise the limit", offloadSettings(true, true, 2), []string{"on", "--max", "3"}, true},
		{"turn off", offloadSettings(true, true, 2), []string{"off"}, false},
		{"lower the limit", offloadSettings(true, true, 2), []string{"on", "--max", "1"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setConfigEnv(t)
			t.Setenv("AO_SESSION_ID", "aa-orchestrator")
			t.Setenv("AO_SHELL_TERMINAL", "")
			d := newOffloadDaemon(t, tc.settings)
			_, err := runOffload(t, append([]string{"cloud", "offload"}, tc.args...)...)
			if tc.refused {
				if ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "only the user") || len(d.patches) != 0 {
					t.Fatalf("exit=%d err=%v patches=%v, want a refusal that sends nothing", ExitCode(err), err, d.patches)
				}
				return
			}
			if err != nil || len(d.patches) != 1 || d.callers[0] != "aa-orchestrator" {
				t.Fatalf("err=%v patches=%v callers=%v, want one change sent as the session", err, d.patches, d.callers)
			}
		})
	}
}

func TestCloudOffloadFromThePersonsTerminalSendsTheChange(t *testing.T) {
	for _, env := range []map[string]string{
		{"AO_SESSION_ID": "", "AO_SHELL_TERMINAL": ""},
		{"AO_SESSION_ID": "aa-orchestrator", "AO_SHELL_TERMINAL": "1"},
	} {
		setConfigEnv(t)
		for k, v := range env {
			t.Setenv(k, v)
		}
		d := newOffloadDaemon(t, offloadSettings(true, true, 3))
		out, err := runOffload(t, "cloud", "offload", "on", "--max", "3")
		if err != nil || len(d.patches) != 1 || d.callers[0] != "" {
			t.Fatalf("env=%v err=%v patches=%v callers=%v", env, err, d.patches, d.callers)
		}
		var body map[string]any
		if err := json.Unmarshal([]byte(d.patches[0]), &body); err != nil || body["enabled"] != true || body["maxCloudWorkers"] != float64(3) || body["source"] != "cli" {
			t.Fatalf("body = %s", d.patches[0])
		}
		wantOutput(t, out, "Cloud offload: on", "up to 3 cloud workers")
	}
}

func TestCloudOffloadStatusAndMisuse(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	d := newOffloadDaemon(t, offloadSettings(true, false, 2))
	out, err := runOffload(t, "cloud", "offload", "status", "--json")
	if err != nil || !strings.Contains(out, `"enabled": false`) || !strings.Contains(out, `"maxCloudWorkers": 2`) {
		t.Fatalf("status: err=%v out=%s", err, out)
	}
	for _, args := range [][]string{{"on", "--max", "0"}, {"on", "--max", "11"}, {"sideways"}} {
		if _, err := runOffload(t, append([]string{"cloud", "offload"}, args...)...); ExitCode(err) != 2 {
			t.Fatalf("%v: exit=%d err=%v, want 2", args, ExitCode(err), err)
		}
	}
	d.patchStatus, d.patchBody = http.StatusForbidden, `{"error":"forbidden","code":"CLOUD_OFFLOAD_REQUIRES_USER","message":"Only you can turn on Orchestrator Cloud"}`
	if _, err := runOffload(t, "cloud", "offload", "on"); ExitCode(err) != exitRefused {
		t.Fatalf("daemon refusal: exit=%d err=%v, want %d", ExitCode(err), err, exitRefused)
	}
	if len(d.patches) != 1 {
		t.Fatalf("patches = %v, want only the refused one", d.patches)
	}
}

// adviseOffload runs ao cloud advise inside an orchestrator session against a cloud fake.
func adviseOffload(t *testing.T, f *cloudFake, settings string) (cloudOffloadDTO, *offloadDaemon) {
	t.Helper()
	setCloudSessionEnv(t)
	d := newOffloadDaemon(t, settings)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "cloud", "advise", "--json", "--workers", "2")
	if err != nil {
		t.Fatalf("advise: %v\n%s", err, errOut)
	}
	var advice cloudAdviceDTO
	if err := json.Unmarshal([]byte(out), &advice); err != nil || advice.Offload == nil {
		t.Fatalf("advise output: %v\n%s", err, out)
	}
	return *advice.Offload, d
}

func offloadCloud(t *testing.T, billing string) *cloudFake {
	t.Helper()
	f := newCloudFake(t)
	f.me = `{"user":{"id":"u-me"},"organizations":[{"id":"org_team","offering":{"kind":"b2b"}}],"activeOrganizationId":"org_team"}`
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		if r.Method != http.MethodGet || path != "/orgs/org_team/billing" {
			return false
		}
		if billing == "" {
			w.WriteHeader(http.StatusInternalServerError)
			return true
		}
		_, _ = io.WriteString(w, billing)
		return true
	}
	return f
}

const entitledBilling = `{"enabled":true,"billingMode":"self_serve","exempt":false,"plan":"pro","entitled":true,"features":[],"plans":[],
"limits":{"plan":"pro","maxActiveSandboxes":10,"maxRunningSandboxes":6,"orchestratorSlots":1,"windowHours":5,"windowSessionHours":10,"weeklySessionHours":40,"manualResetsPerMonth":1},
"usage":{"windowUsedMinutes":30,"windowLimitMinutes":600,"windowHours":5,"weeklyUsedMinutes":30,"weeklyLimitMinutes":2400,"manualResetsAllowed":1,"manualResetsUsed":0,"activeOrchestrators":1,"activeWorkers":1,"runningOrchestrators":1,"runningWorkers":1}}`

func TestCloudAdviseOffloadBlock(t *testing.T) {
	mine := func(id string, extra map[string]any) map[string]any {
		fields := map[string]any{"createdByUserId": "u-me"}
		for k, v := range extra {
			fields[k] = v
		}
		return cloudSessionJSON(id, "p1", "worker", fields)
	}
	for _, tc := range []struct {
		name       string
		settings   string
		billing    string
		signedOut  bool
		sessions   map[string]map[string]any
		wantReason string
		wantLeft   int
		wantCloud  bool
	}{
		{name: "off", settings: offloadSettings(true, false, 2), billing: entitledBilling, wantReason: offloadNotEnabled},
		{name: "cloud off on this daemon", settings: offloadSettings(false, true, 2), billing: entitledBilling, wantReason: offloadCloudUnavailable},
		{name: "signed out", settings: offloadSettings(true, true, 2), billing: entitledBilling, signedOut: true, wantReason: offloadSignedOut},
		{name: "control plane fails", settings: offloadSettings(true, true, 2), wantReason: offloadCloudUnavailable, wantCloud: true},
		{name: "no plan", settings: offloadSettings(true, true, 2), billing: `{"enabled":true,"billingMode":"self_serve","exempt":false,"plan":"free","entitled":false,"features":[],"plans":[]}`, wantReason: offloadNoPlan, wantCloud: true},
		{
			name: "the person's limit", settings: offloadSettings(true, true, 2), billing: entitledBilling, wantReason: offloadAtLimit, wantCloud: true,
			sessions: map[string]map[string]any{
				"w1": mine("w1", nil), "w2": mine("w2", nil),
				"ended":  mine("ended", map[string]any{"isTerminated": true}),
				"orch":   cloudSessionJSON("orch", "p1", "orchestrator", map[string]any{"createdByUserId": "u-me"}),
				"theirs": cloudSessionJSON("theirs", "p1", "worker", map[string]any{"createdByUserId": "u-other"}),
			},
		},
		{
			name: "the plan's running slots", settings: offloadSettings(true, true, 5), wantReason: offloadAtLimit, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"runningWorkers":1`, `"runningWorkers":5`, 1),
		},
		{
			name: "the plan's weekly hours", settings: offloadSettings(true, true, 5), wantReason: offloadAtLimit, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"weeklyUsedMinutes":30`, `"weeklyUsedMinutes":2400`, 1),
		},
		{
			name: "room to offload", settings: offloadSettings(true, true, 3), billing: entitledBilling, wantLeft: 2, wantCloud: true,
			sessions: map[string]map[string]any{"w1": mine("w1", nil), "theirs": cloudSessionJSON("theirs", "p1", "worker", map[string]any{"createdByUserId": "u-other"})},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := offloadCloud(t, tc.billing)
			for id, s := range tc.sessions {
				f.sessions[id] = s
			}
			if tc.signedOut {
				if err := os.Remove(filepath.Join(os.Getenv("AO_DATA_DIR"), "cli-login.json")); err != nil {
					t.Fatal(err)
				}
			}
			got, d := adviseOffload(t, f, tc.settings)
			if got.Reason != tc.wantReason || got.CanOffload != (tc.wantReason == "") || got.WorkersLeft != tc.wantLeft {
				t.Fatalf("offload = %+v, want reason %q and %d workers left", got, tc.wantReason, tc.wantLeft)
			}
			if (len(f.requests) > 0) != tc.wantCloud {
				t.Fatalf("cloud requests = %+v, want any: %v", f.requests, tc.wantCloud)
			}
			wantReported := []string{tc.wantReason}
			if tc.wantReason == "" {
				wantReported = nil
			}
			if !slices.Equal(d.reasons, wantReported) {
				t.Fatalf("reported reasons = %v, want %v", d.reasons, wantReported)
			}
		})
	}
}

func TestCloudAdviseOffloadCountsOnlyThePersonsLiveWorkers(t *testing.T) {
	f := offloadCloud(t, entitledBilling)
	f.sessions["w1"] = cloudSessionJSON("w1", "p1", "worker", map[string]any{"createdByUserId": "u-me"})
	f.sessions["theirs"] = cloudSessionJSON("theirs", "p1", "worker", map[string]any{"createdByUserId": "u-other"})
	f.sessions["ended"] = cloudSessionJSON("ended", "p1", "worker", map[string]any{"createdByUserId": "u-me", "status": "terminated"})
	got, _ := adviseOffload(t, f, offloadSettings(true, true, 4))
	if got.RunningCloudWorkers == nil || *got.RunningCloudWorkers != 1 || got.PlanWorkersLeft == nil || *got.PlanWorkersLeft != 4 ||
		got.Plan != "pro" || got.Entitled == nil || !*got.Entitled || got.WorkersLeft != 3 {
		t.Fatalf("offload = %+v", got)
	}
}

func TestCLIInvokedReportsWhereTheCommandRan(t *testing.T) {
	f := newCloudFake(t)
	t.Setenv("AO_SESSION_ID", "")
	d := newOffloadDaemon(t, offloadSettings(true, false, 2))
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	_, _, _ = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "kill", "s1", "--host", "cloud")
	_, _, _ = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "kill", "s1", "--host", "box")
	if _, err := runOffload(t, "cloud", "offload", "status"); err != nil {
		t.Fatal(err)
	}
	var hosts []string
	for _, body := range d.invoked {
		hosts = append(hosts, body["commandPath"]+"="+body["host"])
	}
	want := []string{"ao session kill=cloud", "ao session kill=machine", "ao cloud offload status=local"}
	if !slices.Equal(hosts, want) {
		t.Fatalf("invocations = %v, want %v", hosts, want)
	}
}
