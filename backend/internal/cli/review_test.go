package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"
)

// reviewCapture records the method/path/body of the request the CLI made.
type reviewCapture struct {
	method string
	path   string
	query  string
	body   string
}

func reviewServer(t *testing.T, status int, respBody string) (*httptest.Server, *reviewCapture) {
	t.Helper()
	capture := &reviewCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		capture.method = r.Method
		capture.path = r.URL.Path
		capture.query = r.URL.RawQuery
		capture.body = string(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, respBody)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

func aliveDeps() Deps { return Deps{ProcessAlive: func(int) bool { return true }} }

// setReviewEnv is setConfigEnv for review commands, which default to the
// calling AO session: it clears inherited session ids so the suite stays
// hermetic when it runs inside an AO worker or reviewer.
func setReviewEnv(t *testing.T) testConfig {
	t.Helper()
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv("AO_REVIEW_SESSION_ID", "")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "")
	return cfg
}

func TestReviewSubmitReadsBodyFile(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"changes_requested"}}`)
	writeRunFileFor(t, cfg, srv)

	bodyFile := filepath.Join(t.TempDir(), "review.md")
	if err := os.WriteFile(bodyFile, []byte("please fix"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, errOut, err := executeCLI(t, aliveDeps(),
		"review", "submit", "mer-1", "--run", "run-1", "--verdict", "changes_requested", "--body", bodyFile)
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/mer-1/reviews/submit" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.RunID != "run-1" || req.Verdict != "changes_requested" || req.Body != "please fix" {
		t.Fatalf("request = %+v", req)
	}
}

func TestReviewSubmitReadsBodyFromStdin(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"changes_requested"}}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	deps.In = strings.NewReader("please fix from stdin")
	_, errOut, err := executeCLI(t, deps,
		"review", "submit", "mer-1", "--run", "run-1", "--verdict", "changes_requested", "--body", "-")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.Body != "please fix from stdin" {
		t.Fatalf("body = %q, want the stdin contents", req.Body)
	}
}

// A shell-restricted reviewer sends its Markdown as one JSON string, spelling
// characters its shell policy rejects as \u escapes.
func TestReviewSubmitReadsBodyJSONFromStdin(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"changes_requested"}}`)
	writeRunFileFor(t, cfg, srv)

	want := "## Review\nUse $x | y; it's `a` < b & c > d \"q\" \\ e.\n\tindented code"
	stdin := shellSafeJSONString(want)
	if strings.ContainsAny(stdin, "'$`|;&<>\n\t") {
		t.Fatalf("escaped body %q still contains a shell-special or control character", stdin)
	}
	deps := aliveDeps()
	deps.In = strings.NewReader(stdin)
	_, errOut, err := executeCLI(t, deps,
		"review", "submit", "mer-1", "--run", "run-1", "--verdict", "changes_requested", "--review-id", "42", "--body-json", "-")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.Body != want || req.GithubReviewID != "42" {
		t.Fatalf("request = %+v, want body %q and review id 42", req, want)
	}
}

// shellSafeJSONString encodes s as the OpenCode 2 reviewer prompt asks: one
// JSON string with each shell-special character, quote, and backslash written
// as a 4-digit unicode escape and each newline or tab as its two-character
// escape.
func shellSafeJSONString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\t':
			b.WriteString(`\t`)
		case strings.ContainsRune("'$`|;&<>\"\\", r):
			fmt.Fprintf(&b, `\`+"u%04x", r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// The JSON string "null" is a valid four-letter body, unlike a bare null.
func TestReviewSubmitAcceptsBodyJSONStringNull(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"approved"}}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	deps.In = strings.NewReader(`"null"`)
	_, errOut, err := executeCLI(t, deps,
		"review", "submit", "mer-1", "--run", "run-1", "--verdict", "approved", "--body-json", "-")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.Body != "null" {
		t.Fatalf("body = %q, want the string null", req.Body)
	}
}

func TestReviewSubmitRejectsInvalidBodyJSON(t *testing.T) {
	batch, err := json.Marshal([]submitReviewItem{{RunID: "run-1", Verdict: "approved"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		stdin string
		args  []string
	}{
		{name: "empty path", args: []string{"--body-json", ""}},
		{name: "whitespace path", args: []string{"--body-json", " \t "}},
		{name: "empty path with batch", stdin: string(batch), args: []string{"--reviews", "-", "--body-json="}},
		{name: "object instead of string", stdin: `{"body":"x"}`, args: []string{"--body-json", "-"}},
		{name: "raw Markdown", stdin: "## Review", args: []string{"--body-json", "-"}},
		{name: "bare null", stdin: "null", args: []string{"--body-json", "-"}},
		{name: "bare null with whitespace", stdin: " null\n", args: []string{"--body-json", "-"}},
		// JSON allows no raw control character in a string, which is why the
		// prompt tells the reviewer to write a tab as its escape.
		{name: "raw tab in string", stdin: "\"a\tb\"", args: []string{"--body-json", "-"}},
		{name: "both body flags", stdin: `"x"`, args: []string{"--body", "-", "--body-json", "-"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setReviewEnv(t)
			// Every command also reports telemetry to the daemon, so count
			// only review submissions.
			var submits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/reviews/submit") {
					submits.Add(1)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"review":{"id":"run-1","verdict":"approved"}}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			deps := aliveDeps()
			deps.In = strings.NewReader(tc.stdin)
			args := []string{"review", "submit", "mer-1"}
			if !slices.Contains(tc.args, "--reviews") {
				args = append(args, "--run", "run-1", "--verdict", "approved")
			}
			_, _, err := executeCLI(t, deps, append(args, tc.args...)...)
			if got := ExitCode(err); got != 2 {
				t.Errorf("exit code = %d, want 2 (usage error), err = %v", got, err)
			}
			if n := submits.Load(); n != 0 {
				t.Fatalf("submit reached the daemon %d time(s)", n)
			}
		})
	}
}

func TestReviewSubmitAcceptsUnderscoreFlags(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"changes_requested"}}`)
	writeRunFileFor(t, cfg, srv)

	// Reviewer agents often spell --review-id as --review_id; both must work.
	_, errOut, err := executeCLI(t, aliveDeps(),
		"review", "submit", "mer-1", "--run", "run-1", "--verdict", "changes_requested", "--review_id", "98765")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if req.GithubReviewID != "98765" {
		t.Fatalf("githubReviewId = %q, want 98765", req.GithubReviewID)
	}
}

