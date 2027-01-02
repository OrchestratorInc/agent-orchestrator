package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestAutomationListFollowsAllPages(t *testing.T) {
	for _, enabled := range []string{"", "false", "true"} {
		for _, jsonOutput := range []bool{false, true} {
			t.Run(fmt.Sprintf("enabled=%s/json=%t", enabled, jsonOutput), func(t *testing.T) {
				cfg := setConfigEnv(t)
				requests := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/internal/telemetry/cli-invoked" {
						w.WriteHeader(http.StatusNoContent)
						return
					}
					requests++
					query := r.URL.Query()
					if r.Method != http.MethodGet || r.URL.Path != "/api/v1/automations" || query.Get("limit") != "100" || query.Get("projectId") != "project & one" || query.Get("enabled") != enabled || query.Has("enabled") != (enabled != "") {
						t.Errorf("unexpected request: %s %s", r.Method, r.URL)
					}
					start := (requests - 1) * 100
					wantCursor := ""
					if start > 0 {
						wantCursor = fmt.Sprintf("opaque+/%d=", start)
					}
					if query.Get("cursor") != wantCursor || requests > 2 {
						t.Errorf("unexpected cursor: %q on request %d", query.Get("cursor"), requests)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					page := automationListDTO{Automations: []automationDTO{}}
					for i := start; i < min(start+100, 101); i++ {
						page.Automations = append(page.Automations, automationDTO{ID: fmt.Sprintf("automation-%03d", i), ProjectID: "project & one", DisplayName: "Morning", Model: "capable", Effort: "high"})
					}
					if start+100 < 101 {
						page.NextCursor = fmt.Sprintf("opaque+/%d=", start+100)
					}
					_ = json.NewEncoder(w).Encode(page)
				}))
				t.Cleanup(server.Close)
				writeRunFileFor(t, cfg, server)
				args := []string{"automation", "list", "--project", "project & one"}
				if enabled != "" {
					args = append(args, "--enabled="+enabled)
				}
				if jsonOutput {
					args = append(args, "--json")
				}
				out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
				if err != nil || requests != 2 {
					t.Fatalf("requests=%d err=%v stderr=%s", requests, err, stderr)
				}
				var ids []string
				if jsonOutput {
					var envelope map[string]json.RawMessage
					if err := json.Unmarshal([]byte(out), &envelope); err != nil {
						t.Fatal(err)
					}
					if len(envelope) != 1 || envelope["automations"] == nil {
						t.Fatalf("unexpected JSON envelope: %s", out)
					}
					var items []automationDTO
					if err := json.Unmarshal(envelope["automations"], &items); err != nil {
						t.Fatal(err)
					}
					for _, item := range items {
						if item.Model != "capable" || item.Effort != "high" {
							t.Fatalf("model settings lost: %#v", item)
						}
						ids = append(ids, item.ID)
					}
				} else {
					for _, line := range strings.Split(strings.TrimSpace(out), "\n")[1:] {
						ids = append(ids, strings.Fields(line)[0])
					}
				}
				if len(ids) != 101 {
					t.Fatalf("got %d automations, want 101", len(ids))
				}
				for i, id := range ids {
					if want := fmt.Sprintf("automation-%03d", i); id != want {
						t.Fatalf("item %d = %q, want %q", i, id, want)
					}
				}
			})
		}
	}
}

