package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

const prMergeTestURL = "https://github.com/acme/widgets/pull/42"
const prMergeTestHeadSHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func TestPRMergePostsToDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"ok":true,"prNumber":42,"method":"squash"}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "pr", "merge", "#42", "--url", "  "+prMergeTestURL+"  ", "--expected-head-sha", "  "+prMergeTestHeadSHA+"  ")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/prs/42/merge" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	var request struct {
		PRURL           string `json:"prUrl"`
		ExpectedHeadSHA string `json:"expectedHeadSha"`
		Admin           bool   `json:"admin"`
	}
	if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
		t.Fatalf("decode merge request: %v", err)
	}
	if request.Admin || request.PRURL != prMergeTestURL || request.ExpectedHeadSHA != prMergeTestHeadSHA {
		t.Fatalf("merge request = %#v, want the supplied PR URL and reviewed head SHA", request)
	}
	if !strings.Contains(out, "merged PR #42 using squash") {
		t.Fatalf("stdout = %q", out)
	}
}

func TestPRAdminMergeRequiresConfirmedAccess(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		allowed bool
	}{
		{"allowed", http.StatusOK, true},
		{"denied", http.StatusOK, false},
		{"unavailable", http.StatusForbidden, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var merged atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.Method + " " + r.URL.Path {
				case cliInvokedRequest:
					w.WriteHeader(http.StatusNoContent)
				case "GET /api/v1/prs/42/merge-access":
					if r.URL.Query().Get("prUrl") != prMergeTestURL {
						t.Errorf("unexpected access query: %s", r.URL.RawQuery)
					}
					w.WriteHeader(tc.status)
					_ = json.NewEncoder(w).Encode(map[string]bool{"canMergeAsAdmin": tc.allowed})
				case "POST /api/v1/prs/42/merge":
					merged.Store(true)
					var req mergePRRequest
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !req.Admin || req.PRURL != prMergeTestURL || req.ExpectedHeadSHA != prMergeTestHeadSHA {
						t.Errorf("unexpected merge request: %+v, err=%v", req, err)
					}
					_, _ = w.Write([]byte(`{"ok":true,"prNumber":42}`))
				default:
					t.Errorf("unexpected request: %s %s", r.Method, r.URL)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, aliveDeps(), "pr", "merge", "42", "--admin", "--url", prMergeTestURL, "--expected-head-sha", prMergeTestHeadSHA)
			if (err == nil) != tc.allowed || merged.Load() != tc.allowed {
				t.Fatalf("allowed=%t, merge sent=%t, err=%v", tc.allowed, merged.Load(), err)
			}
		})
	}
}

func TestPRMergeOmitsMissingMethodFromOutput(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{"ok":true,"prNumber":42}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "pr", "merge", "42", "--url", prMergeTestURL, "--expected-head-sha", prMergeTestHeadSHA)
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if out != "merged PR #42\n" {
		t.Fatalf("stdout = %q, want %q", out, "merged PR #42\n")
	}
}

func TestPRMergeReportsMergeQueue(t *testing.T) {
	for name, tc := range map[string]struct{ body, want string }{
		"with position":    {`{"ok":true,"prNumber":42,"method":"squash","state":"open","queue":{"state":"queued","position":3}}`, "added PR #42 to the merge queue at position 3\n"},
		"without position": {`{"ok":true,"prNumber":42,"method":"squash","state":"open","queue":{"state":"queued","position":0}}`, "added PR #42 to the merge queue\n"},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, _ := reviewServer(t, http.StatusOK, tc.body)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, aliveDeps(), "pr", "merge", "42", "--url", prMergeTestURL, "--expected-head-sha", prMergeTestHeadSHA)
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if out != tc.want {
				t.Fatalf("stdout = %q, want %q", out, tc.want)
			}
		})
	}
}

func TestPRMergeRejectsInvalidNumber(t *testing.T) {
	setConfigEnv(t)

	for _, number := range []string{"0", "-1", "abc", "#"} {
		t.Run(number, func(t *testing.T) {
			_, _, err := executeCLI(t, aliveDeps(), "pr", "merge", number)
			if got := ExitCode(err); got != 2 {
				t.Fatalf("exit code = %d, want 2; err=%v", got, err)
			}
		})
	}
}