func TestReviewSubmitBatchReadsReviewsFromStdin(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"reviews":[{"id":"run-1","verdict":"changes_requested"},{"id":"run-2","verdict":"approved"}]}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	deps.In = strings.NewReader(`{"reviews":[{"runId":"run-1","verdict":"changes_requested","body":"fix auth","githubReviewId":"101"},{"runId":"run-2","verdict":"approved","body":"looks good"}]}`)
	out, errOut, err := executeCLI(t, deps, "review", "submit", "mer-1", "--reviews", "-")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "recorded 2 review(s) for mer-1") {
		t.Fatalf("stdout = %q", out)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if len(req.Reviews) != 2 || req.Reviews[0].RunID != "run-1" || req.Reviews[0].GithubReviewID != "101" || req.Reviews[1].Verdict != "approved" {
		t.Fatalf("request = %+v", req)
	}
	if req.RunID != "" || req.Verdict != "" {
		t.Fatalf("batch request should not also set legacy fields: %+v", req)
	}
}

// The Codex reviewer pipes one review as a JSON array with its inline comments.
func TestReviewSubmitBatchSendsInlineComments(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"reviews":[{"id":"run-1","verdict":"changes_requested","publishState":"published","githubReviewId":"555"}]}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	deps.In = strings.NewReader(`[{"runId":"run-1","verdict":"changes_requested","body":"Fix clamp.","comments":[{"path":"calc.py","line":8,"side":"RIGHT","body":"[P2] use high"}]}]`)
	out, errOut, err := executeCLI(t, deps, "review", "submit", "mer-1", "--reviews", "-")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "posted GitHub review 555") {
		t.Fatalf("stdout = %q", out)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if len(req.Reviews) != 1 || len(req.Reviews[0].Comments) != 1 || req.Reviews[0].Comments[0] != (reviewComment{Path: "calc.py", Line: 8, Side: "RIGHT", Body: "[P2] use high"}) {
		t.Fatalf("request = %+v", req)
	}
}

func TestReviewSubmitBatchReportsEveryPost(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{"reviews":[{"id":"run-1","verdict":"approved","publishState":"failed","publishError":"line 99"},{"id":"run-2","verdict":"approved","publishState":"uncertain","publishError":"timeout"},{"id":"run-3","verdict":"approved","publishState":"published","githubReviewId":"555"}]}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	deps.In = strings.NewReader(`[{"runId":"run-1","verdict":"approved"},{"runId":"run-2","verdict":"approved"},{"runId":"run-3","verdict":"approved"}]`)
	out, _, err := executeCLI(t, deps, "review", "submit", "mer-1", "--reviews", "-")
	if err == nil || !strings.Contains(err.Error(), "run-1, but GitHub refused the review: line 99") {
		t.Fatalf("err = %v, want run-1's refusal", err)
	}
	if !strings.Contains(out, "run run-2; the GitHub post may or may not have gone through") || !strings.Contains(out, "run run-3; posted GitHub review 555") {
		t.Fatalf("stdout = %q, want the other two outcomes", out)
	}
}

func TestReviewSubmitJSONKeepsARefusedPost(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-1","verdict":"approved","publishState":"failed","publishError":"line 99"}}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, aliveDeps(), "review", "submit", "mer-1", "--run", "run-1", "--verdict", "approved",
		"--comment-path", "src/calc.py ", "--comment-line", "99", "--comment-body", "x", "--json")
	if err == nil || !strings.Contains(out, `"publishError": "line 99"`) {
		t.Fatalf("err = %v, stdout = %q, want an error and the recorded run", err, out)
	}
	if !strings.Contains(capture.body, `"path":"src/calc.py "`) {
		t.Fatalf("body = %s, want the path as given", capture.body)
	}
}