func TestAutomationListPaginationFailures(t *testing.T) {
	for _, tc := range []struct {
		name   string
		pages  []string
		status int
		want   string
	}{
		{"first page error", []string{`{"message":"unavailable","code":"UNAVAILABLE","requestId":"req-list"}`}, http.StatusServiceUnavailable, "req-list"},
		{"later page error", []string{`{"automations":[{"id":"first"}],"nextCursor":"next"}`, `{"message":"unavailable","code":"UNAVAILABLE","requestId":"req-list"}`}, http.StatusServiceUnavailable, "req-list"},
		{"malformed later page", []string{`{"automations":[{"id":"first"}],"nextCursor":"next"}`, `{`}, http.StatusOK, "decode"},
		{"repeated cursor", []string{`{"automations":[],"nextCursor":"next"}`, `{"automations":[],"nextCursor":"next"}`}, http.StatusOK, "repeated cursor"},
		{"cursor cycle", []string{`{"automations":[],"nextCursor":"a"}`, `{"automations":[],"nextCursor":"b"}`, `{"automations":[],"nextCursor":"a"}`}, http.StatusOK, "repeated cursor"},
	} {
		for _, jsonOutput := range []bool{false, true} {
			t.Run(tc.name+"/json="+strconv.FormatBool(jsonOutput), func(t *testing.T) {
				cfg := setConfigEnv(t)
				requests := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/internal/telemetry/cli-invoked" {
						w.WriteHeader(http.StatusNoContent)
						return
					}
					requests++
					if requests > len(tc.pages) {
						t.Error("unexpected extra request")
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if requests == len(tc.pages) {
						w.WriteHeader(tc.status)
					}
					_, _ = io.WriteString(w, tc.pages[requests-1])
				}))
				t.Cleanup(server.Close)
				writeRunFileFor(t, cfg, server)
				out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "list", "--json="+strconv.FormatBool(jsonOutput))
				if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), tc.want) || out != "" || requests != len(tc.pages) {
					t.Fatalf("out=%q err=%v requests=%d", out, err, requests)
				}
			})
		}
	}
}

func TestAutomationListEmptyJSON(t *testing.T) {
	cfg := setConfigEnv(t)
	server, _ := automationServer(t, http.StatusOK, `{"automations":[]}`)
	writeRunFileFor(t, cfg, server)
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "list", "--json")
	if err != nil || strings.Join(strings.Fields(out), "") != `{"automations":[]}` {
		t.Fatalf("out=%s err=%v stderr=%s", out, err, stderr)
	}
}

// A Run now run stays marked manual when the CLI re-prints the list as JSON.
func TestAutomationListJSONKeepsManualLatestRun(t *testing.T) {
	cfg := setConfigEnv(t)
	server, _ := automationServer(t, http.StatusOK, `{"automations":[{"id":"automation-1","latestRun":{"id":"run-1","status":"running","scheduledFor":"2026-12-04T10:00:00Z","manual":true}}]}`)
	writeRunFileFor(t, cfg, server)
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "list", "--json")
	if err != nil {
		t.Fatalf("err=%v stderr=%s", err, stderr)
	}
	var got struct {
		Automations []struct {
			LatestRun map[string]any `json:"latestRun"`
		} `json:"automations"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Automations) != 1 || got.Automations[0].LatestRun["manual"] != true {
		t.Fatalf("manual lost from latestRun: %s", out)
	}
}

type automationCapture struct {
	method, path string
	body         []byte
}

func automationServer(t *testing.T, status int, response string) (*httptest.Server, *automationCapture) {
	t.Helper()
	capture := &automationCapture{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/telemetry/cli-invoked" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		capture.method, capture.path = r.Method, r.URL.Path
		capture.body, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, response)
	}))
	t.Cleanup(server.Close)
	return server, capture
}

// The CLI must remain a thin HTTP client and preserve camel-case wire fields.
func TestAutomationCreatePostsDaemonContract(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"automation-1","displayName":"Morning","enabled":true,"nextRunAt":"2026-08-26T03:30:00Z"}}`)
	writeRunFileFor(t, cfg, server)
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }}, "automation", "create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "Asia/Calcutta")
	if err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/automations" || out != "created automation automation-1 (Morning), next run "+time.Date(2026, 8, 26, 3, 30, 0, 0, time.UTC).Local().Format(time.RFC3339)+"\n" {
		t.Fatalf("request=%s %s output=%s", capture.method, capture.path, out)
	}
	var body map[string]any
	if err := json.Unmarshal(capture.body, &body); err != nil {
		t.Fatal(err)
	}
	if body["projectId"] != "demo" || body["displayName"] != "Morning" || body["cron"] != "0 9 * * *" {
		t.Fatalf("body=%s", capture.body)
	}
}

