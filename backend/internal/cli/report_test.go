package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestReportValidation(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "worker-1")
	long := strings.Repeat("x", 1001)
	tests := []struct {
		name string
		args []string
	}{
		{"empty", []string{"report"}},
		{"legacy positional status", []string{"report", "working"}},
		{"state missing note", []string{"report", "--done"}},
		{"mutually exclusive states", []string{"report", "--done", "--stuck", "--note", "x"}},
		{"free form with note", []string{"report", "hello", "--note", "x"}},
		{"free form with empty note flag", []string{"report", "hello", "--note="}},
		{"free form with state", []string{"report", "hello", "--done", "--note", "x"}},
		{"free form with output", []string{"report", "hello", "--artifact", "ref"}},
		{"note with output only", []string{"report", "--note", "x", "--artifact", "ref"}},
		{"free form too long", []string{"report", long}},
		{"note too long", []string{"report", "--checkpoint", "--note", long}},
		{"done note too long", []string{"report", "--done", "--note", strings.Repeat("x", 4001)}},
		{"empty artifact", []string{"report", "--artifact="}},
		{"blocked with done", []string{"report", "--blocked", "--done", "--note", "x"}},
		{"for without waiting", []string{"report", "--done", "--for", "10m", "--note", "x"}},
		{"for not a duration", []string{"report", "--waiting", "--for", "soon", "--note", "x"}},
		{"for under a minute", []string{"report", "--waiting", "--for", "30s", "--note", "x"}},
		{"for over a day", []string{"report", "--waiting", "--for", "25h", "--note", "x"}},
		{"invalid created PR", []string{"report", "--pr-created", "git://github.com/o/r/pull/1"}},
		{"invalid reviewed PR host", []string{"report", "--pr-reviewed", "https://example.com/o/r/pull/1"}},
		{"invalid PR path", []string{"report", "--pr-created", "https://github.com/o/r/issues/1"}},
		{"needs input that asks nothing", []string{"report", "--needs-input", "--note", "#11218 complete, MERGEABLE"}},
		{"unknown audience", []string{"report", "--needs-input", "--note", "A or B?", "--for", "team"}},
		{"audience on a checkpoint", []string{"report", "--checkpoint", "--note", "x", "--for", "user"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := executeCLI(t, Deps{}, tc.args...)
			if err == nil || ExitCode(err) != 2 {
				t.Fatalf("err=%v exit=%d", err, ExitCode(err))
			}
		})
	}
}

func TestReportModesAndBoundaries(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "worker-1")
	pr1 := "https://github.com/o/r/pull/12"
	pr2 := "http://github.com/o/r/pull/13"
	tests := []struct {
		name string
		args []string
		want reportAPIRequest
	}{
		{name: "free form", args: []string{"report", "hello", "world"}, want: reportAPIRequest{SessionID: "worker-1", Message: "hello world"}},
		{name: "free form boundary", args: []string{"report", strings.Repeat("界", 1000)}, want: reportAPIRequest{SessionID: "worker-1", Message: strings.Repeat("界", 1000)}},
		{name: "output only repeated", args: []string{"report", "--artifact", "one", "--artifact", "two", "--pr-created", pr1, "--pr-reviewed", pr2}, want: reportAPIRequest{SessionID: "worker-1", Outputs: []reportAPIOutput{{Kind: "artifact", Reference: "one"}, {Kind: "artifact", Reference: "two"}, {Kind: "pr_created", Reference: pr1}, {Kind: "pr_reviewed", Reference: pr2}}}},
		{name: "GitLab merge request", args: []string{"report", "--pr-created", "https://gitlab.com/team/app/-/merge_requests/4"}, want: reportAPIRequest{SessionID: "worker-1", Outputs: []reportAPIOutput{{Kind: "pr_created", Reference: "https://gitlab.com/team/app/-/merge_requests/4"}}}},
		{name: "checkpoint with output", args: []string{"report", "--checkpoint", "--note", "x", "--artifact", "opaque://anything"}, want: reportAPIRequest{SessionID: "worker-1", State: "checkpoint", Note: "x", Outputs: []reportAPIOutput{{Kind: "artifact", Reference: "opaque://anything"}}}},
		{name: "needs input", args: []string{"report", "--needs-input", "--note", "x?"}, want: reportAPIRequest{SessionID: "worker-1", State: "needs_input", Note: "x?"}},
		{name: "needs input for the user", args: []string{"report", "--needs-input", "--note", "A or B?", "--for", "user"}, want: reportAPIRequest{SessionID: "worker-1", State: "needs_input", Note: "A or B?", For: "user"}},
		{name: "stuck for the orchestrator", args: []string{"report", "--stuck", "--note", "x", "--for", "orchestrator"}, want: reportAPIRequest{SessionID: "worker-1", State: "stuck", Note: "x", For: "orchestrator"}},
		{name: "blocked for the user", args: []string{"report", "--blocked", "--note", "Key?", "--for", "user"}, want: reportAPIRequest{SessionID: "worker-1", State: "blocked", Note: "Key?", For: "user"}},
		{name: "stuck", args: []string{"report", "--stuck", "--note", "x"}, want: reportAPIRequest{SessionID: "worker-1", State: "stuck", Note: "x"}},
		{name: "blocked", args: []string{"report", "--blocked", "--note", "x"}, want: reportAPIRequest{SessionID: "worker-1", State: "blocked", Note: "x"}},
		{name: "waiting for a duration", args: []string{"report", "--waiting", "--for", "20m", "--note", "CI"}, want: reportAPIRequest{SessionID: "worker-1", State: "waiting", Note: "CI", WaitingFor: "20m"}},
		{name: "done closing a follow-up", args: []string{"report", "--done", "--follow-up", "fu-1", "--note", "x"}, want: reportAPIRequest{SessionID: "worker-1", State: "done", Note: "x", FollowUpID: "fu-1"}},
		{name: "done without output", args: []string{"report", "--done", "--note", strings.Repeat("x", 1000)}, want: reportAPIRequest{SessionID: "worker-1", State: "done", Note: strings.Repeat("x", 1000)}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var got reportAPIRequest
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v1/reports" {
					_ = json.NewDecoder(r.Body).Decode(&got)
				}
				w.WriteHeader(http.StatusCreated)
				_, _ = io.WriteString(w, `{"id":"rpt_1"}`)
			}))
			defer srv.Close()
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("request=%+v want=%+v", got, tc.want)
			}
		})
	}
}

func TestReportPreservesAPIEnvelopeAsRuntimeError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "worker-1")
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"message":"bad report","code":"INVALID_REPORT","requestId":"req-7"}`)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "report", "hello")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "bad report (INVALID_REPORT) [request req-7]") {
		t.Fatalf("err=%v", err)
	}
}

// An orchestrator hands a worker's question to the user.
func TestSessionEscalatePostsToTheSession(t *testing.T) {
	cfg := setConfigEnv(t)
	var path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			path = r.URL.Path
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "escalate", "immybot-268")
	if err != nil {
		t.Fatal(err)
	}
	if path != "/api/v1/sessions/immybot-268/escalate" || !strings.Contains(out, "handed to the user") {
		t.Fatalf("path = %q, out = %q", path, out)
	}
}
