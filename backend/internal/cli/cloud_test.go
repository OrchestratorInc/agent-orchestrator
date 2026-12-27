package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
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
"reasons":["memory_high","disk_low","on_battery"],"wouldShow":true,
"signals":{"memoryUsedPct":86,"onBattery":true,"batteryPct":41,"charging":false,"runningLocalSessions":3,"signedIn":true,"strained":true,"strainMemory":true,"strainBattery":true,"diskFreeGb":1.4,"strainDisk":true},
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
	for _, want := range []string{"Recommend: yes", "memory_high, disk_low, on_battery", "Disk: 1.4 GB free", "Suggestion: would show", "Memory: 86% used", "Power: on battery, battery 41%", "Local sessions running: 3", "Last suggestion: dismissed"} {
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
	reads       int
	patches     []string
	callers     []string
	reasons     []string
	invoked     []map[string]string
	patchStatus int
	patchBody   string
}

// changeAfterRead changes the settings once a command has read them.
func (d *offloadDaemon) changeAfterRead(t *testing.T, settings string) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		d.mu.Lock()
		if d.reads > 0 {
			d.settings = settings
			d.mu.Unlock()
			return
		}
		d.mu.Unlock()
		if time.Now().After(deadline) {
			t.Fatal("the settings were never read")
		}
	}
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
			d.reads++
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

// offloadSettings is the daemon's settings; maxWorkers 0 is no limit of the person's own.
func offloadSettings(cloudEnabled, enabled bool, maxWorkers int) string {
	limit := "null"
	if maxWorkers > 0 {
		limit = strconv.Itoa(maxWorkers)
	}
	return fmt.Sprintf(`{"cloudEnabled":%v,"cloudOffload":{"enabled":%v,"maxCloudWorkers":%s}}`, cloudEnabled, enabled, limit)
}

func runOffload(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	return out, err
}