func TestAutomationCreateScratchpad(t *testing.T) {
	for _, tc := range []struct {
		name    string
		args    []string
		trigger string
		cron    string
	}{
		{"scheduled", []string{"--cron", "0 9 * * *", "--timezone", "UTC"}, "", "0 9 * * *"},
		{"called", []string{"--when-called"}, "call", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"a1","projectId":"","kind":"worker","harness":"codex","model":"gpt-5.6-sol","effort":"low","enabled":false}}`)
			writeRunFileFor(t, cfg, server)
			args := []string{"automation", "create", "--scratchpad", "--name", "Daily summary", "--prompt", "Summarize progress", "--harness", "codex", "--model", "gpt-5.6-sol", "--effort", "low", "--disabled", "--json"}
			out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append(args, tc.args...)...)
			if err != nil {
				t.Fatalf("create: %v stderr=%s", err, stderr)
			}
			if capture.method != http.MethodPost || capture.path != "/api/v1/automations" {
				t.Fatalf("request=%s %s", capture.method, capture.path)
			}
			var body map[string]any
			if err := json.Unmarshal(capture.body, &body); err != nil {
				t.Fatal(err)
			}
			if body["projectId"] != "" || body["kind"] != "worker" || body["harness"] != "codex" ||
				body["model"] != "gpt-5.6-sol" || body["effort"] != "low" || body["enabled"] != false {
				t.Fatalf("body=%s", capture.body)
			}
			trigger, _ := body["trigger"].(string)
			cron, _ := body["cron"].(string)
			if trigger != tc.trigger || cron != tc.cron {
				t.Fatalf("body=%s", capture.body)
			}
			var res automationEnvelopeDTO
			if err := json.Unmarshal([]byte(out), &res); err != nil || res.Automation.ProjectID != "" ||
				res.Automation.Model != "gpt-5.6-sol" || res.Automation.Effort != "low" {
				t.Fatalf("output=%q, decode err=%v", out, err)
			}
		})
	}
}

func TestAutomationCreateRequiresExplicitScope(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"neither", nil, "either --project or --scratchpad is required"},
		{"empty project", []string{"--project", ""}, "either --project or --scratchpad is required"},
		{"both", []string{"--project", "demo", "--scratchpad"}, "--project and --scratchpad cannot be used together"},
		{"both with empty project", []string{"--project", "", "--scratchpad"}, "--project and --scratchpad cannot be used together"},
		{"scratchpad false", []string{"--scratchpad=false"}, "either --project or --scratchpad is required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"a1"}}`)
			writeRunFileFor(t, cfg, server)
			args := []string{"automation", "create", "--name", "Daily summary", "--prompt", "Summarize progress", "--when-called", "--harness", "codex"}
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append(args, tc.args...)...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err=%v, want usage error %q", err, tc.want)
			}
			if capture.path != "" {
				t.Fatalf("unexpected daemon request: %s %s", capture.method, capture.path)
			}
		})
	}
}