func TestPRMergeRequiresExactlyOneArgument(t *testing.T) {
	setConfigEnv(t)

	for _, args := range [][]string{
		{"pr", "merge"},
		{"pr", "merge", "42", "43"},
	} {
		_, _, err := executeCLI(t, aliveDeps(), args...)
		if got := ExitCode(err); got != 2 {
			t.Fatalf("args = %v, exit code = %d, want 2; err=%v", args, got, err)
		}
	}
}

func TestPRMergeRequiresURLAndReviewedHead(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
	}{
		{name: "both missing"},
		{name: "head missing", args: []string{"--url", prMergeTestURL}},
		{name: "URL missing", args: []string{"--expected-head-sha", prMergeTestHeadSHA}},
		{name: "blank URL", args: []string{"--url", " \t", "--expected-head-sha", prMergeTestHeadSHA}},
		{name: "blank head", args: []string{"--url", prMergeTestURL, "--expected-head-sha", " \t"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var mergeRequests atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v1/prs/42/merge" {
					mergeRequests.Add(1)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"prNumber":42}`))
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			args := append([]string{"pr", "merge", "42"}, tc.args...)
			out, _, err := executeCLI(t, aliveDeps(), args...)
			if got := ExitCode(err); got != 2 {
				t.Fatalf("exit code = %d, want 2; err=%v", got, err)
			}
			if mergeRequests.Load() != 0 || strings.Contains(out, "merged PR") {
				t.Fatalf("invalid invocation reached merge or reported success: merge requests=%d stdout=%q", mergeRequests.Load(), out)
			}
		})
	}
}

func TestPRMergeHelpExplainsRequiredFlags(t *testing.T) {
	setConfigEnv(t)
	out, errOut, err := executeCLI(t, aliveDeps(), "pr", "merge", "--help")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{"--url", "--expected-head-sha"} {
		if !strings.Contains(out, want) {
			t.Fatalf("help = %q, want %q", out, want)
		}
	}
}

func TestPRMergeSurfacesDaemonError(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		message string
		code    string
	}{
		{name: "not mergeable", status: http.StatusConflict, message: "PR is not mergeable", code: "PR_NOT_MERGEABLE"},
		{name: "changed head", status: http.StatusConflict, message: "PR head changed; refresh before merging", code: "PR_HEAD_CHANGED"},
		{name: "preconditions", status: http.StatusUnprocessableEntity, message: "PR merge preconditions are not met", code: "PR_PRECONDITIONS_UNMET"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			body, err := json.Marshal(map[string]string{"message": tc.message, "code": tc.code, "requestId": "req-1"})
			if err != nil {
				t.Fatal(err)
			}
			srv, capture := reviewServer(t, tc.status, string(body))
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, aliveDeps(), "pr", "merge", "42", "--url", prMergeTestURL, "--expected-head-sha", prMergeTestHeadSHA)
			if got := ExitCode(err); got != 1 {
				t.Fatalf("exit code = %d, want 1; err=%v", got, err)
			}
			for _, want := range []string{tc.message, tc.code, "req-1"} {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("err = %q, want %q", err, want)
				}
			}
			if capture.method != http.MethodPost || capture.path != "/api/v1/prs/42/merge" || strings.Contains(out, "merged PR") {
				t.Fatalf("failed merge request = %s; stdout=%q", capture.method, out)
			}
		})
	}
}

func TestPRResolveCommentsPostsIDs(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"ok":true,"resolved":2}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "pr", "resolve-comments", "42", "thread-1", "thread-2")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/prs/42/resolve-comments" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	var req resolveCommentsRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if len(req.CommentIDs) != 2 || req.CommentIDs[0] != "thread-1" || req.CommentIDs[1] != "thread-2" {
		t.Fatalf("comment ids = %v", req.CommentIDs)
	}
	if !strings.Contains(out, "resolved 2 review thread(s) on PR #42") {
		t.Fatalf("stdout = %q", out)
	}
}

func TestPRResolveCommentsAllowsNoIDs(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"ok":true,"resolved":3}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, aliveDeps(), "pr", "resolve-comments", "42"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if strings.TrimSpace(capture.body) != "{}" {
		t.Fatalf("body = %q, want {}", capture.body)
	}
}

func TestPRResolveCommentsRequiresPRNumber(t *testing.T) {
	setConfigEnv(t)

	_, _, err := executeCLI(t, aliveDeps(), "pr", "resolve-comments")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2; err=%v", got, err)
	}
}

func TestPRWatchCreateListAndCancel(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "ao-9")
	var lastMethod, lastPath, lastBody, lastQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method+" "+r.URL.Path == cliInvokedRequest {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		lastMethod, lastPath, lastQuery = r.Method, r.URL.Path, r.URL.RawQuery
		var raw map[string]any
		_ = json.NewDecoder(r.Body).Decode(&raw)
		if b, err := json.Marshal(raw); err == nil {
			lastBody = string(b)
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/ao-9/pr/subscriptions":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"subscription":{"id":"sub_42","sessionId":"ao-9","prUrl":"https://github.com/acme/widgets/pull/42","prNumber":42,"events":["ci_passed","approved"],"note":"Merge once green","status":"active"},"currentState":{"ci":"pending","review":"none","mergeability":"unknown"},"next":"Subscription active. End your turn now."}`))
		case "GET /api/v1/sessions/ao-9/pr/subscriptions":
			_, _ = w.Write([]byte(`{"subscriptions":[{"id":"sub_42","sessionId":"ao-9","prUrl":"https://github.com/acme/widgets/pull/42","prNumber":42,"events":["ci_passed","approved"],"note":"Merge once green","status":"active"}]}`))
		case "DELETE /api/v1/sessions/ao-9/pr/subscriptions/sub_42":
			_, _ = w.Write([]byte(`{"subscription":{"id":"sub_42","sessionId":"ao-9","prUrl":"https://github.com/acme/widgets/pull/42","prNumber":42,"events":["ci_passed","approved"],"status":"canceled"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "pr", "watch", "--on", "ci_passed,approved", "--pr", "42", "--note", "Merge once green")
	if err != nil {
		t.Fatalf("pr watch error: %v stderr=%s", err, errOut)
	}
	if lastMethod != http.MethodPost || lastPath != "/api/v1/sessions/ao-9/pr/subscriptions" {
		t.Fatalf("watch request = %s %s", lastMethod, lastPath)
	}
	if !strings.Contains(lastBody, `"ci_passed"`) || !strings.Contains(lastBody, `"approved"`) || !strings.Contains(out, "sub_42") {
		t.Fatalf("body=%s stdout=%q", lastBody, out)
	}

	out, errOut, err = executeCLI(t, aliveDeps(), "pr", "watch", "ls", "--all")
	if err != nil {
		t.Fatalf("pr watch ls error: %v stderr=%s", err, errOut)
	}
	if lastMethod != http.MethodGet || lastQuery != "all=true" || !strings.Contains(out, "sub_42") {
		t.Fatalf("ls method=%s query=%q stdout=%q", lastMethod, lastQuery, out)
	}

	out, errOut, err = executeCLI(t, aliveDeps(), "pr", "watch", "cancel", "sub_42")
	if err != nil {
		t.Fatalf("pr watch cancel error: %v stderr=%s", err, errOut)
	}
	if lastMethod != http.MethodDelete || lastPath != "/api/v1/sessions/ao-9/pr/subscriptions/sub_42" || !strings.Contains(out, "canceled PR watch sub_42") {
		t.Fatalf("cancel method=%s path=%s stdout=%q", lastMethod, lastPath, out)
	}
}

func TestPRWatchRefusesCloud(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "ao-9")
	for _, args := range [][]string{{"pr", "watch", "--on", "ci_finished"}, {"pr", "watch", "ls"}, {"pr", "watch", "cancel", "sub_1"}} {
		if _, _, err := executeCLI(t, aliveDeps(), append(args, "--host", "cloud")...); ExitCode(err) != 2 || !strings.Contains(err.Error(), "not available for Orchestrator Cloud") {
			t.Fatalf("%v: %v", args, err)
		}
	}
	if _, _, err := executeCLI(t, aliveDeps(), "pr", "watch", "--session", "ao-9", "--on", "CI_PASSED,ci_pas"); ExitCode(err) != 2 || !strings.Contains(err.Error(), `"ci_pas"`) {
		t.Fatalf("unknown event: %v", err)
	}
}