// Turning offload on, or raising or removing the limit, spends the person's plan,
// so an agent session may only turn it off or set a lower limit.
func TestCloudOffloadInsideAnAgentSessionMayOnlyTurnItOffOrLower(t *testing.T) {
	for _, tc := range []struct {
		name     string
		settings string
		args     []string
		refused  bool
	}{
		{"turn on", offloadSettings(true, false, 2), []string{"on"}, true},
		{"raise the limit", offloadSettings(true, true, 2), []string{"on", "--max", "3"}, true},
		{"remove the limit", offloadSettings(true, true, 2), []string{"on", "--max", "none"}, true},
		{"turn off", offloadSettings(true, true, 2), []string{"off"}, false},
		{"set a limit where there was none", offloadSettings(true, true, 0), []string{"on", "--max", "3"}, false},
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

// Without --max the person's limit stays as it is; --max none sends the null that removes it.
func TestCloudOffloadMaxNoneRemovesTheLimit(t *testing.T) {
	for _, tc := range []struct {
		args     []string
		settings string
		patch    string
		says     string
	}{
		{[]string{"on"}, offloadSettings(true, true, 4), `{"enabled":true,"source":"cli"}`, "up to 4 cloud workers at once"},
		{[]string{"on", "--max", "none"}, offloadSettings(true, true, 0), `{"enabled":true,"maxCloudWorkers":null,"source":"cli"}`, "as many cloud workers as your plan has room for"},
	} {
		setConfigEnv(t)
		t.Setenv("AO_SESSION_ID", "")
		d := newOffloadDaemon(t, tc.settings)
		out, err := runOffload(t, append([]string{"cloud", "offload"}, tc.args...)...)
		if err != nil || len(d.patches) != 1 || strings.TrimSpace(d.patches[0]) != tc.patch {
			t.Fatalf("%v: err=%v patches=%v, want %s", tc.args, err, d.patches, tc.patch)
		}
		wantOutput(t, out, tc.says)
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
	d.settings = offloadSettings(true, false, 0)
	if out, err := runOffload(t, "cloud", "offload", "status", "--json"); err != nil || !strings.Contains(out, `"maxCloudWorkers": null`) {
		t.Fatalf("status without a limit: err=%v out=%s", err, out)
	}
	for _, args := range [][]string{{"on", "--max", "0"}, {"on", "--max", "21"}, {"on", "--max", "many"}, {"sideways"}} {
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
"usage":{"windowUsedMinutes":30,"windowLimitMinutes":600,"windowHours":5,"weeklyUsedMinutes":30,"weeklyLimitMinutes":2400,"manualResetsAllowed":1,"manualResetsUsed":0,"activeOrchestrators":1,"activeWorkers":1,"runningOrchestrators":1,"runningWorkers":1,"allActiveWorkers":1}}`

// unbilledBilling is an account whose workers run on compute no plan bills (billing off, its own
// Coder): activeWorkers, the plan's count, stays 0 however many workers run.
const unbilledBilling = `{"enabled":true,"billingMode":"off","exempt":false,"plan":"","entitled":false,"features":[],"plans":[],
"usage":{"windowUsedMinutes":0,"windowLimitMinutes":0,"windowHours":0,"weeklyUsedMinutes":0,"weeklyLimitMinutes":0,"manualResetsAllowed":0,"manualResetsUsed":0,"activeOrchestrators":0,"activeWorkers":0,"runningOrchestrators":0,"runningWorkers":0,"allActiveWorkers":1}}`

// noBilling is what a control plane without a billing store answers: no plan and no usage.
const noBilling = `{"enabled":false,"billingMode":"off","exempt":false,"plan":"","entitled":false,"features":[],"plans":[]}`

// withLiveWorkers sets a billing reply's count of every worker that has not ended, and the plan's
// count of billed ones when the reply bills them.
func withLiveWorkers(billing string, n int) string {
	billing = strings.Replace(billing, `"allActiveWorkers":1`, fmt.Sprintf(`"allActiveWorkers":%d`, n), 1)
	return strings.Replace(billing, `"activeWorkers":1`, fmt.Sprintf(`"activeWorkers":%d`, n), 1)
}

// withRunning sets the entitled reply's running slots, its orchestrator slots, and what runs now.
func withRunning(slots, orchestratorSlots, orchestrators, workers int) string {
	return strings.NewReplacer(
		`"maxRunningSandboxes":6`, fmt.Sprintf(`"maxRunningSandboxes":%d`, slots),
		`"orchestratorSlots":1`, fmt.Sprintf(`"orchestratorSlots":%d`, orchestratorSlots),
		`"runningOrchestrators":1`, fmt.Sprintf(`"runningOrchestrators":%d`, orchestrators),
		`"runningWorkers":1`, fmt.Sprintf(`"runningWorkers":%d`, workers),
	).Replace(entitledBilling)
}

func TestCloudAdviseOffloadBlock(t *testing.T) {
	withWorkers := func(n int) string { return withLiveWorkers(entitledBilling, n) }
	for _, tc := range []struct {
		name       string
		settings   string
		billing    string
		signedOut  bool
		wantReason string
		wantLeft   int
		unlimited  bool
		wantCloud  bool
	}{
		{name: "off", settings: offloadSettings(true, false, 2), billing: entitledBilling, wantReason: offloadNotEnabled},
		{name: "cloud off on this daemon", settings: offloadSettings(false, true, 2), billing: entitledBilling, wantReason: offloadCloudUnavailable},
		{name: "signed out", settings: offloadSettings(true, true, 2), billing: entitledBilling, signedOut: true, wantReason: offloadSignedOut},
		{name: "control plane fails", settings: offloadSettings(true, true, 2), wantReason: offloadCloudUnavailable, wantCloud: true},
		{name: "no plan", settings: offloadSettings(true, true, 2), billing: `{"enabled":true,"billingMode":"self_serve","exempt":false,"plan":"free","entitled":false,"features":[],"plans":[]}`, wantReason: offloadNoPlan, wantCloud: true},
		{name: "no usage counts of a plan", settings: offloadSettings(true, true, 0), billing: `{"enabled":true,"billingMode":"self_serve","exempt":false,"plan":"pro","entitled":true,"features":[],"plans":[]}`, wantReason: offloadCloudUnavailable, wantCloud: true},
		{name: "no usage counts to hold the limit to", settings: offloadSettings(true, true, 2), billing: `{"enabled":true,"billingMode":"self_serve","exempt":false,"plan":"pro","entitled":true,"features":[],"plans":[]}`, wantReason: offloadCloudUnavailable, wantCloud: true},
		{name: "the person's limit", settings: offloadSettings(true, true, 2), billing: withWorkers(2), wantReason: offloadUserLimit, wantCloud: true},
		{
			name: "the person's limit on compute no plan bills", settings: offloadSettings(true, true, 2), wantReason: offloadUserLimit, wantCloud: true,
			billing: withLiveWorkers(unbilledBilling, 2),
		},
		{name: "room on compute no plan bills", settings: offloadSettings(true, true, 3), billing: unbilledBilling, wantLeft: 2, wantCloud: true},
		{
			name: "a control plane that counts only billed workers", settings: offloadSettings(true, true, 2), wantReason: offloadCloudUnavailable, wantCloud: true,
			billing: strings.Replace(entitledBilling, `,"allActiveWorkers":1`, "", 1),
		},
		{
			name: "a control plane that counts only billed workers, with no limit of the person's own", settings: offloadSettings(true, true, 0), wantLeft: 4, wantCloud: true,
			billing: strings.Replace(entitledBilling, `,"allActiveWorkers":1`, "", 1),
		},
		{
			name: "a full plan on a control plane that counts only billed workers", settings: offloadSettings(true, true, 0), wantReason: offloadPlanFull, wantCloud: true,
			billing: strings.Replace(strings.Replace(entitledBilling, `,"allActiveWorkers":1`, "", 1), `"runningWorkers":1`, `"runningWorkers":5`, 1),
		},
		{
			name: "a plan whose limits are missing", settings: offloadSettings(true, true, 0), wantReason: offloadCloudUnavailable, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"limits":`, `"unread":`, 1),
		},
		{name: "signed out with no limit of the person's own", settings: offloadSettings(true, true, 0), billing: entitledBilling, signedOut: true, wantReason: offloadSignedOut},
		{
			name: "the plan's running slots", settings: offloadSettings(true, true, 5), wantReason: offloadPlanFull, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"runningWorkers":1`, `"runningWorkers":5`, 1),
		},
		{
			name: "the plan's weekly hours", settings: offloadSettings(true, true, 5), wantReason: offloadPlanFull, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"weeklyUsedMinutes":30`, `"weeklyUsedMinutes":2400`, 1),
		},
		{
			name: "a full plan with no limit of the person's own", settings: offloadSettings(true, true, 0), wantReason: offloadPlanFull, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"runningWorkers":1`, `"runningWorkers":5`, 1),
		},
		{
			name: "both full: the plan is named", settings: offloadSettings(true, true, 1), wantReason: offloadPlanFull, wantCloud: true,
			billing: strings.Replace(entitledBilling, `"runningWorkers":1`, `"runningWorkers":5`, 1),
		},
		{name: "the plan's room by default", settings: offloadSettings(true, true, 0), billing: entitledBilling, wantLeft: 4, wantCloud: true},
		// Orchestrators and workers share the running slots; orchestratorSlots is no limit of its own.
		{name: "one slot and nothing running", settings: offloadSettings(true, true, 0), billing: withRunning(1, 1, 0, 0), wantLeft: 1, wantCloud: true},
		{name: "one slot, taken by an orchestrator", settings: offloadSettings(true, true, 0), billing: withRunning(1, 1, 1, 0), wantReason: offloadPlanFull, wantCloud: true},
		{name: "a plan that still sends orchestrator slots", settings: offloadSettings(true, true, 0), billing: withRunning(6, 3, 1, 1), wantLeft: 4, wantCloud: true},
		{name: "more orchestrators running than orchestrator slots", settings: offloadSettings(true, true, 0), billing: withRunning(6, 1, 3, 3), wantReason: offloadPlanFull, wantCloud: true},
		{name: "the plan's room under a higher limit", settings: offloadSettings(true, true, 20), billing: entitledBilling, wantLeft: 4, wantCloud: true},
		{name: "no plan limits and none of the person's own", settings: offloadSettings(true, true, 0), billing: unbilledBilling, unlimited: true, wantCloud: true},
		{name: "a control plane without billing", settings: offloadSettings(true, true, 0), billing: noBilling, unlimited: true, wantCloud: true},
		{name: "the person's limit on a control plane without billing", settings: offloadSettings(true, true, 2), billing: noBilling, wantReason: offloadCloudUnavailable, wantCloud: true},
		{name: "room to offload", settings: offloadSettings(true, true, 3), billing: entitledBilling, wantLeft: 2, wantCloud: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := offloadCloud(t, tc.billing)
			if tc.signedOut {
				if err := os.Remove(filepath.Join(os.Getenv("AO_DATA_DIR"), "cli-login.json")); err != nil {
					t.Fatal(err)
				}
			}
			got, d := adviseOffload(t, f, tc.settings)
			if got.Reason != tc.wantReason || got.CanOffload != (tc.wantReason == "") {
				t.Fatalf("offload = %+v, want reason %q", got, tc.wantReason)
			}
			if (got.WorkersLeft == nil) != tc.unlimited || got.WorkersLeft != nil && *got.WorkersLeft != tc.wantLeft {
				t.Fatalf("offload = %+v, want %d workers left (no limit: %v)", got, tc.wantLeft, tc.unlimited)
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

func TestCloudAdviseOffloadText(t *testing.T) {
	for _, tc := range []struct {
		name, billing, want string
		limit               int
	}{
		{"the plan's room", entitledBilling, "up to 4 more cloud workers now (1 running)", 0},
		{"a control plane that counts only billed workers", strings.Replace(entitledBilling, `,"allActiveWorkers":1`, "", 1), "up to 4 more cloud workers now", 0},
		{"no limit at all", noBilling, "yes, with no limit on cloud workers", 0},
		{"the person's limit", entitledBilling, "no (user_limit, 1 cloud workers running and the user's own limit is 1)", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := adviseOffload(t, offloadCloud(t, tc.billing), offloadSettings(true, true, tc.limit))
			if line := writeCloudOffloadAdvice(&got); !strings.HasSuffix(line, tc.want) {
				t.Fatalf("line = %q, want it to end with %q", line, tc.want)
			}
		})
	}
}

// Advise is run before every offload, so it costs one billing call: the
// billing summary counts the account's live cloud workers, and the session
// history is never listed.
func TestCloudAdviseOffloadCountsWithOneBillingCall(t *testing.T) {
	f := offloadCloud(t, entitledBilling)
	for i := range 50 {
		f.sessions[fmt.Sprintf("old-%d", i)] = cloudSessionJSON(fmt.Sprintf("old-%d", i), "p1", "worker", map[string]any{"isTerminated": true})
	}
	got, _ := adviseOffload(t, f, offloadSettings(true, true, 4))
	if got.RunningCloudWorkers == nil || *got.RunningCloudWorkers != 1 || got.PlanWorkersLeft == nil || *got.PlanWorkersLeft != 4 ||
		got.Plan != "pro" || got.Entitled == nil || !*got.Entitled || got.WorkersLeft == nil || *got.WorkersLeft != 3 {
		t.Fatalf("offload = %+v", got)
	}
	if listed := f.find(http.MethodGet, "/orgs/org_team/sessions"); len(listed) != 0 {
		t.Fatalf("advise listed sessions %d times", len(listed))
	}
	if billed := f.find(http.MethodGet, "/orgs/org_team/billing"); len(billed) != 1 {
		t.Fatalf("billing calls = %d, want 1", len(billed))
	}
}

// A slow control plane must not stall the orchestrator: advise gives up and
// the work runs locally.
func TestCloudAdviseOffloadGivesUpOnASlowControlPlane(t *testing.T) {
	prev := cloudOffloadTimeout
	cloudOffloadTimeout = 200 * time.Millisecond
	t.Cleanup(func() { cloudOffloadTimeout = prev })
	f := offloadCloud(t, entitledBilling)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		if path != "/orgs/org_team/billing" {
			return false
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
		return true
	}
	started := time.Now()
	got, _ := adviseOffload(t, f, offloadSettings(true, true, 4))
	if got.Reason != offloadCloudUnavailable || got.CanOffload {
		t.Fatalf("offload = %+v, want cloud_unavailable", got)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("advise took %s with a stalled control plane", took)
	}
}

// liveOffloadCloud bills like a real control plane: allActiveWorkers is the
// account's cloud workers that have not ended, so a worker counts the moment
// it is created. A billing reply arrives after delay, outside the fake's lock,
// so concurrent starts can all read the same count, as against a real one.
func liveOffloadCloud(t *testing.T, delay time.Duration, billing string) *cloudFake {
	t.Helper()
	f := offloadCloud(t, billing)
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		if r.Method != http.MethodGet || path != "/orgs/org_team/billing" {
			return false
		}
		live := 0
		for _, s := range f.sessions {
			if s["kind"] != "orchestrator" && s["isTerminated"] != true {
				live++
			}
		}
		if delay > 0 {
			f.mu.Unlock()
			time.Sleep(delay)
			f.mu.Lock()
		}
		_, _ = io.WriteString(w, withLiveWorkers(billing, live))
		return true
	}
	return f
}

// While cloud offload is on, an agent's cloud worker start checks the limit
// again where the worker is created: at the limit nothing is created. A
// person's own start, and any start while offload is off, are not held.
func TestCloudWorkerStartFromAnAgentIsHeldToTheOffloadLimit(t *testing.T) {
	for _, tc := range []struct {
		name        string
		agent       bool
		settings    string
		billing     string
		live        int
		wantCreated bool
		wantBilling bool
		wantRefusal string
	}{
		{name: "agent at the limit", agent: true, settings: offloadSettings(true, true, 1), live: 1, wantBilling: true, wantRefusal: offloadUserLimit},
		{name: "agent at the limit on compute no plan bills", agent: true, settings: offloadSettings(true, true, 1), billing: unbilledBilling, live: 1, wantBilling: true, wantRefusal: offloadUserLimit},
		{name: "agent with a full plan", agent: true, settings: offloadSettings(true, true, 0), live: 9, wantBilling: true, wantRefusal: offloadPlanFull},
		{name: "agent with room in the plan", agent: true, settings: offloadSettings(true, true, 0), live: 3, wantCreated: true, wantBilling: true},
		{name: "agent with room", agent: true, settings: offloadSettings(true, true, 2), live: 1, wantCreated: true, wantBilling: true},
		{name: "agent while offload is off", agent: true, settings: offloadSettings(true, false, 1), live: 3, wantCreated: true},
		{name: "the person at the limit", settings: offloadSettings(true, true, 1), live: 1, wantCreated: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			billing := tc.billing
			if billing == "" {
				billing = entitledBilling
			}
			f := liveOffloadCloud(t, 0, billing)
			for i := range tc.live {
				f.sessions[fmt.Sprintf("w%d", i)] = cloudSessionJSON(fmt.Sprintf("w%d", i), "p1", "worker", nil)
			}
			t.Setenv("AO_SESSION_ID", "")
			if tc.agent {
				setCloudSessionEnv(t)
			}
			d := newOffloadDaemon(t, tc.settings)
			out, err := f.run(t, "task", "start", "Run every test", "--worker", "--project", "p1")
			created := len(f.find(http.MethodPost, "/orgs/org_team/sessions")) == 1
			if created != tc.wantCreated {
				t.Fatalf("created = %v, want %v (err %v, out %s)", created, tc.wantCreated, err, out)
			}
			if !tc.wantCreated && (ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "no cloud worker started") || !strings.Contains(err.Error(), "run this task on this computer instead, but ask the user first if they asked for Cloud or this computer is strained")) {
				t.Fatalf("refusal = %v (exit %d)", err, ExitCode(err))
			}
			if tc.wantCreated && err != nil {
				t.Fatalf("start: %v", err)
			}
			if billed := len(f.find(http.MethodGet, "/orgs/org_team/billing")) > 0; billed != tc.wantBilling {
				t.Fatalf("checked billing = %v, want %v", billed, tc.wantBilling)
			}
			if !tc.wantCreated && !slices.Equal(d.reasons, []string{tc.wantRefusal}) {
				t.Fatalf("reported reasons = %v, want %s", d.reasons, tc.wantRefusal)
			}
		})
	}
}

// Two orchestrators (or one starting tasks in parallel) that both saw the last
// slot: their starts take turns on one lock, so only one worker is created.
// Each start is its own command, as separate `ao` processes are.
func TestConcurrentAgentCloudWorkerStartsTakeOneSlot(t *testing.T) {
	f := liveOffloadCloud(t, 150*time.Millisecond, entitledBilling)
	d := newOffloadDaemon(t, offloadSettings(true, true, 2))
	f.sessions["w0"] = cloudSessionJSON("w0", "p1", "worker", nil)
	const starts = 4
	errs := make([]error, starts)
	var wg sync.WaitGroup
	for i := range starts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := &commandContext{deps: Deps{}.withDefaults(), host: "cloud", fromSession: fmt.Sprintf("orchestrator-%d", i)}
			payload, _ := json.Marshal(map[string]string{"clientRequestId": fmt.Sprintf("req-%d", i), "projectId": "p1", "brief": fmt.Sprintf("Task %d", i)})
			_, errs[i] = c.cloudDelegate(context.Background(), payload)
		}()
	}
	wg.Wait()
	if created := len(f.find(http.MethodPost, "/orgs/org_team/sessions")); created != 1 {
		t.Fatalf("created %d workers with one slot left, errors %v", created, errs)
	}
	refused := 0
	for _, err := range errs {
		if err != nil {
			if ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "no cloud worker started") {
				t.Fatalf("unexpected error: %v", err)
			}
			refused++
		}
	}
	if refused != starts-1 {
		t.Fatalf("refused = %d, want %d (errors %v)", refused, starts-1, errs)
	}
	if len(d.reasons) != starts-1 {
		t.Fatalf("reported reasons = %v, want one user_limit per refusal", d.reasons)
	}
}

// The control plane made the worker that fills the last slot and its answer was lost: asking again with the same request
// id must return that worker, not be refused for the slot it took itself.
func TestALostAnswerDoesNotRefuseTheWorkerItMade(t *testing.T) {
	f := liveOffloadCloud(t, 0, entitledBilling)
	newOffloadDaemon(t, offloadSettings(true, true, 1))
	bill, posts := f.extra, 0
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if r.Method != http.MethodPost || path != "/orgs/org_team/sessions" {
			return bill(w, r, path, body)
		}
		if posts++; posts == 1 {
			f.sessions["made"] = cloudSessionJSON("made", "p1", "worker", nil)
			w.Header().Set("Content-Length", "100")
			_, _ = io.WriteString(w, `{"session"`)
			_ = http.NewResponseController(w).Flush()
			panic(http.ErrAbortHandler)
		}
		_, _ = io.WriteString(w, `{"session":{"id":"made"}}`)
		return true
	}
	c := &commandContext{deps: Deps{}.withDefaults(), host: "cloud", fromSession: "orchestrator-1"}
	payload, _ := json.Marshal(map[string]string{"clientRequestId": "req-1", "projectId": "p1", "brief": "Task"})
	out, err := c.cloudDelegate(context.Background(), payload)
	if err != nil || fmt.Sprint(out) != "map[workerId:made]" {
		t.Fatalf("start = %v, %v, want the worker the lost answer named", out, err)
	}

	delete(f.sessions, "made")
	posts = 0
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if r.Method != http.MethodPost || path != "/orgs/org_team/sessions" {
			return bill(w, r, path, body)
		}
		posts++
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"error":{"code":"SESSION_LIMIT","message":"no room"}}`)
		return true
	}
	if _, err := c.cloudDelegate(context.Background(), payload); err == nil || posts != 1 {
		t.Fatalf("a refused start was sent %d times, err %v", posts, err)
	}
}

func TestAWaitingCloudWorkerStartGoesByTheLimitOfNow(t *testing.T) {
	for name, tc := range map[string]struct {
		settings, want string
	}{
		"lowered":    {offloadSettings(true, true, 1), "the person's limit is 1"},
		"turned off": {offloadSettings(true, false, 3), "the user turned cloud offload off"},
	} {
		t.Run(name, func(t *testing.T) {
			f := liveOffloadCloud(t, 0, entitledBilling)
			d := newOffloadDaemon(t, offloadSettings(true, true, 3))
			f.sessions["w0"] = cloudSessionJSON("w0", "p1", "worker", nil)
			lock, err := lockCloudOffload(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() {
				c := &commandContext{deps: Deps{}.withDefaults(), host: "cloud", fromSession: "orchestrator-1"}
				_, err := c.holdCloudOffloadSlot(context.Background())
				done <- err
			}()
			d.changeAfterRead(t, tc.settings)
			if err := lock.Release(); err != nil {
				t.Fatal(err)
			}
			if err := <-done; err == nil || ExitCode(err) != exitRefused || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("start = %v, want a refusal with %q", err, tc.want)
			}
		})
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