func TestAutomationCreateDisabledShowsPaused(t *testing.T) {
	cfg := setConfigEnv(t)
	next := time.Date(2026, time.August, 26, 3, 30, 0, 0, time.UTC)
	server, _ := automationServer(t, http.StatusCreated, `{"automation":{"id":"automation-1","displayName":"Morning","enabled":false,"nextRunAt":"2026-08-26T03:30:00Z"}}`)
	writeRunFileFor(t, cfg, server)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	args := []string{"automation", "create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "UTC", "--disabled"}
	out, stderr, err := executeCLI(t, deps, args...)
	if err != nil || out != "created automation automation-1 (Morning), Paused\n" {
		t.Fatalf("create output=%q, stderr=%q, err=%v", out, stderr, err)
	}
	out, stderr, err = executeCLI(t, deps, append(args, "--json")...)
	if err != nil {
		t.Fatalf("create --json: %v stderr=%s", err, stderr)
	}
	var response automationEnvelopeDTO
	if err := json.Unmarshal([]byte(out), &response); err != nil || response.Automation.Enabled || !response.Automation.NextRunAt.Equal(next) {
		t.Fatalf("create --json output=%q, decode err=%v", out, err)
	}
}

func TestAutomationCreateWhenCalledPostsHookSettings(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"automation-1","displayName":"Triage","trigger":"call","hookKey":"k1"}}`)
	writeRunFileFor(t, cfg, server)
	readSecret := func(io.Reader) ([]byte, error) { return []byte("s3cret \n"), nil }
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }, ReadSecret: readSecret}, "automation", "create", "--project", "demo", "--name", "Triage", "--prompt", "Triage {{body.issue.title}}", "--when-called", "--hook-secret", "-", "--hook-signature-header", "X-Hub-Signature-256", "--filter", "body.action=opened", "--filter", "headers.X-GitHub-Event=issues", "--dedupe-key", "{{headers.X-GitHub-Delivery}}")
	if err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	if out != "created automation automation-1 (Triage), runs on POST /hooks/k1 at this machine's Remote access address\n" {
		t.Fatalf("output=%s", out)
	}
	var body map[string]any
	if err := json.Unmarshal(capture.body, &body); err != nil {
		t.Fatal(err)
	}
	filters, _ := body["hookFilters"].([]any)
	if body["trigger"] != "call" || body["timezone"] != nil || body["hookSecret"] != "s3cret " || body["hookSignatureHeader"] != "X-Hub-Signature-256" || len(filters) != 2 || body["hookDedupeKey"] != "{{headers.X-GitHub-Delivery}}" {
		t.Fatalf("body=%s", capture.body)
	}
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "create", "--project", "demo", "--name", "x", "--prompt", "y", "--when-called", "--cron", "0 9 * * *"); err == nil {
		t.Fatal("--when-called with --cron was accepted")
	}
}

func TestAutomationUpdateEmptyFilterClearsFilters(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusOK, `{"automation":{"id":"automation-1","displayName":"Triage","trigger":"call","hookKey":"k1"}}`)
	writeRunFileFor(t, cfg, server)
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "update", "automation-1", "--filter", ""); err != nil {
		t.Fatalf("update: %v stderr=%s", err, stderr)
	}
	if !strings.Contains(string(capture.body), `"hookFilters":[]`) {
		t.Fatalf("body=%s", capture.body)
	}
}

func TestAutomationGetPrintsHookSettings(t *testing.T) {
	cfg := setConfigEnv(t)
	server, _ := automationServer(t, http.StatusOK, `{"automation":{"id":"automation-1","displayName":"Triage","trigger":"call","hookKey":"k1","hookSecretSet":true,"hookSignatureHeader":"X-Hub-Signature-256","hookFilters":["body.action=opened"],"hookDedupeKey":"{{headers.X-GitHub-Delivery}}"}}`)
	writeRunFileFor(t, cfg, server)
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "get", "automation-1")
	if err != nil {
		t.Fatalf("get: %v stderr=%s", err, stderr)
	}
	for _, want := range []string{"Signature header: X-Hub-Signature-256", "Filter: body.action=opened", "Dedupe key: {{headers.X-GitHub-Delivery}}"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output=%s, missing %q", out, want)
		}
	}
}

func TestAutomationDeleteRequiresMatchingConfirmation(t *testing.T) {
	setConfigEnv(t)
	out, _, err := executeCLI(t, Deps{In: strings.NewReader("wrong\n")}, "automation", "delete", "automation-1")
	if err != nil || !strings.Contains(out, "aborted") {
		t.Fatalf("out=%s err=%v", out, err)
	}
}

func TestAutomationDeleteSendsDeleteAfterMatchingConfirmation(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, server)

	out, stderr, err := executeCLI(t, Deps{In: strings.NewReader("automation-1\n"), ProcessAlive: func(int) bool { return true }}, "automation", "delete", "automation-1")
	if err != nil {
		t.Fatalf("delete: %v stderr=%s", err, stderr)
	}
	if capture.method != http.MethodDelete || capture.path != "/api/v1/automations/automation-1" {
		t.Fatalf("request=%s %s", capture.method, capture.path)
	}
	if !strings.Contains(out, "deleted automation automation-1") {
		t.Fatalf("out=%s", out)
	}
}

func TestAutomationGetRequiresIDAsUsageError(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{}, "automation", "get")
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("err=%v exit=%d", err, ExitCode(err))
	}
}

func TestAutomationIntentMetadataWireContract(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/telemetry/cli-invoked" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		requests = append(requests, body)
		_ = json.NewEncoder(w).Encode(automationEnvelopeDTO{Automation: automationDTO{ID: "one", TemplateID: "daily_pr_review_v1", UseCase: "pr_review"}})
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "create", "--project", "demo", "--name", "Review", "--prompt", "Review", "--rrule", "FREQ=DAILY", "--timezone", "UTC", "--template-id", "daily_pr_review_v1", "--use-case", "pr_review", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, stderr)
	}
	if len(requests) != 1 || requests[0]["templateId"] != "daily_pr_review_v1" || requests[0]["useCase"] != "pr_review" || !strings.Contains(out, `"templateId": "daily_pr_review_v1"`) {
		t.Fatalf("request=%#v output=%s", requests, out)
	}
	_, stderr, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "update", "one", "--use-case", "other")
	if err != nil {
		t.Fatalf("%v: %s", err, stderr)
	}
	if len(requests) != 2 || requests[1]["useCase"] != "other" || len(requests[1]) != 1 {
		t.Fatalf("update request=%#v", requests)
	}
}

func TestAutomationRunPrintsNewRunID(t *testing.T) {
	for _, tc := range []struct {
		name   string
		args   []string
		status int
		body   string
		want   string
		exit   int
	}{
		{"text", nil, http.StatusAccepted, `{"run":{"id":"automation-run-1","automationId":"automation / 1","status":"pending","scheduledFor":"2026-12-02T09:00:00Z","attemptCount":0,"manual":true}}`, "queued run automation-run-1 for automation automation / 1\n", 0},
		{"json", []string{"--json"}, http.StatusAccepted, `{"run":{"id":"automation-run-1","automationId":"automation / 1","status":"pending","scheduledFor":"2026-12-02T09:00:00Z","attemptCount":0,"manual":true,"createdAt":"2026-12-02T09:00:01Z","updatedAt":"2026-12-02T13:30:00Z"}}`, `"id": "automation-run-1"`, 0},
		{"in progress", nil, http.StatusConflict, `{"error":"conflict","code":"AUTOMATION_RUN_IN_PROGRESS","message":"This automation already has a run in progress (automation-run-0)","requestId":"request-1"}`, "AUTOMATION_RUN_IN_PROGRESS", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/internal/telemetry/cli-invoked" {
					w.WriteHeader(http.StatusNoContent)
					return
				}
				requests++
				if r.Method != http.MethodPost || r.URL.EscapedPath() != "/api/v1/automations/automation%20%2F%201/run" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.EscapedPath())
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(server.Close)
			writeRunFileFor(t, cfg, server)
			out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"automation", "run", "automation / 1"}, tc.args...)...)
			if requests != 1 {
				t.Fatalf("requests=%d", requests)
			}
			if tc.exit != 0 {
				if err == nil || ExitCode(err) != tc.exit || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "automation-run-0") {
					t.Fatalf("err=%v exit=%d", err, ExitCode(err))
				}
				return
			}
			if err != nil || !strings.Contains(out, tc.want) {
				t.Fatalf("out=%q err=%v stderr=%s", out, err, stderr)
			}
			if tc.name == "text" && out != tc.want {
				t.Fatalf("out=%q want %q", out, tc.want)
			}
			if tc.name == "json" && (!strings.Contains(out, `"createdAt": "2026-12-02T09:00:01Z"`) || !strings.Contains(out, `"updatedAt": "2026-12-02T13:30:00Z"`)) {
				t.Fatalf("out=%q, want the run's createdAt and updatedAt", out)
			}
		})
	}
}

func TestAutomationRunRequiresOneID(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "run")
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("err=%v exit=%d", err, ExitCode(err))
	}
}

func TestAutomationCreateSendsModelAndEffort(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"automation-1","displayName":"Morning","nextRunAt":"2026-08-26T03:30:00Z"}}`)
	writeRunFileFor(t, cfg, server)
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }}, "automation", "create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "Asia/Calcutta", "--model", " gpt-5.6-sol ", "--effort", " high "); err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	var body map[string]any
	if err := json.Unmarshal(capture.body, &body); err != nil {
		t.Fatal(err)
	}
	if body["model"] != "gpt-5.6-sol" || body["effort"] != "high" {
		t.Fatalf("body=%s", capture.body)
	}
}