func TestReviewSubmitBatchRetriesAcrossDaemonRestart(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"reviews":[{"id":"run-1","verdict":"changes_requested"}]}`)

	deps := aliveDeps()
	deps.In = strings.NewReader(`{"reviews":[{"runId":"run-1","verdict":"changes_requested","body":"fix auth","githubReviewId":"101"}]}`)
	retries := 0
	deps.Sleep = func(time.Duration) {
		retries++
		writeRunFileFor(t, cfg, srv)
	}

	out, errOut, err := executeCLI(t, deps, "review", "submit", "mer-1", "--reviews", "-")
	if err != nil {
		t.Fatalf("submit should survive a daemon restart: %v\nstderr=%s", err, errOut)
	}
	if retries != 1 {
		t.Fatalf("retry waits = %d, want 1", retries)
	}
	if !strings.Contains(out, "recorded 1 review(s) for mer-1") {
		t.Fatalf("stdout = %q", out)
	}
	var req submitReviewRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if len(req.Reviews) != 1 || req.Reviews[0].RunID != "run-1" || req.Reviews[0].Body != "fix auth" || req.Reviews[0].GithubReviewID != "101" {
		t.Fatalf("retried request = %+v", req)
	}
}

func TestReviewSubmitRetriesUncertainTransportFailureWithIdenticalPayload(t *testing.T) {
	for _, tc := range []struct {
		name    string
		bodyErr error
	}{
		{name: "before response headers"},
		{name: "unexpected EOF in response body", bodyErr: io.ErrUnexpectedEOF},
		{name: "closed pipe in response body", bodyErr: io.ErrClosedPipe},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setReviewEnv(t)
			srv, _ := reviewServer(t, http.StatusOK, `{}`)
			writeRunFileFor(t, cfg, srv)

			var bodies []string
			deps := aliveDeps()
			deps.In = strings.NewReader(`{"reviews":[{"runId":"run-1","verdict":"approved","githubReviewId":"101"}]}`)
			deps.Sleep = func(time.Duration) {}
			deps.HTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.Path != "/api/v1/sessions/mer-1/reviews/submit" {
					return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
				}
				raw, err := io.ReadAll(req.Body)
				if err != nil {
					t.Fatal(err)
				}
				bodies = append(bodies, string(raw))
				if len(bodies) == 1 {
					// The daemon may have committed before the connection broke.
					// This also covers a successful status followed by a body read failure.
					if tc.bodyErr == nil {
						return nil, io.ErrUnexpectedEOF
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     make(http.Header),
						Body: io.NopCloser(io.MultiReader(
							strings.NewReader(`{"reviews":[`), iotest.ErrReader(tc.bodyErr),
						)),
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(`{"reviews":[{"id":"run-1","verdict":"approved"}]}`)),
				}, nil
			})}

			out, errOut, err := executeCLI(t, deps, "review", "submit", "mer-1", "--reviews", "-")
			if err != nil {
				t.Fatalf("retry uncertain result: %v\nstderr=%s", err, errOut)
			}
			if len(bodies) != 2 || bodies[0] != bodies[1] {
				t.Fatalf("request bodies = %#v, want two identical attempts", bodies)
			}
			if !strings.Contains(out, "recorded 1 review(s) for mer-1") {
				t.Fatalf("stdout = %q", out)
			}
		})
	}
}

func TestReviewSubmitDoesNotRetryInvalidJSONResponse(t *testing.T) {
	for _, body := range []string{
		`{"reviews":[}`,
		`{"reviews":"invalid type"}`,
		`{"reviews":[{"createdAt":"invalid timestamp"}]}`,
	} {
		t.Run(body, func(t *testing.T) {
			cfg := setReviewEnv(t)
			srv, _ := reviewServer(t, http.StatusOK, body)
			writeRunFileFor(t, cfg, srv)

			deps := aliveDeps()
			deps.Sleep = func(time.Duration) { t.Fatal("must not retry invalid response JSON") }
			_, _, err := executeCLI(t, deps, "review", "submit", "mer-1", "--run", "run-1", "--verdict", "approved")
			if err == nil || !strings.Contains(err.Error(), "decode response") {
				t.Fatalf("err = %v, want response decoding failure", err)
			}
		})
	}
}

func TestReviewRestartDoesNotRetryResponseBodyFailure(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	attempts := 0
	deps := aliveDeps()
	deps.Sleep = func(time.Duration) { t.Fatal("must not retry a review trigger") }
	deps.HTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path != "/api/v1/sessions/mer-1/reviews/trigger" {
			return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
		}
		attempts++
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(io.MultiReader(strings.NewReader(`{"created":`), iotest.ErrReader(io.ErrUnexpectedEOF))),
		}, nil
	})}

	_, _, err := executeCLI(t, deps, "review", "restart", "mer-1")
	if !errors.Is(err, io.ErrUnexpectedEOF) || !strings.Contains(err.Error(), "decode response") {
		t.Fatalf("err = %v, want wrapped response body failure", err)
	}
	if attempts != 1 {
		t.Fatalf("attempts = %d, want 1", attempts)
	}
}

func TestReviewSubmitDoesNotRetryDaemonAPIRejection(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusConflict, `{"message":"review run already recorded a different body","code":"REVIEW_INVALID"}`)
	writeRunFileFor(t, cfg, srv)

	deps := aliveDeps()
	waits := 0
	deps.Sleep = func(time.Duration) { waits++ }
	_, _, err := executeCLI(t, deps, "review", "submit", "mer-1", "--run", "run-1", "--verdict", "approved")
	if err == nil || !strings.Contains(err.Error(), "REVIEW_INVALID") {
		t.Fatalf("err = %v, want daemon rejection", err)
	}
	if waits != 0 {
		t.Fatalf("retry waits = %d, want 0", waits)
	}
}

func TestReviewSubmitCancellationStopsUnavailableRetry(t *testing.T) {
	setReviewEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	deps := aliveDeps()
	waits := 0
	deps.Sleep = func(time.Duration) {
		waits++
		cancel()
	}
	c := &commandContext{deps: deps.withDefaults()}
	err := c.postReviewJSON(ctx, "sessions/mer-1/reviews/submit", submitReviewRequest{
		RunID: "run-1", Verdict: "approved",
	}, &reviewRunResponse{})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context cancellation", err)
	}
	if waits != 1 {
		t.Fatalf("retry waits = %d, want 1", waits)
	}
}

func TestReviewSubmitUsesSessionFlag(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"review":{"id":"run-7","verdict":"approved"}}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, aliveDeps(), "review", "submit", "--session", "mer-7", "--run", "run-7", "--verdict", "approved"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/mer-7/reviews/submit" {
		t.Fatalf("path = %q, want mer-7", capture.path)
	}
}

func TestReviewSubmitTooManyArgsIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "submit", "mer-1", "mer-2")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewSubmitMissingVerdictIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "submit", "mer-1", "--run", "run-1")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewSubmitMissingWorkerIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "submit", "--run", "run-1", "--verdict", "approved")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewSubmitMissingRunIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "submit", "mer-1", "--verdict", "approved")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewStopPostsCancel(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "stop", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/mer-1/reviews/cancel" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	if !strings.Contains(out, "cancelled review for mer-1") {
		t.Fatalf("stdout = %q", out)
	}
}

func TestReviewStopUsesSessionFlag(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, aliveDeps(), "review", "stop", "--session", "mer-7"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/mer-7/reviews/cancel" {
		t.Fatalf("path = %q, want mer-7", capture.path)
	}
}

func TestReviewStopMissingSessionIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "stop")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewStopTooManyArgsIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "stop", "mer-1", "mer-2")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
	// Assert the message so the test distinguishes the cobra atMostOneArg error
	// from the fallback "worker session id is required" usage error (both exit 2).
	if err == nil || !strings.Contains(err.Error(), "accepts at most 1 arg") {
		t.Fatalf("err = %v, want an \"accepts at most 1 arg\" usage error", err)
	}
}

func TestReviewRestartTooManyArgsIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "restart", "mer-1", "mer-2")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
	// Assert the message so the test distinguishes the cobra atMostOneArg error
	// from the fallback "worker session id is required" usage error (both exit 2).
	if err == nil || !strings.Contains(err.Error(), "accepts at most 1 arg") {
		t.Fatalf("err = %v, want an \"accepts at most 1 arg\" usage error", err)
	}
}

func TestReviewRestartPostsTriggerCreated(t *testing.T) {
	cfg := setReviewEnv(t)
	// 201 with created:true means a new review pass was started.
	srv, capture := reviewServer(t, http.StatusCreated, `{"created":true}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "restart", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/mer-1/reviews/trigger" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	if !strings.Contains(out, "started a new review for mer-1") {
		t.Fatalf("stdout = %q, want the created message", out)
	}
}

func TestReviewRestartPostsTriggerReused(t *testing.T) {
	cfg := setReviewEnv(t)
	// 200 with created:false means an existing run for the same commit was reused.
	srv, capture := reviewServer(t, http.StatusOK, `{"created":false}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "restart", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/mer-1/reviews/trigger" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	if !strings.Contains(out, "reused the existing review for mer-1") {
		t.Fatalf("stdout = %q, want the reused message", out)
	}
}

func TestReviewRestartUsesSessionFlag(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, aliveDeps(), "review", "restart", "--session", "mer-7"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/mer-7/reviews/trigger" {
		t.Fatalf("path = %q, want mer-7", capture.path)
	}
}

func TestReviewRestartMissingSessionIsUsageError(t *testing.T) {
	setReviewEnv(t)
	_, _, err := executeCLI(t, aliveDeps(), "review", "restart")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (usage); err=%v", got, err)
	}
}

func TestReviewListGetsReviews(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{
		"reviewerHandleId":"handle-1",
		"reviews":[{
			"prUrl":"https://github.com/example/repo/pull/42",
			"prNumber":42,
			"title":"Fix session resume",
			"targetSha":"abc123",
			"status":"changes_requested",
			"latestRun":{"id":"run-1","reviewId":"review-1","verdict":"changes_requested"}
		}]
	}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodGet || capture.path != "/api/v1/sessions/mer-1/reviews" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	for _, want := range []string{"PR", "STATUS", "VERDICT", "TITLE", "#42", "changes_requested", "Fix session resume"} {
		if !strings.Contains(out, want) {
			t.Fatalf("stdout = %q, want %q", out, want)
		}
	}
}

// A review done message that failed to reach the worker is shown with its
// last error, so a missed notice can be diagnosed without daemon logs.
func TestReviewListShowsUndeliveredReviewDoneMessage(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{
		"reviews":[{
			"prUrl":"https://github.com/example/repo/pull/42",
			"prNumber":42,
			"title":"Fix session resume",
			"status":"approved",
			"latestRun":{"id":"run-1","verdict":"approved","workerNotice":"pending","workerNoticeAttempts":3,"workerNoticeError":"guard mer-1: send: no chat controller"}
		},{
			"prUrl":"https://github.com/example/repo/pull/43",
			"prNumber":43,
			"status":"approved",
			"latestRun":{"id":"run-2","verdict":"approved","workerNotice":"sent","workerNoticeAttempts":1,"workerNoticeError":"earlier failure"}
		},{
			"prUrl":"https://github.com/example/repo/pull/44",
			"prNumber":44,
			"status":"approved",
			"latestRun":{"id":"run-3","verdict":"approved","workerNotice":"failed","workerNoticeAttempts":5,"workerNoticeError":"bad \u001b[31merror"}
		}]
	}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if want := "#42: review done message for run run-1 not delivered yet after 3 failed attempt(s): guard mer-1: send: no chat controller"; !strings.Contains(out, want) {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
	if want := "#44: review done message for run run-3 not delivered, gave up after 5 failed attempt(s): bad [31merror"; !strings.Contains(out, want) {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
	if strings.Contains(out, "\x1b") {
		t.Fatalf("control characters from the error reached the terminal: %q", out)
	}
	if strings.Contains(out, "earlier failure") {
		t.Fatalf("a delivered message was reported as undelivered: %q", out)
	}
}

func TestReviewListShowsFailedRunDetails(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{
		"reviews":[{
			"prUrl":"https://github.com/example/repo/pull/50",
			"prNumber":50,
			"title":"Add CI workflow",
			"status":"failed",
			"latestRun":{
				"id":"run-fail-1",
				"status":"failed",
				"failureReason":"turn_ended_without_submit",
				"body":"Claude Code turn failed: token limit exceeded \u001b[31merror\u001b[0m"
			}
		}]
	}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{"#50", "failed", "failed (turn_ended_without_submit)", "Add CI workflow"} {
		if !strings.Contains(out, want) {
			t.Fatalf("table missing expected element %q: %q", want, out)
		}
	}
	if want := "#50: review run run-fail-1 failed: Claude Code turn failed: token limit exceeded [31merror[0m"; !strings.Contains(out, want) {
		t.Fatalf("diagnostic detail missing or incorrect: %q, want %q", out, want)
	}
	if strings.Contains(out, "\x1b") {
		t.Fatalf("raw control characters leaked in output: %q", out)
	}
}

func TestReviewListUnsubmittedMessages(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusOK, `{"reviews":[],"unsubmittedMessages":[
		{"runId":"run-1","message":"one\r\ntwo\rthree \u001b[31mred"}
	]}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1", "--unsubmitted")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.query != "unsubmittedMessages=true" {
		t.Fatalf("query = %q", capture.query)
	}
	if want := "not a submitted review"; !strings.Contains(out, want) {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
	if want := "\n    one\n    two\n    three [31mred\n"; !strings.Contains(out, want) || strings.ContainsAny(out, "\r\x1b") {
		t.Fatalf("message not printed safely: %q", out)
	}

	older, _ := reviewServer(t, http.StatusOK, `{"reviews":[]}`)
	writeRunFileFor(t, cfg, older)
	if _, _, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1", "--unsubmitted"); err == nil || !strings.Contains(err.Error(), "older than the ao command") {
		t.Fatalf("an older daemon read as no messages: %v", err)
	}
}

func TestReviewListJSONPreservesResponse(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{
		"reviewerHandleId":"handle-1",
		"reviews":[{
			"prUrl":"https://github.com/example/repo/pull/42",
			"prNumber":42,
			"title":"Fix session resume",
			"targetSha":"abc123",
			"status":"running",
			"latestRun":{"id":"run-1","reviewId":"review-1","status":"running"},
			"previousRun":{"id":"run-0","reviewId":"review-1","status":"completed","verdict":"approved"}
		}]
	}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "ls", "mer-1", "--json")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var res listReviewsResponse
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode output: %v", err)
	}
	if res.ReviewerHandleID != "handle-1" || len(res.Reviews) != 1 {
		t.Fatalf("response = %+v", res)
	}
	if res.Reviews[0].LatestRun == nil || res.Reviews[0].LatestRun.ReviewID != "review-1" {
		t.Fatalf("latest run = %+v", res.Reviews[0].LatestRun)
	}
	if res.Reviews[0].PreviousRun == nil || res.Reviews[0].PreviousRun.ID != "run-0" {
		t.Fatalf("previous run = %+v", res.Reviews[0].PreviousRun)
	}
}

