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
		{"empty artifact", []string{"report", "--artifact="}},
		{"invalid created PR", []string{"report", "--pr-created", "git://github.com/o/r/pull/1"}},
		{"invalid reviewed PR host", []string{"report", "--pr-reviewed", "https://example.com/o/r/pull/1"}},
		{"invalid PR path", []string{"report", "--pr-created", "https://github.com/o/r/issues/1"}},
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
		{name: "needs input", args: []string{"report", "--needs-input", "--note", "x"}, want: reportAPIRequest{SessionID: "worker-1", State: "needs_input", Note: "x"}},
		{name: "stuck", args: []string{"report", "--stuck", "--note", "x"}, want: reportAPIRequest{SessionID: "worker-1", State: "stuck", Note: "x"}},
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

func TestSubscribeAndExternalWatchUsage(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "orch-1")
	tests := []struct {
		name string
		args []string
	}{
		{"no connector", []string{"subscribe", "--query", "is:pr"}},
		{"no query", []string{"subscribe", "github"}},
		{"interval too long", []string{"subscribe", "github", "--query", "o/r#1", "--interval", "48h"}},
		{"cancel without id", []string{"subscribe", "cancel"}},
		{"external without subject", []string{"follow-up", "watch", "--external", "any", "check it"}},
		{"external subject without connector", []string{"follow-up", "watch", "--external", "any", "--subject", "o/r#1", "check it"}},
		{"external with state", []string{"follow-up", "watch", "--external", "any", "--subject", "github:o/r#1", "--state", "done", "check it"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := executeCLI(t, Deps{}, tc.args...)
			if err == nil || ExitCode(err) != 2 {
				t.Fatalf("err=%v exit=%d", err, ExitCode(err))
			}
		})
	}
	t.Run("ls without session or project", func(t *testing.T) {
		t.Setenv("AO_SESSION_ID", "")
		_, _, err := executeCLI(t, Deps{}, "subscribe", "ls")
		if err == nil || ExitCode(err) != 2 {
			t.Fatalf("err=%v exit=%d", err, ExitCode(err))
		}
	})
}

func TestSubscribeAndExternalWatchRequests(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "orch-1")
	tests := []struct {
		name     string
		args     []string
		path     string
		response string
		want     map[string]any
		wantOut  string
	}{
		{
			name: "query subscription", args: []string{"subscribe", "github", "--query", "is:pr is:open review-requested:@me", "--interval", "5m"},
			path: "/api/v1/sessions/orch-1/subscriptions", response: `{"id":"sub_1","items":[{"ref":"o/r#412"},{"ref":"o/r#418"},{"ref":"o/r#420"}]}`,
			want:    map[string]any{"connector": "github", "query": "is:pr is:open review-requested:@me", "intervalSeconds": float64(300)},
			wantOut: "sub_1 watching 3 items: o/r#412, o/r#418, o/r#420",
		},
		{
			name: "existing item subscription", args: []string{"subscribe", "github", "--query", "o/r#412", "--changes", "commits_pushed, thread_resolved"},
			path: "/api/v1/sessions/orch-1/subscriptions", response: `{"id":"sub_2","existing":true,"items":[{"ref":"o/r#412"}]}`,
			want:    map[string]any{"connector": "github", "query": "o/r#412", "changes": []any{"commits_pushed", "thread_resolved"}},
			wantOut: "sub_2 already watching 1 item: o/r#412",
		},
		{
			name: "external watch", args: []string{"follow-up", "watch", "--external", "commits_pushed,thread_resolved", "--subject", "github:o/r#412", "--timeout", "3h", "Check", "the", "fixes"},
			path: "/api/v1/sessions/orch-1/follow-ups", response: `{"id":"fu_1","status":"open","matchSource":"external","kinds":"commits_pushed,thread_resolved","subject":"github:o/r#412","instruction":"Check the fixes"}`,
			want:    map[string]any{"external": "commits_pushed,thread_resolved", "subject": "github:o/r#412", "timeoutSeconds": float64(10800), "instruction": "Check the fixes"},
			wantOut: "fu_1  open  when github:o/r#412 has commits_pushed,thread_resolved  Check the fixes",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var got map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == tc.path {
					_ = json.NewDecoder(r.Body).Decode(&got)
				}
				w.WriteHeader(http.StatusCreated)
				_, _ = io.WriteString(w, tc.response)
			}))
			defer srv.Close()
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("request=%v want=%v", got, tc.want)
			}
			if strings.TrimSpace(out) != tc.wantOut {
				t.Fatalf("output=%q want=%q", out, tc.wantOut)
			}
		})
	}
}