func TestAutomationCreateOmitsUnsetModelAndEffort(t *testing.T) {
	cfg := setConfigEnv(t)
	server, capture := automationServer(t, http.StatusCreated, `{"automation":{"id":"automation-1","displayName":"Morning","nextRunAt":"2026-08-26T03:30:00Z"}}`)
	writeRunFileFor(t, cfg, server)
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }}, "automation", "create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "Asia/Calcutta"); err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	var body map[string]any
	if err := json.Unmarshal(capture.body, &body); err != nil {
		t.Fatal(err)
	}
	if _, ok := body["model"]; ok {
		t.Fatalf("model sent without --model: body=%s", capture.body)
	}
	if _, ok := body["effort"]; ok {
		t.Fatalf("effort sent without --effort: body=%s", capture.body)
	}
}

// update sends model/effort only when the flag is given, so an omitted flag
// keeps the stored value and an empty value clears it to the agent default.
func TestAutomationUpdateModelAndEffort(t *testing.T) {
	cases := []struct {
		name       string
		args       []string
		wantModel  any
		wantEffort any
	}{
		{name: "set", args: []string{"--model", " sonnet ", "--effort", " low "}, wantModel: "sonnet", wantEffort: "low"},
		{name: "keep when omitted", args: []string{"--name", "Renamed"}, wantModel: nil, wantEffort: nil},
		{name: "set model only keeps effort", args: []string{"--model", "opus"}, wantModel: "opus", wantEffort: nil},
		{name: "clear", args: []string{"--model", "", "--effort", ""}, wantModel: "", wantEffort: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, capture := automationServer(t, http.StatusOK, `{"automation":{"id":"automation-1","displayName":"Morning"}}`)
			writeRunFileFor(t, cfg, server)
			args := append([]string{"automation", "update", "automation-1"}, tc.args...)
			if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...); err != nil {
				t.Fatalf("update: %v stderr=%s", err, stderr)
			}
			if capture.method != http.MethodPatch {
				t.Fatalf("method=%s", capture.method)
			}
			var body map[string]any
			if err := json.Unmarshal(capture.body, &body); err != nil {
				t.Fatal(err)
			}
			for key, want := range map[string]any{"model": tc.wantModel, "effort": tc.wantEffort} {
				got, ok := body[key]
				if want == nil {
					if ok {
						t.Fatalf("%s sent when omitted: body=%s", key, capture.body)
					}
					continue
				}
				if !ok || got != want {
					t.Fatalf("%s=%v (present=%t), want %q: body=%s", key, got, ok, want, capture.body)
				}
			}
		})
	}
}