func TestReviewListEmpty(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusOK, `{"reviewerHandleId":"","reviews":[]}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "list", "mer-1")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "No reviews found for mer-1.") {
		t.Fatalf("stdout = %q", out)
	}
}

func TestReviewListRequiresExactlyOneArgument(t *testing.T) {
	setReviewEnv(t)

	for _, args := range [][]string{
		{"review", "ls"},
		{"review", "ls", "mer-1", "mer-2"},
	} {
		_, _, err := executeCLI(t, aliveDeps(), args...)
		if got := ExitCode(err); got != 2 {
			t.Fatalf("args = %v, exit code = %d, want 2; err=%v", args, got, err)
		}
	}
}

func TestReviewListSurfacesDaemonError(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusNotFound, `{"message":"session not found","code":"SESSION_NOT_FOUND","requestId":"req-2"}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, aliveDeps(), "review", "ls", "missing")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1; err=%v", got, err)
	}
	for _, want := range []string{"session not found", "SESSION_NOT_FOUND", "req-2"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %q, want %q", err, want)
		}
	}
}

func TestReviewActionCommandNames(t *testing.T) {
	tests := []struct {
		name string
		cmd  string
		path string
	}{
		{name: "cancel", cmd: "cancel", path: "/api/v1/sessions/mer-1/reviews/cancel"},
		{name: "trigger", cmd: "trigger", path: "/api/v1/sessions/mer-1/reviews/trigger"},
		{name: "execute alias", cmd: "execute", path: "/api/v1/sessions/mer-1/reviews/trigger"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := setReviewEnv(t)
			srv, capture := reviewServer(t, http.StatusOK, `{}`)
			writeRunFileFor(t, cfg, srv)

			if _, errOut, err := executeCLI(t, aliveDeps(), "review", tt.cmd, "mer-1"); err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if capture.method != http.MethodPost || capture.path != tt.path {
				t.Fatalf("request = %s %s", capture.method, capture.path)
			}
		})
	}
}