func TestAutomationContinueSessionFlag(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want any
	}{
		{name: "create fresh by default", args: []string{"create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "UTC"}},
		{name: "create continuing", args: []string{"create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "UTC", "--continue-session"}, want: true},
		{name: "update keeps when omitted", args: []string{"update", "automation-1", "--name", "Renamed"}},
		{name: "update continuing", args: []string{"update", "automation-1", "--continue-session"}, want: true},
		{name: "update fresh", args: []string{"update", "automation-1", "--continue-session=false"}, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, capture := automationServer(t, http.StatusOK, `{"automation":{"id":"automation-1","displayName":"Morning"}}`)
			writeRunFileFor(t, cfg, server)
			if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }}, append([]string{"automation"}, tc.args...)...); err != nil {
				t.Fatalf("%v: %v stderr=%s", tc.args, err, stderr)
			}
			var body map[string]any
			if err := json.Unmarshal(capture.body, &body); err != nil {
				t.Fatal(err)
			}
			if got, ok := body["continueSession"]; got != tc.want || (tc.want == nil && ok) {
				t.Fatalf("continueSession=%v (present=%t), want %v: body=%s", got, ok, tc.want, capture.body)
			}
		})
	}
}

// The daemon owns effort checks: create and update print its refusal as-is.
func TestAutomationEffortSurfacesDaemonRefusal(t *testing.T) {
	const refusal = `{"error":"invalid","code":"UNSUPPORTED_EFFORT","message":"unsupported model effort for harness \"aider\": effort is only supported for codex","requestId":"req-1"}`
	for name, args := range map[string][]string{
		"create": {"automation", "create", "--project", "demo", "--name", "Morning", "--prompt", "Review", "--cron", "0 9 * * *", "--timezone", "UTC", "--harness", "aider", "--effort", "turbo"},
		"update": {"automation", "update", "automation-1", "--effort", "turbo"},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, _ := automationServer(t, http.StatusBadRequest, refusal)
			writeRunFileFor(t, cfg, server)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Now: func() time.Time { return time.Now() }}, args...)
			if err == nil || ExitCode(err) != 1 {
				t.Fatalf("err=%v exit=%d, want daemon error exit 1", err, ExitCode(err))
			}
			if !strings.Contains(err.Error(), "UNSUPPORTED_EFFORT") || !strings.Contains(err.Error(), `effort is only supported for codex`) {
				t.Fatalf("err=%v, want the daemon's UNSUPPORTED_EFFORT message", err)
			}
		})
	}
}