func TestReviewTriggerDefaultsToCallingSessionAsAgent(t *testing.T) {
	cfg := setReviewEnv(t)
	t.Setenv("AO_SESSION_ID", "mer-9")
	srv, capture := reviewServer(t, http.StatusCreated, `{"created":true,"autoInjectEnabled":true,"reviews":[{"prUrl":"https://github.com/acme/app/pull/4","prNumber":4,"status":"running","latestRun":{"id":"run-4","harness":"codex","prUrl":"https://github.com/acme/app/pull/4","targetSha":"0123456789abcdef","status":"running"}}]}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "trigger")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/mer-9/reviews/trigger" {
		t.Fatalf("path = %q, want the calling session", capture.path)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(capture.body), &body); err != nil {
		t.Fatalf("decode body %q: %v", capture.body, err)
	}
	if body["requesterSessionId"] != "mer-9" || body["source"] != "agent" || body["rejectReviewedHead"] != true || body["enableAutoInject"] != true {
		t.Fatalf("body = %v, want source=agent, rejectReviewedHead and enableAutoInject", body)
	}
	if _, ok := body["rerun"]; ok {
		t.Fatalf("body = %v, want no rerun by default", body)
	}
	for _, want := range []string{"started a new review for mer-9", "codex reviewing https://github.com/acme/app/pull/4 at 0123456789ab (run run-4)", "turned on review auto-inject for mer-9"} {
		if !strings.Contains(out, want) {
			t.Fatalf("stdout = %q, want %q", out, want)
		}
	}
}

func TestReviewTriggerForwardsReviewerAndPolicyFlags(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, capture := reviewServer(t, http.StatusCreated, `{"created":true}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1", "--agent", "codex", "--model", "gpt-5.5", "--effort", "high", "--rerun", "--no-inject", "--pr", "https://github.com/o/r/pull/4")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(capture.body), &body); err != nil {
		t.Fatalf("decode body %q: %v", capture.body, err)
	}
	cfgBody, _ := body["agentConfig"].(map[string]any)
	if body["harness"] != "codex" || cfgBody["model"] != "gpt-5.5" || cfgBody["effort"] != "high" {
		t.Fatalf("body = %v, want codex/gpt-5.5/high", body)
	}
	if body["rerun"] != true {
		t.Fatalf("body = %v, want rerun", body)
	}
	if body["prUrl"] != "https://github.com/o/r/pull/4" {
		t.Fatalf("body = %v, want the --pr URL as prUrl", body)
	}
	for _, key := range []string{"rejectReviewedHead", "enableAutoInject", "source"} {
		if _, ok := body[key]; ok {
			t.Fatalf("body = %v, want no %s", body, key)
		}
	}
	if !strings.Contains(out, "left review auto-inject unchanged for mer-1") {
		t.Fatalf("stdout = %q, want the unchanged-inject note", out)
	}
}

// The receipt states what the pass runs on, and a daemon that ran something
// else than was asked (an older one ignores new options) is never a success.
func TestReviewTriggerReceiptConfirmsTheFocusedRequest(t *testing.T) {
	const pr = "https://github.com/o/cloud/pull/7"
	receipt := func(run string) string {
		return `{"created":true,"reviews":[{"prUrl":"` + pr + `","prNumber":7,"status":"running","latestRun":{"id":"run-4","harness":"codex","prUrl":"` + pr + `","targetSha":"0123456789abcdef","status":"running"` + run + `}}]}`
	}
	for name, tc := range map[string]struct{ run, want, wantErr string }{
		"confirmed":     {run: `,"reviewerModel":"gpt-6.3-astra","reviewerEffort":"high","instructions":"Recovery\nand permissions"`, want: "    model: gpt-6.3-astra, effort: high\n    focus: Recovery and permissions\n"},
		"another model": {run: `,"reviewerModel":"gpt-6-sol","reviewerEffort":"high","instructions":"Recovery\nand permissions"`, wantErr: "model: asked for gpt-6.3-astra, got gpt-6-sol"},
		"focus ignored": {run: ``, wantErr: "instructions: asked for a focus, got not confirmed"},
		"default model": {run: `,"reviewerModel":"","reviewerEffort":"high","instructions":"Recovery\nand permissions"`, wantErr: "model: asked for gpt-6.3-astra, got not confirmed"},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setReviewEnv(t)
			srv, capture := reviewServer(t, http.StatusCreated, receipt(tc.run))
			writeRunFileFor(t, cfg, srv)
			deps := aliveDeps()
			deps.In = strings.NewReader("Recovery\nand permissions\n")
			out, _, err := executeCLI(t, deps, "review", "trigger", "mer-1", "--pr", pr, "--agent", "codex", "--model", "gpt-6.3-astra", "--effort", "high", "--instructions", "-")
			if !strings.Contains(capture.body, `"instructions":"Recovery\nand permissions"`) {
				t.Fatalf("body = %s, want the instructions", capture.body)
			}
			if tc.wantErr != "" {
				if ExitCode(err) != 1 || !strings.Contains(err.Error(), tc.wantErr) || !strings.Contains(err.Error(), "ao review cancel mer-1") {
					t.Fatalf("err = %v, want %q", err, tc.wantErr)
				}
				return
			}
			if err != nil || !strings.Contains(out, tc.want) {
				t.Fatalf("stdout = %q, err = %v, want %q", out, err, tc.want)
			}
		})
	}
	t.Run("only this launch is checked", func(t *testing.T) {
		cfg := setReviewEnv(t)
		other := `{"id":"run-3","batchId":"b1","harness":"claude-code","prUrl":"https://github.com/o/app/pull/7","targetSha":"aaaa","status":"running","reviewerModel":""}`
		srv, _ := reviewServer(t, http.StatusCreated, `{"created":true,"reviews":[{"prUrl":"https://github.com/o/app/pull/7","latestRun":`+other+`}],"runs":[
			{"id":"run-4","batchId":"b2","harness":"codex","prUrl":"https://api.github.com/repos/o/cloud/pulls/7","targetSha":"0123456789abcdef","status":"completed","reviewerModel":"","instructions":"Recovery"},`+other+`]}`)
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1", "--pr", pr, "--agent", "codex", "--instructions", "Recovery")
		if err != nil || !strings.Contains(out, "run run-4") || !strings.Contains(out, "focus: Recovery") || strings.Contains(out, "run-3") {
			t.Fatalf("stdout = %q, err = %v, want only run-4", out, err)
		}
	})
	t.Run("an older daemon does not confirm the model", func(t *testing.T) {
		cfg := setReviewEnv(t)
		srv, _ := reviewServer(t, http.StatusCreated, receipt(""))
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1", "--model", "gpt-6.3-astra", "--effort", "high")
		if err != nil || !strings.Contains(out, "asked for gpt-6.3-astra, high; not confirmed") {
			t.Fatalf("stdout = %q, err = %v", out, err)
		}
	})
	for _, text := range []string{" ", strings.Repeat("x", 4001)} {
		cfg := setReviewEnv(t)
		srv, capture := reviewServer(t, http.StatusCreated, `{}`)
		writeRunFileFor(t, cfg, srv)
		if _, _, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1", "--instructions", text); ExitCode(err) != 2 || strings.Contains(capture.path, "/reviews/") {
			t.Fatalf("err = %v, path = %q, want a usage error before any request", err, capture.path)
		}
	}
}

func TestSamePullRequestComparesWebAndAPIForms(t *testing.T) {
	const web, api = "https://github.com/o/r/pull/7", "https://api.github.com/repos/o/r/pulls/7"
	for _, tc := range []struct {
		got, want string
		same      bool
	}{
		{api, web, true},
		{"https://GitHub.com/O/R/pull/7/", api, true},
		{"https://ghe.test/o/r/pull/7", "https://ghe.test/api/v3/repos/o/r/pulls/7", true},
		{"https://api.github.com/repos/o/r/pulls/8", api, false},
		{"https://github.com/o/r/pull/8", api, false},
		{"https://github.com/o/other/pull/7", api, false},
		{"", api, false},
		{"https://gitlab.test/o/r/-/merge_requests/8", "https://gitlab.test/o/r/-/merge_requests/7", false},
	} {
		if same := samePullRequest(tc.got, tc.want); same != tc.same {
			t.Errorf("samePullRequest(%q, %q) = %v, want %v", tc.got, tc.want, same, tc.same)
		}
	}
}

func TestAgentModelsListsWhatThePickerOffers(t *testing.T) {
	cfg := setReviewEnv(t)
	t.Setenv("AO_PROJECT_ID", "")
	var asked []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Method+" "+r.URL.RequestURI())
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/settings") {
			_, _ = io.WriteString(w, `{"harnessDefaults":{"codex":{"disabledModels":["gpt-5"]}},"standaloneDefault":{"agent":""}}`)
			return
		}
		_, _ = io.WriteString(w, `{"agentId":"codex","stale":true,"customModelEntry":"direct","configuredProviders":["openai"],"models":[{"id":"other-1","label":"Other","provider":"other"},{"id":"gpt-6.3-astra","label":"GPT-6.3 Astra","efforts":["low","high"],"isDefault":true},{"id":"gpt-5","label":"GPT-5"},{"id":"gpt-7","label":"GPT-7","unavailableReason":"Update Codex to use this model."}]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, aliveDeps(), "agent", "models", "codex", "--project", "mer")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(asked, "GET /api/v1/agents/codex/models?projectId=mer") {
		t.Fatalf("requests = %v", asked)
	}
	for _, want := range []string{"gpt-6.3-astra  GPT-6.3 Astra  low,high  default", "unavailable: Update Codex to use this model.", "ao agent models codex --refresh"} {
		if !strings.Contains(out, want) {
			t.Errorf("stdout = %q, want %q", out, want)
		}
	}
	for _, hidden := range []string{"gpt-5 ", "other-1"} {
		if strings.Contains(out, hidden) {
			t.Errorf("stdout = %q, want no %q: it is switched off or its provider is not set up", out, hidden)
		}
	}
}

func TestReviewTriggerRefusesInsideReviewer(t *testing.T) {
	cfg := setReviewEnv(t)
	t.Setenv("AO_REVIEW_SESSION_ID", "review-1")
	srv, capture := reviewServer(t, http.StatusCreated, `{"created":true}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2; err=%v", got, err)
	}
	if !strings.Contains(err.Error(), "cannot run inside a reviewer") {
		t.Fatalf("err = %v, want the reviewer refusal", err)
	}
	if strings.Contains(capture.path, "/reviews/") {
		t.Fatalf("a reviewer must not start a review, got %s", capture.path)
	}
}

func TestReviewTriggerSurfacesAlreadyReviewedConflict(t *testing.T) {
	cfg := setReviewEnv(t)
	srv, _ := reviewServer(t, http.StatusConflict, `{"message":"review: conflict: head already reviewed: PR #4 head 0123456789ab was already reviewed (approved); push new commits, or pass --rerun to review this commit again","code":"REVIEW_HEAD_ALREADY_REVIEWED","requestId":"req-9"}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, aliveDeps(), "review", "trigger", "mer-1")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1; err=%v", got, err)
	}
	for _, want := range []string{"REVIEW_HEAD_ALREADY_REVIEWED", "pass --rerun", "req-9"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %q, want %q", err, want)
		}
	}
}

func TestReviewListDefaultsToCallingSession(t *testing.T) {
	cfg := setReviewEnv(t)
	t.Setenv("AO_SESSION_ID", "mer-3")
	srv, capture := reviewServer(t, http.StatusOK, `{"reviews":[]}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, aliveDeps(), "review", "ls"); err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/mer-3/reviews" {
		t.Fatalf("path = %q, want the calling session", capture.path)
	}
}

func TestReviewPostGitHubEndpoint(t *testing.T) {
	for _, endpoint := range []string{"repos/o/r/pulls/1?extra/reviews", "repos/o/r/pulls/1/more/reviews", "repos/o/../pulls/1/reviews", "repos/o/r/pulls/1 --extra/reviews"} {
		input := `{"endpoint":"` + endpoint + `","review":{"event":"COMMENT"}}`
		_, _, err := executeCLI(t, Deps{In: strings.NewReader(input)}, "review", "post-github")
		if err == nil || !strings.Contains(err.Error(), "expected a GitHub pull request reviews endpoint") {
			t.Fatalf("endpoint %q: %v", endpoint, err)
		}
	}
}