func TestAutomationGetPrintsModelAndEffort(t *testing.T) {
	cases := []struct {
		name, response string
		want, absent   []string
	}{
		{name: "scheduled with both", response: `{"automation":{"id":"automation-1","displayName":"Morning","rrule":"FREQ=DAILY","timezone":"UTC","model":"gpt-5.6-sol","effort":"high"}}`, want: []string{"Model: gpt-5.6-sol\n", "Effort: high\n", "Each run: Starts fresh\n", "Prompt: "}},
		{name: "called with model only", response: `{"automation":{"id":"automation-1","displayName":"Triage","trigger":"call","hookKey":"k1","model":"sonnet"}}`, want: []string{"Model: sonnet\n"}, absent: []string{"Effort:"}},
		{name: "unset", response: `{"automation":{"id":"automation-1","displayName":"Morning","rrule":"FREQ=DAILY","timezone":"UTC"}}`, absent: []string{"Model:", "Effort:"}},
		{name: "called continuing", response: `{"automation":{"id":"automation-1","displayName":"Triage","trigger":"call","hookKey":"k1","continueSession":true}}`, want: []string{"Each run: Continues the last run\n"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			server, _ := automationServer(t, http.StatusOK, tc.response)
			writeRunFileFor(t, cfg, server)
			out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "automation", "get", "automation-1")
			if err != nil {
				t.Fatalf("get: %v stderr=%s", err, stderr)
			}
			for _, want := range tc.want {
				if !strings.Contains(out, want) {
					t.Fatalf("output=%s, missing %q", out, want)
				}
			}
			for _, absent := range tc.absent {
				if strings.Contains(out, absent) {
					t.Fatalf("output=%s, unexpected %q", out, absent)
				}
			}
		})
	}
}

// A stored next occurrence is not a promise to dispatch a paused schedule.
func TestAutomationScheduleDisplay(t *testing.T) {
	next := time.Date(2026, time.December, 3, 9, 0, 0, 0, time.UTC)
	nextText := next.Local().Format(time.RFC3339)
	for _, tc := range []struct {
		name        string
		trigger     string
		enabled     bool
		wantList    string
		wantDetails string
	}{
		{"paused", "schedule", false, "Paused", "Next run: Paused\n"},
		{"scheduled", "schedule", true, nextText, "Next run: " + nextText + "\n"},
		{"called", "call", true, "when called", "Runs: when called at POST /hooks/key\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			item := automationDTO{
				ID: "automation-1", ProjectID: "demo", DisplayName: "Morning",
				Trigger: tc.trigger, Enabled: tc.enabled, NextRunAt: next, HookKey: "key",
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/internal/telemetry/cli-invoked":
					w.WriteHeader(http.StatusNoContent)
				case "/api/v1/automations":
					_ = json.NewEncoder(w).Encode(automationListDTO{Automations: []automationDTO{item}})
				case "/api/v1/automations/automation-1":
					_ = json.NewEncoder(w).Encode(automationEnvelopeDTO{Automation: item})
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(server.Close)
			writeRunFileFor(t, cfg, server)
			deps := Deps{ProcessAlive: func(int) bool { return true }}
			run := func(args ...string) string {
				t.Helper()
				out, stderr, err := executeCLI(t, deps, append([]string{"automation"}, args...)...)
				if err != nil {
					t.Fatalf("%v: %v stderr=%s", args, err, stderr)
				}
				return out
			}
			list := run("list")
			if !strings.Contains(list, tc.wantList) || (!tc.enabled && strings.Contains(list, nextText)) {
				t.Errorf("list output = %q; want %q and no next-run time when paused", list, tc.wantList)
			}
			details := run("get", item.ID)
			if !strings.Contains(details, tc.wantDetails) || (!tc.enabled && strings.Contains(details, nextText)) {
				t.Errorf("get output = %q; want %q and no next-run time when paused", details, tc.wantDetails)
			}
			var listed automationListDTO
			if err := json.Unmarshal([]byte(run("list", "--json")), &listed); err != nil || len(listed.Automations) != 1 {
				t.Fatalf("list JSON = %#v, err = %v", listed, err)
			}
			var detail automationEnvelopeDTO
			if err := json.Unmarshal([]byte(run("get", item.ID, "--json")), &detail); err != nil {
				t.Fatal(err)
			}
			for _, got := range []automationDTO{listed.Automations[0], detail.Automation} {
				if got.Enabled != tc.enabled || !got.NextRunAt.Equal(next) || got.Trigger != tc.trigger {
					t.Errorf("JSON changed schedule state: %#v", got)
				}
			}
		})
	}
}