func TestReviewPostGitHubForwardsReview(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX gh fixture")
	}
	bin := t.TempDir()
	// Echo the argv and stdin so the test checks the exact provider call.
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\"\ncat\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	const review = `{"event":"COMMENT","body":"summary","comments":[{"path":"main.go","line":2,"body":"check this"}]}`
	input := `{"endpoint":"repos/o/r/pulls/1/reviews","review":` + review + `}`
	out, _, err := executeCLI(t, Deps{In: strings.NewReader(input)}, "review", "post-github")
	// The body gains AO's reviewer marker so the worker's feedback relay skips it.
	posted := `{"body":"summary\n\n\u003c!-- ao-review-run: --\u003e","comments":[{"path":"main.go","line":2,"body":"check this"}],"event":"COMMENT"}`
	want := "api\n--method\nPOST\nrepos/o/r/pulls/1/reviews\n--input\n-\n--jq\n.id\n" + posted
	if err != nil || out != want {
		t.Fatalf("got %q, %v; want %q", out, err, want)
	}
}

func TestCodexReviewPostGitHubChecksRunBeforeProviderCall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX gh fixture")
	}
	cfg := setReviewEnv(t)
	t.Setenv("AO_REVIEW_HARNESS", "codex")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "mer-1")
	bin := t.TempDir()
	marker := filepath.Join(bin, "provider-calls")
	t.Setenv("REVIEW_POST_MARKER", marker)
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nprintf '%s\n' \"$@\" >> \"$REVIEW_POST_MARKER\"\ncat >> \"$REVIEW_POST_MARKER\"\necho 42\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	const active = `{"id":"retry","sessionId":"mer-1","status":"running","prUrl":"https://github.com/o/r/pull/1","targetSha":"sha1"}`
	const failed = `{"id":"original","sessionId":"mer-1","status":"failed","prUrl":"https://github.com/o/r/pull/1","targetSha":"sha1"}`
	const runs = `{"runs":[` + active + "," + failed + `]}`
	for _, tc := range []struct {
		name, run, endpoint, commit, response, wantError string
		status                                           int
		session                                          []string
		noReviewerEnv                                    bool
	}{
		{"failed old run beside an active retry", "original", "repos/o/r/pulls/1/reviews", "sha1", runs, "is not active; skip this task", 200, nil, false},
		{"unknown run", "missing", "repos/o/r/pulls/1/reviews", "sha1", runs, "is not active", 200, nil, false},
		{"missing run id", "", "repos/o/r/pulls/1/reviews", "sha1", runs, "runId and commit_id are required", 200, nil, false},
		{"missing worker", "retry", "repos/o/r/pulls/1/reviews", "sha1", runs, "review worker, runId and commit_id are required", 200, nil, false},
		{"wrong commit", "retry", "repos/o/r/pulls/1/reviews", "sha2", runs, "does not match the PR and commit", 200, nil, false},
		{"wrong PR", "retry", "repos/o/r/pulls/2/reviews", "sha1", runs, "does not match the PR and commit", 200, nil, false},
		{"run lookup fails", "retry", "repos/o/r/pulls/1/reviews", "sha1", `{"message":"unavailable"}`, "check review run before posting", 503, nil, false},
		{"active retry", "retry", "repos/o/r/pulls/1/reviews", "sha1", runs, "", 200, nil, false},
		{"fast reviewer still launching", "retry", "repos/o/r/pulls/1/reviews", "sha1", strings.Replace(runs, "running", "launching", 1), "", 200, nil, false},
		{"explicit worker with restricted env", "retry", "repos/o/r/pulls/1/reviews", "sha1", runs, "", 200, []string{"--session", "mer-1"}, true},
		{"explicit worker rejects stale run", "original", "repos/o/r/pulls/1/reviews", "sha1", runs, "is not active; skip this task", 200, []string{"--session", "mer-1"}, true},
		{"explicit worker rejects wrong worker", "retry", "repos/o/r/pulls/1/reviews", "sha1", runs, "is not active; skip this task", 200, []string{"--session", "other-worker"}, true},
		{"explicit worker rejects wrong repository", "retry", "repos/o/other/pulls/1/reviews", "sha1", runs, "does not match the PR and commit", 200, []string{"--session", "mer-1"}, true},
		{"explicit worker still requires run id", "", "repos/o/r/pulls/1/reviews", "sha1", runs, "runId and commit_id are required", 200, []string{"--session", "mer-1"}, true},
		{"explicit empty worker triggers guard", "", "repos/o/r/pulls/1/reviews", "sha1", runs, "review worker, runId and commit_id are required", 200, []string{"--session="}, true},
		{"explicit worker conflicts with ambient", "retry", "repos/o/r/pulls/1/reviews", "sha1", runs, "does not match the reviewer worker", 200, []string{"--session", "other-worker"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "missing worker" || tc.noReviewerEnv {
				t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "")
			}
			daemonCfg := cfg
			if tc.noReviewerEnv {
				t.Setenv("AO_REVIEW_HARNESS", "")
				// A tight allowlist also strips AO's daemon location overrides.
				// Use a new fake home and the normal run-file discovery path.
				home := t.TempDir()
				t.Setenv("HOME", home)
				t.Setenv("AO_PORT", "")
				t.Setenv("AO_DATA_DIR", "")
				t.Setenv("AO_RUN_FILE", "")
				daemonCfg.runFile = filepath.Join(home, ".ao", "running.json")
			}
			srv, capture := reviewServer(t, tc.status, tc.response)
			writeRunFileFor(t, daemonCfg, srv)
			if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			input, err := json.Marshal(map[string]any{
				"runId":    tc.run,
				"endpoint": tc.endpoint,
				"review":   map[string]string{"event": "COMMENT", "commit_id": tc.commit, "body": "summary"},
			})
			if err != nil {
				t.Fatal(err)
			}
			deps := aliveDeps()
			deps.In = strings.NewReader(string(input))
			out, _, err := executeCLI(t, deps, append([]string{"review", "post-github"}, tc.session...)...)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("got %q, %v; want %q", out, err, tc.wantError)
				}
				if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
					t.Fatalf("blocked run reached GitHub: %v", statErr)
				}
				return
			}
			if err != nil || out != "42\n" {
				t.Fatalf("post = %q, %v; want review ID 42", out, err)
			}
			if capture.method != http.MethodGet || capture.path != "/api/v1/sessions/mer-1/reviews" {
				t.Fatalf("run lookup = %s %s", capture.method, capture.path)
			}
			payload, err := os.ReadFile(marker)
			if err != nil || strings.Count(string(payload), "repos/o/r/pulls/1/reviews") != 1 {
				t.Fatalf("expected one provider call: %q, %v", payload, err)
			}
		})
	}
}

func TestAgyReviewPostGitHubEnforcesRunCheckByHarnessEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX gh fixture")
	}
	setReviewEnv(t)
	t.Setenv("AO_REVIEW_HARNESS", "agy")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "mer-1")
	bin := t.TempDir()
	marker := filepath.Join(bin, "provider-calls")
	t.Setenv("REVIEW_POST_MARKER", marker)
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\necho called >> \"$REVIEW_POST_MARKER\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	// An Agy reviewer that omits --session and runId must still hit the run
	// guard rather than falling through to gh api unguarded.
	input := `{"endpoint":"repos/o/r/pulls/1/reviews","review":{"event":"COMMENT","commit_id":"sha1","body":"summary"}}`
	_, _, err := executeCLI(t, Deps{In: strings.NewReader(input)}, "review", "post-github")
	if err == nil || !strings.Contains(err.Error(), "runId and commit_id are required") {
		t.Fatalf("err = %v, want run guard error", err)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatalf("blocked Agy review reached GitHub: %v", statErr)
	}
}

func TestReviewSubmitRejectsMismatchedReviewerWorker(t *testing.T) {
	cfg := setReviewEnv(t)
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "mer-1")

	var submits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/reviews/submit") {
			submits.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"review":{"id":"run-1","verdict":"approved"}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	for _, tc := range []struct {
		name  string
		stdin string
		args  []string
	}{
		{
			name: "positional overrides matching --session",
			args: []string{"review", "submit", "--session", "mer-1", "other-worker", "--run", "run-1", "--verdict", "approved"},
		},
		{
			name: "repeated --session overrides first value",
			args: []string{"review", "submit", "--session", "mer-1", "--session", "other-worker", "--run", "run-1", "--verdict", "approved"},
		},
		{
			name: "mismatched --session",
			args: []string{"review", "submit", "--session", "other-worker", "--run", "run-1", "--verdict", "approved"},
		},
		{
			name:  "batch --reviews with positional override",
			stdin: `[{"runId":"run-1","verdict":"approved"}]`,
			args:  []string{"review", "submit", "--session", "mer-1", "other-worker", "--reviews", "-"},
		},
		{
			name:  "batch --reviews with repeated --session",
			stdin: `[{"runId":"run-1","verdict":"approved"}]`,
			args:  []string{"review", "submit", "--session", "mer-1", "--session", "other-worker", "--reviews", "-"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps := aliveDeps()
			if tc.stdin != "" {
				deps.In = strings.NewReader(tc.stdin)
			}
			_, _, err := executeCLI(t, deps, tc.args...)
			if err == nil || !strings.Contains(err.Error(), "target worker does not match the reviewer worker") {
				t.Fatalf("err = %v, want worker mismatch error", err)
			}
		})
	}
	if submits.Load() != 0 {
		t.Fatalf("mismatched submit reached daemon %d time(s)", submits.Load())
	}

	// Matching worker succeeds when AO_REVIEW_WORKER_SESSION_ID is set.
	if _, errOut, err := executeCLI(t, aliveDeps(),
		"review", "submit", "--session", "mer-1", "--run", "run-1", "--verdict", "approved"); err != nil {
		t.Fatalf("matching worker submit failed: %v\nstderr=%s", err, errOut)
	}
	if submits.Load() != 1 {
		t.Fatalf("submits = %d, want 1", submits.Load())
	}
}

func TestReviewerCommandsRefuseHostWhenBoundToWorker(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX gh fixture")
	}
	setReviewEnv(t)
	t.Setenv("AO_REVIEW_HARNESS", "agy")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "mer-1")
	bin := t.TempDir()
	marker := filepath.Join(bin, "provider-calls")
	t.Setenv("REVIEW_POST_MARKER", marker)
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\necho called >> \"$REVIEW_POST_MARKER\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	for _, tc := range []struct {
		name  string
		stdin string
		args  []string
	}{
		{
			name:  "post-github",
			stdin: `{"runId":"run-1","endpoint":"repos/o/r/pulls/1/reviews","review":{"event":"COMMENT","commit_id":"sha1","body":"summary"}}`,
			args:  []string{"review", "post-github", "--session", "mer-1", "--host", "other"},
		},
		{
			name: "submit",
			args: []string{"review", "submit", "--session", "mer-1", "--run", "run-1", "--verdict", "approved", "--host", "other"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps := aliveDeps()
			deps.In = strings.NewReader(tc.stdin)
			_, _, err := executeCLI(t, deps, tc.args...)
			if err == nil || !strings.Contains(err.Error(), "--host is refused") {
				t.Fatalf("err = %v, want --host refusal", err)
			}
		})
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatalf("refused review reached GitHub: %v", statErr)
	}
}

func TestReviewPostGitHubRetriesTransientDaemonUnavailable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX gh fixture")
	}
	cfg := setReviewEnv(t)
	t.Setenv("AO_REVIEW_HARNESS", "agy")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "mer-1")
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\necho 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	const active = `{"runs":[{"id":"run-1","sessionId":"mer-1","status":"running","prUrl":"https://github.com/o/r/pull/1","targetSha":"sha1"}]}`
	srv, capture := reviewServer(t, http.StatusOK, active)
	// Start with no run-file (daemon restarting), then restore it on the first retry sleep.
	var sleeps int
	deps := aliveDeps()
	deps.Sleep = func(time.Duration) {
		sleeps++
		if sleeps == 1 {
			writeRunFileFor(t, cfg, srv)
		}
	}
	deps.In = strings.NewReader(`{"runId":"run-1","endpoint":"repos/o/r/pulls/1/reviews","review":{"event":"COMMENT","commit_id":"sha1","body":"summary"}}`)
	out, errOut, err := executeCLI(t, deps, "review", "post-github", "--session", "mer-1")
	if err != nil {
		t.Fatalf("post-github failed after transient outage: %v\nstderr=%s", err, errOut)
	}
	if out != "99\n" {
		t.Fatalf("out = %q, want 99\\n", out)
	}
	if sleeps != 1 {
		t.Fatalf("sleeps = %d, want 1 retry", sleeps)
	}
	if capture.method != http.MethodGet || capture.path != "/api/v1/sessions/mer-1/reviews" {
		t.Fatalf("run lookup = %s %s", capture.method, capture.path)
	}
}
