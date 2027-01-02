package github

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

// ---------------------------------------------------------------------------
// Test scaffolding: programmable httptest.Server with route-based dispatch.
// Tests register handlers per "METHOD path" key; unmatched requests fail
// loudly so an accidental extra call surfaces immediately.
// ---------------------------------------------------------------------------

type recordedReq struct {
	Method string
	Path   string
	Header http.Header
	Body   string
}

type fakeGH struct {
	t        *testing.T
	server   *httptest.Server
	mu       sync.Mutex
	requests []recordedReq
	handlers map[string]http.HandlerFunc
}

func newFakeGH(t *testing.T) *fakeGH {
	t.Helper()
	f := &fakeGH{t: t, handlers: map[string]http.HandlerFunc{}}
	f.server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)
	return f
}

// on registers a handler for one METHOD + path tuple. Path is taken
// verbatim (no query string).
func (f *fakeGH) on(method, path string, h http.HandlerFunc) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.handlers[method+" "+path] = h
}

func (f *fakeGH) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	hdrCopy := r.Header.Clone()
	f.mu.Lock()
	f.requests = append(f.requests, recordedReq{Method: r.Method, Path: r.URL.Path, Header: hdrCopy, Body: string(body)})
	h, ok := f.handlers[r.Method+" "+r.URL.Path]
	f.mu.Unlock()
	if !ok {
		f.t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		http.Error(w, "no handler", http.StatusNotImplemented)
		return
	}
	r.Body = io.NopCloser(strings.NewReader(string(body)))
	h(w, r)
}

func (f *fakeGH) calls() []recordedReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]recordedReq, len(f.requests))
	copy(out, f.requests)
	return out
}

func (f *fakeGH) callsTo(method, path string) int {
	n := 0
	for _, r := range f.calls() {
		if r.Method == method && r.Path == path {
			n++
		}
	}
	return n
}

// newProviderForTest builds a Provider that talks only to the fake.
func newProviderForTest(t *testing.T, f *fakeGH) *Provider {
	t.Helper()
	p, err := NewProvider(ProviderOptions{
		Token:      StaticTokenSource("tkn-test"),
		HTTPClient: f.server.Client(),
		RESTBase:   f.server.URL,
		GraphQLURL: f.server.URL + "/graphql",
		UserAgent:  "ao-scm-test",
	})
	if err != nil {
		t.Fatalf("NewProvider: %v", err)
	}
	return p
}

func ctx() context.Context { return context.Background() }

func TestAuthenticatedIdentityCachesHumanUser(t *testing.T) {
	f := newFakeGH(t)
	f.on(http.MethodGet, "/user", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"login": "Alice", "type": "User"})
	})
	p := newProviderForTest(t, f)

	first, err := p.AuthenticatedIdentity(ctx())
	if err != nil {
		t.Fatal(err)
	}
	second, err := p.AuthenticatedIdentity(ctx())
	if err != nil {
		t.Fatal(err)
	}
	if first != (ports.SCMIdentity{Login: "Alice", Human: true}) || second != first {
		t.Fatalf("identities = %#v, %#v", first, second)
	}
	if got := f.callsTo(http.MethodGet, "/user"); got != 1 {
		t.Fatalf("GET /user calls = %d, want 1", got)
	}
}

func TestAuthenticatedIdentityClassifiesBot(t *testing.T) {
	f := newFakeGH(t)
	f.on(http.MethodGet, "/user", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"login": "ao-bot", "type": "Bot"})
	})
	p := newProviderForTest(t, f)

	got, err := p.AuthenticatedIdentity(ctx())
	if err != nil {
		t.Fatal(err)
	}
	if got != (ports.SCMIdentity{Login: "ao-bot", Human: false}) {
		t.Fatalf("identity = %#v", got)
	}
}

// ---------------------------------------------------------------------------
// Fixture builders. Each test composes a REST pull + GraphQL response so
// it can pin the exact shape it cares about without sharing global state
// with other tests.
// ---------------------------------------------------------------------------

type prFixture struct {
	owner, repo string
	number      int
	rest        map[string]any
	graphql     map[string]any
	jobLogs     map[int64]string // job_id -> log body
}

func basePRFixture() *prFixture {
	return &prFixture{
		owner:  "octocat",
		repo:   "hello",
		number: 42,
		rest: map[string]any{
			"number":             42,
			"title":              "Found a bug",
			"state":              "open",
			"draft":              false,
			"merged":             false,
			"merged_at":          nil,
			"html_url":           "https://github.com/octocat/hello/pull/42",
			"head":               map[string]any{"ref": "feat/x", "sha": "deadbeef"},
			"base":               map[string]any{"ref": "main"},
			"mergeable":          true,
			"rebaseable":         true,
			"mergeable_state":    "clean",
			"merge_state_status": "CLEAN",
		},
		graphql: map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"number":           42,
						"url":              "https://github.com/octocat/hello/pull/42",
						"state":            "OPEN",
						"isDraft":          false,
						"merged":           false,
						"closed":           false,
						"mergeable":        "MERGEABLE",
						"mergeStateStatus": "CLEAN",
						"reviewDecision":   "APPROVED",
						"author": map[string]any{
							"login":     "octocat",
							"avatarUrl": "https://avatars.githubusercontent.com/u/583231?v=4",
						},
						"headRefOid": "deadbeef",
						"commits": map[string]any{"nodes": []any{
							map[string]any{"commit": map[string]any{
								"oid": "deadbeef",
								"statusCheckRollup": map[string]any{
									"state": "SUCCESS",
									"contexts": map[string]any{
										"nodes": []any{
											map[string]any{
												"__typename": "CheckRun",
												"name":       "build",
												"status":     "COMPLETED",
												"conclusion": "SUCCESS",
												"detailsUrl": "https://github.com/octocat/hello/runs/9001",
												"databaseId": float64(9001),
											},
										},
										"pageInfo": map[string]any{"hasNextPage": false},
									},
								},
							}},
						}},
						"reviewThreads": map[string]any{"nodes": []any{}},
					},
				},
			},
		},
	}
}

// install wires REST + GraphQL handlers onto the fake.
func (f *prFixture) install(t *testing.T, fake *fakeGH) {
	restPath := "/repos/" + f.owner + "/" + f.repo + "/pulls/" + strconv.Itoa(f.number)
	fake.on(http.MethodGet, restPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `W/"v1"`)
		_ = json.NewEncoder(w).Encode(f.rest)
	})
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(f.graphql)
	})
	for jobID, body := range f.jobLogs {
		fake.on(http.MethodGet, "/repos/"+f.owner+"/"+f.repo+"/actions/jobs/"+strconv.FormatInt(jobID, 10)+"/logs", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(body))
		})
	}
}

// prData mutates the nested GraphQL pullRequest map.
func (f *prFixture) prData(mut func(pr map[string]any)) *prFixture {
	repoData := f.graphql["data"].(map[string]any)["repository"].(map[string]any)
	pr := repoData["pullRequest"].(map[string]any)
	mut(pr)
	return f
}

func (f *prFixture) prURL() string {
	return "https://github.com/" + f.owner + "/" + f.repo + "/pull/" + strconv.Itoa(f.number)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

func TestParsePRURL(t *testing.T) {
	cases := []struct {
		name       string
		url        string
		wantOwner  string
		wantRepo   string
		wantNumber int
		wantErr    bool
	}{
		{"web url", "https://github.com/o/r/pull/42", "o", "r", 42, false},
		{"api url", "https://api.github.com/repos/o/r/pulls/42", "o", "r", 42, false},
		{"trailing slash", "https://github.com/o/r/pull/42/", "o", "r", 42, false},
		{"empty", "", "", "", 0, true},
		{"not github", "https://example.com/o/r/pull/1", "", "", 0, true},
		{"bad number", "https://github.com/o/r/pull/abc", "", "", 0, true},
		{"zero", "https://github.com/o/r/pull/0", "", "", 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o, r, n, err := parsePRURL(tc.url)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %s/%s#%d", o, r, n)
				}
				if !errors.Is(err, ErrNotFound) {
					t.Fatalf("err = %v, want wraps ErrNotFound", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			if o != tc.wantOwner || r != tc.wantRepo || n != tc.wantNumber {
				t.Fatalf("got %s/%s#%d, want %s/%s#%d", o, r, n, tc.wantOwner, tc.wantRepo, tc.wantNumber)
			}
		})
	}
}

func TestRestListPullToSCMCarriesHeadRepo(t *testing.T) {
	var pull restListPull
	pull.Number = 7
	pull.State = "open"
	pull.Head.Ref = "feat/x"
	pull.Head.SHA = "deadbeef"
	pull.Head.Repo.FullName = "forker/hello"
	pull.Base.Ref = "main"
	pull.User.Login = "octocat"
	pull.User.AvatarURL = "https://avatars.githubusercontent.com/u/583231?v=4"

	obs := restListPullToSCM(pull)
	if obs.SourceBranch != "feat/x" {
		t.Fatalf("SourceBranch = %q, want feat/x", obs.SourceBranch)
	}
	if obs.HeadRepo != "forker/hello" {
		t.Fatalf("HeadRepo = %q, want forker/hello", obs.HeadRepo)
	}
	if obs.Author != "octocat" || obs.AuthorAvatarURL != "https://avatars.githubusercontent.com/u/583231?v=4" {
		t.Fatalf("author = %q avatar = %q", obs.Author, obs.AuthorAvatarURL)
	}
}

func TestObserve_HappyPath(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Fetched {
		t.Fatalf("Fetched = false; want true")
	}
	if obs.URL != fx.prURL() {
		t.Errorf("URL = %q, want %q", obs.URL, fx.prURL())
	}
	if obs.Number != 42 {
		t.Errorf("Number = %d, want 42", obs.Number)
	}
	if obs.Draft || obs.Merged || obs.Closed {
		t.Errorf("Draft/Merged/Closed = %v/%v/%v, want all false", obs.Draft, obs.Merged, obs.Closed)
	}
	if obs.CI != domain.CIPassing {
		t.Errorf("CI = %q, want passing", obs.CI)
	}
	if obs.Review != domain.ReviewApproved {
		t.Errorf("Review = %q, want approved", obs.Review)
	}
	if obs.Mergeability != domain.MergeMergeable {
		t.Errorf("Mergeability = %q, want mergeable", obs.Mergeability)
	}
	if len(obs.Checks) != 1 {
		t.Fatalf("Checks = %#v; want 1 entry", obs.Checks)
	}
	if obs.Checks[0].Status != domain.PRCheckPassed {
		t.Errorf("Checks[0].Status = %q, want passed", obs.Checks[0].Status)
	}
	if obs.Checks[0].LogTail != "" {
		t.Errorf("Checks[0].LogTail = %q; want empty on success", obs.Checks[0].LogTail)
	}
	if obs.Checks[0].CommitHash != "deadbeef" {
		t.Errorf("Checks[0].CommitHash = %q; want deadbeef", obs.Checks[0].CommitHash)
	}
	if len(obs.Comments) != 0 {
		t.Errorf("Comments = %#v; want empty", obs.Comments)
	}
}

func TestObserve_DraftPR(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.rest["draft"] = true
	fx.prData(func(pr map[string]any) { pr["isDraft"] = true })
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Draft {
		t.Errorf("Draft = false; want true")
	}
}

func TestObserve_MergedPR(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.rest["state"] = "closed"
	fx.rest["merged"] = true
	fx.rest["merged_at"] = "2026-05-30T12:00:00Z"
	fx.prData(func(pr map[string]any) {
		pr["state"] = "MERGED"
		pr["merged"] = true
		pr["closed"] = true
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Merged {
		t.Errorf("Merged = false; want true")
	}
	if obs.Closed {
		t.Errorf("Closed = true; want false (merged is mutually exclusive)")
	}
}

func TestObserve_ClosedNotMerged(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.rest["state"] = "closed"
	fx.rest["merged"] = false
	fx.rest["merged_at"] = nil
	fx.prData(func(pr map[string]any) {
		pr["state"] = "CLOSED"
		pr["closed"] = true
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Closed {
		t.Errorf("Closed = false; want true")
	}
	if obs.Merged {
		t.Errorf("Merged = true; want false")
	}
}

func TestObserve_CIStates(t *testing.T) {
	cases := []struct {
		name     string
		nodes    []any
		wantCI   domain.CIState
		wantHead domain.PRCheckStatus
	}{
		{
			name: "passing",
			nodes: []any{
				map[string]any{"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"},
			},
			wantCI:   domain.CIPassing,
			wantHead: domain.PRCheckPassed,
		},
		{
			name: "failing wins over passing",
			nodes: []any{
				map[string]any{"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"},
				map[string]any{"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "FAILURE"},
			},
			wantCI: domain.CIFailing,
		},
		{
			name: "pending blocks passing-only",
			nodes: []any{
				map[string]any{"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"},
				map[string]any{"__typename": "CheckRun", "name": "test", "status": "IN_PROGRESS"},
			},
			wantCI: domain.CIPending,
		},
		{
			name: "cancelled with nothing running is failing",
			nodes: []any{
				map[string]any{"__typename": "CheckRun", "name": "deploy", "status": "COMPLETED", "conclusion": "CANCELLED"},
			},
			wantCI: domain.CIFailing,
		},
		{
			name: "legacy statuscontext failure",
			nodes: []any{
				map[string]any{"__typename": "StatusContext", "context": "ci/legacy", "state": "FAILURE", "targetUrl": "https://ci"},
			},
			wantCI: domain.CIFailing,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			fx := basePRFixture()
			fx.prData(func(pr map[string]any) {
				commits := pr["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
				commit := commits["commit"].(map[string]any)
				roll := commit["statusCheckRollup"].(map[string]any)
				roll["contexts"].(map[string]any)["nodes"] = tc.nodes
			})
			fx.install(t, f)
			p := newProviderForTest(t, f)
			obs, err := p.Observe(ctx(), fx.prURL())
			if err != nil {
				t.Fatalf("Observe: %v", err)
			}
			if obs.CI != tc.wantCI {
				t.Fatalf("CI = %q, want %q", obs.CI, tc.wantCI)
			}
		})
	}
}

func TestObserve_LogTailOnFailure(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.jobLogs = map[int64]string{
		9001: strings.Repeat("line\n", 30) + strings.Join([]string{
			"01", "02", "03", "04", "05", "06", "07", "08", "09", "10",
			"11", "12", "13", "14", "15", "16", "17", "18", "19", "FAILED-LAST",
		}, "\n"),
	}
	fx.prData(func(pr map[string]any) {
		commits := pr["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["contexts"].(map[string]any)["nodes"] = []any{
			map[string]any{
				"__typename": "CheckRun",
				"name":       "build",
				"status":     "COMPLETED",
				"conclusion": "FAILURE",
				"detailsUrl": "https://github.com/octocat/hello/runs/9001",
				"databaseId": float64(9001),
			},
		}
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if obs.CI != domain.CIFailing {
		t.Fatalf("CI = %q, want failing", obs.CI)
	}
	if len(obs.Checks) != 1 {
		t.Fatalf("Checks = %#v", obs.Checks)
	}
	tail := obs.Checks[0].LogTail
	if tail == "" {
		t.Fatalf("LogTail empty; expected last %d lines", ciFailureLogTailLines)
	}
	lines := strings.Split(tail, "\n")
	if len(lines) > ciFailureLogTailLines {
		t.Fatalf("LogTail has %d lines, want ≤ %d", len(lines), ciFailureLogTailLines)
	}
	if !strings.Contains(tail, "FAILED-LAST") {
		t.Fatalf("LogTail missing the actual tail content: %q", tail)
	}
}

func TestObserve_LogTailFetchFailureIsBestEffort(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.prData(func(pr map[string]any) {
		commits := pr["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["contexts"].(map[string]any)["nodes"] = []any{
			map[string]any{
				"__typename": "CheckRun",
				"name":       "build",
				"status":     "COMPLETED",
				"conclusion": "FAILURE",
				"databaseId": float64(9001),
			},
		}
	})
	fx.install(t, f)
	// Job-log endpoint returns 500 — the observation must still come back
	// Fetched=true with a synthetic LogTail.
	f.on(http.MethodGet, "/repos/octocat/hello/actions/jobs/9001/logs", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"message":"server exploded"}`, http.StatusInternalServerError)
	})
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Fetched {
		t.Fatalf("Fetched = false; log-fetch failures must not flip the whole observation")
	}
	if got := obs.Checks[0].LogTail; !strings.HasPrefix(got, "<log fetch failed:") {
		t.Fatalf("LogTail = %q; want a synthetic <log fetch failed:...> sentinel", got)
	}
}

func TestObserve_MergeabilityStates(t *testing.T) {
	cases := []struct {
		name       string
		mutateREST func(map[string]any)
		mutateGQL  func(map[string]any)
		want       domain.Mergeability
	}{
		{
			name: "mergeable",
			// base fixture is the happy path
			mutateREST: func(m map[string]any) {},
			mutateGQL:  func(m map[string]any) {},
			want:       domain.MergeMergeable,
		},
		{
			name: "conflicting via merge_state_status=DIRTY",
			mutateREST: func(m map[string]any) {
				m["mergeable_state"] = "dirty"
			},
			mutateGQL: func(m map[string]any) {
				m["mergeable"] = "CONFLICTING"
				m["mergeStateStatus"] = "DIRTY"
			},
			want: domain.MergeConflicting,
		},
		{
			name: "blocked by review",
			mutateREST: func(m map[string]any) {
				m["mergeable_state"] = "blocked"
			},
			mutateGQL: func(m map[string]any) {
				m["mergeStateStatus"] = "BLOCKED"
				m["reviewDecision"] = "CHANGES_REQUESTED"
			},
			want: domain.MergeBlocked,
		},
		{
			name: "unstable via merge_state_status=UNSTABLE",
			mutateREST: func(m map[string]any) {
				m["mergeable_state"] = "unstable"
			},
			mutateGQL: func(m map[string]any) {
				m["mergeStateStatus"] = "UNSTABLE"
			},
			want: domain.MergeUnstable,
		},
		{
			name: "unknown when github hasn't computed yet",
			mutateREST: func(m map[string]any) {
				m["mergeable"] = nil
				m["mergeable_state"] = "unknown"
			},
			mutateGQL: func(m map[string]any) {
				m["mergeable"] = "UNKNOWN"
				m["mergeStateStatus"] = "UNKNOWN"
			},
			want: domain.MergeUnknown,
		},
		{
			// Load-bearing aa-18 contract: CI failing must force
			// MergeBlocked even when GitHub still reports the rollup
			// as CLEAN (mergeStateStatus has not yet flipped to
			// UNSTABLE). Without this guard the LCM would think a
			// failing-CI PR is ready to merge.
			name: "ci failing forces blocked even when mergeStateStatus is CLEAN",
			mutateREST: func(m map[string]any) {
				m["mergeable_state"] = "clean"
			},
			mutateGQL: func(m map[string]any) {
				m["mergeable"] = "MERGEABLE"
				m["mergeStateStatus"] = "CLEAN"
				commits := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
				commit := commits["commit"].(map[string]any)
				roll := commit["statusCheckRollup"].(map[string]any)
				// databaseId=0 so the provider skips the per-job log
				// fetch (this test is about mergeability, not log tail).
				roll["contexts"].(map[string]any)["nodes"] = []any{
					map[string]any{"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "FAILURE", "databaseId": float64(0)},
				}
			},
			want: domain.MergeBlocked,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			fx := basePRFixture()
			tc.mutateREST(fx.rest)
			fx.prData(tc.mutateGQL)
			fx.install(t, f)
			p := newProviderForTest(t, f)
			obs, err := p.Observe(ctx(), fx.prURL())
			if err != nil {
				t.Fatalf("Observe: %v", err)
			}
			if obs.Mergeability != tc.want {
				t.Fatalf("Mergeability = %q, want %q", obs.Mergeability, tc.want)
			}
		})
	}
}

func TestObserve_ReviewDecisions(t *testing.T) {
	cases := []struct {
		name     string
		decision any
		want     domain.ReviewDecision
	}{
		{"approved", "APPROVED", domain.ReviewApproved},
		{"changes requested", "CHANGES_REQUESTED", domain.ReviewChangesRequest},
		{"review required", "REVIEW_REQUIRED", domain.ReviewRequired},
		{"none / null", nil, domain.ReviewNone},
		{"unrecognized falls to none", "WAT", domain.ReviewNone},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			fx := basePRFixture()
			fx.prData(func(pr map[string]any) { pr["reviewDecision"] = tc.decision })
			fx.install(t, f)
			p := newProviderForTest(t, f)
			obs, err := p.Observe(ctx(), fx.prURL())
			if err != nil {
				t.Fatalf("Observe: %v", err)
			}
			if obs.Review != tc.want {
				t.Fatalf("Review = %q, want %q", obs.Review, tc.want)
			}
		})
	}
}

func TestObserve_BotAuthorFiltering(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.prData(func(pr map[string]any) {
		pr["reviewThreads"] = map[string]any{"nodes": []any{
			map[string]any{
				"id":         "T1",
				"isResolved": false,
				"comments": map[string]any{"nodes": []any{
					map[string]any{
						"id":                "C1",
						"body":              "real human concern",
						"path":              "foo/bar.go",
						"line":              float64(12),
						"url":               "https://github.com/octocat/hello/pull/42#discussion_r1",
						"pullRequestReview": map[string]any{"databaseId": float64(4_876_751_117)},
						"author":            map[string]any{"login": "alice", "__typename": "User"},
					},
				}},
			},
			// Bot thread — must be filtered out entirely.
			map[string]any{
				"id":         "T2",
				"isResolved": false,
				"comments": map[string]any{"nodes": []any{
					map[string]any{
						"id":     "C2",
						"body":   "dependabot says update",
						"path":   "go.mod",
						"line":   float64(1),
						"author": map[string]any{"login": "dependabot[bot]", "__typename": "Bot"},
					},
				}},
			},
			// Resolved thread — must also be filtered out.
			map[string]any{
				"id":         "T3",
				"isResolved": true,
				"comments": map[string]any{"nodes": []any{
					map[string]any{"id": "C3", "body": "lgtm now", "author": map[string]any{"login": "bob", "__typename": "User"}},
				}},
			},
			// Login like "robothon" — must NOT be treated as a bot (aa-18
			// flagged the strings.Contains(login,"bot") fallback as a
			// false-positive magnet; we use the typed signal only).
			map[string]any{
				"id":         "T4",
				"isResolved": false,
				"comments": map[string]any{"nodes": []any{
					map[string]any{"id": "C4", "body": "actual comment", "path": "a.go", "line": float64(3), "author": map[string]any{"login": "robothon", "__typename": "User"}},
				}},
			},
		}}
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if len(obs.Comments) != 2 {
		t.Fatalf("Comments = %#v; want exactly 2 (alice + robothon)", obs.Comments)
	}
	authors := []string{obs.Comments[0].Author, obs.Comments[1].Author}
	if !contains(authors, "alice") {
		t.Errorf("missing alice's comment: %v", authors)
	}
	if !contains(authors, "robothon") {
		t.Errorf("robothon misclassified as bot: %v", authors)
	}
	for _, c := range obs.Comments {
		if c.Resolved {
			t.Errorf("comment %q marked Resolved=true; observation set is unresolved-only", c.ID)
		}
	}
	if obs.Comments[0].ThreadID != "T1" || obs.Comments[0].ReviewID != "4876751117" || obs.Comments[0].URL != "https://github.com/octocat/hello/pull/42#discussion_r1" {
		t.Fatalf("first comment lost URL/thread metadata: %#v", obs.Comments[0])
	}
}

// TestObserve_AllBotThreadsYieldsNilComments pins that a PR whose review
// threads are 100% bot-authored produces Comments == nil but a fully
// fetched observation. The PR Manager downstream must handle a nil
// Comments slice without panicking, and Fetched=true means lifecycle
// can still apply the rest of the observation.
func TestObserve_AllBotThreadsYieldsNilComments(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.prData(func(pr map[string]any) {
		pr["reviewThreads"] = map[string]any{"nodes": []any{
			map[string]any{
				"id":         "T-bot-only",
				"isResolved": false,
				"comments": map[string]any{"nodes": []any{
					map[string]any{"id": "C1", "body": "auto-merged", "author": map[string]any{"login": "dependabot[bot]", "__typename": "Bot"}},
					map[string]any{"id": "C2", "body": "renovate", "author": map[string]any{"login": "renovate[bot]", "__typename": "Bot"}},
				}},
			},
		}}
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if !obs.Fetched {
		t.Fatalf("Fetched = false; want true even when all comments are bots")
	}
	if len(obs.Comments) != 0 {
		t.Fatalf("Comments = %#v; want empty (all authors are bots)", obs.Comments)
	}
}

func contains(ss []string, x string) bool {
	for _, s := range ss {
		if s == x {
			return true
		}
	}
	return false
}

func TestObserve_ETag304Cached(t *testing.T) {
	// Second call to the REST pull endpoint must send If-None-Match and
	// reuse the cached body, while still completing the rest of the
	// observation (GraphQL is always re-fetched — there's no cache for it).
	f := newFakeGH(t)
	fx := basePRFixture()
	var restHits int
	restPath := "/repos/" + fx.owner + "/" + fx.repo + "/pulls/" + strconv.Itoa(fx.number)
	f.on(http.MethodGet, restPath, func(w http.ResponseWriter, r *http.Request) {
		restHits++
		if r.Header.Get("If-None-Match") == `W/"v1"` {
			w.Header().Set("ETag", `W/"v1"`)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `W/"v1"`)
		_ = json.NewEncoder(w).Encode(fx.rest)
	})
	f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(fx.graphql)
	})
	p := newProviderForTest(t, f)

	first, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("first Observe: %v", err)
	}
	second, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("second Observe: %v", err)
	}
	if first.CI != second.CI || first.Mergeability != second.Mergeability {
		t.Fatalf("304 replay diverged: %#v vs %#v", first, second)
	}
	if !second.Fetched {
		t.Fatalf("second Fetched = false despite 304 hit")
	}
	if restHits != 2 {
		t.Fatalf("expected 2 hits to the REST pull endpoint (one fresh, one 304), got %d", restHits)
	}
	// And: the second call must have actually sent If-None-Match.
	var sentConditional bool
	for _, r := range f.calls() {
		if r.Method == http.MethodGet && r.Path == restPath && r.Header.Get("If-None-Match") != "" {
			sentConditional = true
			break
		}
	}
	if !sentConditional {
		t.Fatalf("second call did not send If-None-Match; ETag cache is broken")
	}
}

func TestObserve_PrimaryRateLimit(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	reset := time.Now().Add(2 * time.Minute).Unix()
	f.on(http.MethodGet, "/repos/octocat/hello/pulls/42", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(reset, 10))
		http.Error(w, `{"message":"API rate limit exceeded"}`, http.StatusForbidden)
	})
	// GraphQL would never be reached in this scenario.
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if !errors.Is(err, ErrRateLimited) {
		t.Fatalf("err = %v, want ErrRateLimited", err)
	}
	if obs.Fetched {
		t.Fatalf("Fetched = true on rate-limit error; want false")
	}
	var rle *RateLimitError
	if !errors.As(err, &rle) {
		t.Fatalf("err = %v, want *RateLimitError", err)
	}
	if rle.ResetAt.Unix() != reset {
		t.Fatalf("ResetAt = %d, want %d", rle.ResetAt.Unix(), reset)
	}
}

func TestObserve_SecondaryRateLimit(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	f.on(http.MethodGet, "/repos/octocat/hello/pulls/42", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "30")
		http.Error(w, `{"message":"You have exceeded a secondary rate limit"}`, http.StatusForbidden)
	})
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if !errors.Is(err, ErrRateLimited) {
		t.Fatalf("err = %v, want ErrRateLimited", err)
	}
	if obs.Fetched {
		t.Fatalf("Fetched = true on rate-limit error")
	}
	var rle *RateLimitError
	if !errors.As(err, &rle) {
		t.Fatalf("err = %v, want *RateLimitError", err)
	}
	if rle.RetryAfter != 30*time.Second {
		t.Fatalf("RetryAfter = %v, want 30s", rle.RetryAfter)
	}
}

func TestGraphQLRateLimitCarriesReset(t *testing.T) {
	f := newFakeGH(t)
	reset := time.Now().Add(20 * time.Minute).Unix()
	f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(reset, 10))
		_, _ = w.Write([]byte(`{"data":null,"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded for user ID 1."}]}`))
	})
	_, err := newProviderForTest(t, f).ListPRsByRepo(ctx(), prListRepo, time.Time{})
	var rle *RateLimitError
	if !errors.As(err, &rle) || rle.ResetAt.Unix() != reset {
		t.Fatalf("err = %v, want a rate limit that resets at %d", err, reset)
	}
}

func TestObserve_AuthFailedSurfacesAsErrAuthFailed(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	f.on(http.MethodGet, "/repos/octocat/hello/pulls/42", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"message":"Bad credentials"}`, http.StatusUnauthorized)
	})
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("err = %v, want ErrAuthFailed", err)
	}
	if obs.Fetched {
		t.Fatalf("Fetched = true on auth-failed; want false")
	}
}

func TestObserve_MalformedJSONIsNotFetched(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	f.on(http.MethodGet, "/repos/octocat/hello/pulls/42", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{not valid json`))
	})
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err == nil {
		t.Fatalf("expected decode error, got nil")
	}
	if obs.Fetched {
		t.Fatalf("Fetched = true on decode failure; want false")
	}
}

func TestObserve_NetworkErrorIsNotFetched(t *testing.T) {
	// Point the provider at a closed server to force a transport error.
	f := newFakeGH(t)
	p, err := NewProvider(ProviderOptions{
		Token:      StaticTokenSource("tkn"),
		HTTPClient: &http.Client{Timeout: 200 * time.Millisecond},
		RESTBase:   "http://127.0.0.1:1", // reserved port; refuses connections
		GraphQLURL: "http://127.0.0.1:1/graphql",
	})
	if err != nil {
		t.Fatalf("NewProvider: %v", err)
	}
	obs, observeErr := p.Observe(ctx(), "https://github.com/o/r/pull/1")
	if observeErr == nil {
		t.Fatalf("expected network error, got nil")
	}
	if obs.Fetched {
		t.Fatalf("Fetched = true on network error; want false")
	}
	// Reference f so the test linter doesn't flag it; we don't use the
	// fake here but the helper is the canonical way to scope a test.
	_ = f
}

func TestObserve_TokenInjectedAsBearer(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.install(t, f)
	p := newProviderForTest(t, f)
	if _, err := p.Observe(ctx(), fx.prURL()); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	for _, r := range f.calls() {
		if got := r.Header.Get("Authorization"); got != "Bearer tkn-test" {
			t.Fatalf("Authorization header on %s %s = %q, want Bearer tkn-test", r.Method, r.Path, got)
		}
	}
}

func TestStaticTokenSourceRejectsBlank(t *testing.T) {
	if _, err := StaticTokenSource("").Token(context.Background()); !errors.Is(err, ErrNoToken) {
		t.Fatalf("err = %v, want ErrNoToken", err)
	}
	if _, err := StaticTokenSource("   ").Token(context.Background()); !errors.Is(err, ErrNoToken) {
		t.Fatalf("blank-with-spaces: err = %v, want ErrNoToken", err)
	}
}

func TestGHTokenSourceUsesInjectedHook(t *testing.T) {
	calls := 0
	src := &GHTokenSource{
		GH: func(ctx context.Context) (string, error) {
			calls++
			return "from-gh\n", nil
		},
		TokenTTL: time.Hour,
	}
	tok, err := src.Token(context.Background())
	if err != nil {
		t.Fatalf("Token: %v", err)
	}
	if tok != "from-gh" {
		t.Fatalf("Token = %q, want %q", tok, "from-gh")
	}
	// Second call within TTL must be cached.
	if _, err := src.Token(context.Background()); err != nil {
		t.Fatalf("second Token: %v", err)
	}
	if calls != 1 {
		t.Fatalf("GH called %d times; want 1 (cache miss only)", calls)
	}
	// Invalidate and the next call must re-run.
	src.InvalidateToken()
	if _, err := src.Token(context.Background()); err != nil {
		t.Fatalf("third Token: %v", err)
	}
	if calls != 2 {
		t.Fatalf("after invalidate, GH called %d times; want 2", calls)
	}
}

// TestGHAuthTokenStandIn is the gh stand-in for TestGHAuthTokenCleansUpHelperThatHoldsOutput.
// It is not a test of the product. With AO_GH_STANDIN unset it returns immediately.
func TestGHAuthTokenStandIn(t *testing.T) {
	switch os.Getenv("AO_GH_STANDIN") {
	case "child":
		if err := os.WriteFile(os.Getenv("AO_GH_HELPER_PID"), []byte(strconv.Itoa(os.Getpid())), 0o644); err != nil {
			t.Fatal(err)
		}
		release := os.Getenv("AO_GH_RELEASE")
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(release); err == nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	case "parent":
		cmd := exec.Command(os.Args[0], "-test.run=^TestGHAuthTokenStandIn$")
		cmd.Env = append(os.Environ(), "AO_GH_STANDIN=child")
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		if err := cmd.Start(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		pidFile := os.Getenv("AO_GH_HELPER_PID")
		deadline := time.Now().Add(5 * time.Second)
		for {
			data, err := os.ReadFile(pidFile)
			if err == nil && strings.TrimSpace(string(data)) != "" {
				break
			}
			if time.Now().After(deadline) {
				fmt.Fprintln(os.Stderr, "helper did not start")
				os.Exit(1)
			}
			time.Sleep(10 * time.Millisecond)
		}
		calls := os.Getenv("AO_GH_CALLS")
		if err := os.WriteFile(calls, append(readCalls(calls), 'x'), 0o644); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("gho_standin")
		os.Exit(0)
	}
}

func readCalls(path string) []byte {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return data
}

func TestGHAuthTokenCleansUpHelperThatHoldsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("stand-in uses a Unix process group")
	}
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "helper.pid")
	calls := filepath.Join(dir, "calls")
	release := filepath.Join(dir, "release")
	script := filepath.Join(dir, "gh")
	body := "#!/bin/sh\nexport AO_GH_STANDIN=parent\nexec \"$AO_TEST_BIN\" -test.run=^TestGHAuthTokenStandIn$\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("AO_TEST_BIN", os.Args[0])
	t.Setenv("AO_GH_HELPER_PID", pidFile)
	t.Setenv("AO_GH_CALLS", calls)
	t.Setenv("AO_GH_RELEASE", release)
	stopHelper := func() {
		_ = os.WriteFile(release, []byte("x"), 0o644)
		data, err := os.ReadFile(pidFile)
		if err != nil {
			return
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err == nil && pid > 0 {
			if proc, findErr := os.FindProcess(pid); findErr == nil {
				_ = proc.Kill()
			}
		}
	}
	t.Cleanup(stopHelper)

	lookup := func() string {
		t.Helper()
		type result struct {
			out string
			err error
		}
		done := make(chan result, 1)
		go func() {
			out, err := ghAuthToken(context.Background())
			done <- result{out, err}
		}()
		select {
		case got := <-done:
			if got.err != nil {
				t.Fatalf("lookup: %v", got.err)
			}
			if strings.TrimSpace(got.out) != "gho_standin" {
				t.Fatalf("token = %q", got.out)
			}
			return got.out
		case <-time.After(2 * time.Second):
			t.Fatal("lookup did not return while the helper held the output pipe")
		}
		return ""
	}
	lookup()
	waitHelperGone(t, pidFile)
	if err := os.Remove(pidFile); err != nil {
		t.Fatal(err)
	}
	lookup()
	waitHelperGone(t, pidFile)
	data, err := os.ReadFile(calls)
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(data), "x"); n != 2 {
		t.Fatalf("gh runs = %d, want 2", n)
	}
}

func waitHelperGone(t *testing.T, pidFile string) {
	t.Helper()
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		t.Fatalf("helper pid %q", data)
	}
	deadline := time.Now().Add(2 * time.Second)
	for processalive.Alive(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("helper %d still running", pid)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A partial visible set can hide a failing context on a later page.
func TestCISummary_CIPaginationDegradesPassingToUnknown(t *testing.T) {
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		ctxs := statusRollup(m)["contexts"].(map[string]any)
		// One visible passing context, but hasNextPage=true so a
		// failure could be hiding in the unseen tail.
		ctxs["nodes"] = []any{
			map[string]any{"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"},
		}
		ctxs["pageInfo"] = map[string]any{"hasNextPage": true}
	})
	if got := ciSummaryFromGraphQL(pr); got != domain.CIUnknown {
		t.Fatalf("CI = %q, want CIUnknown (hasNextPage must degrade passing)", got)
	}
}

func TestCISummary_CIPaginationDoesNotMaskUnmatchableFailure(t *testing.T) {
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		ctxs := statusRollup(m)["contexts"].(map[string]any)
		ctxs["nodes"] = []any{
			map[string]any{"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "FAILURE", "databaseId": float64(0)},
		}
		ctxs["pageInfo"] = map[string]any{"hasNextPage": true}
	})
	if got := ciSummaryFromGraphQL(pr); got != domain.CIFailing {
		t.Fatalf("CI = %q, want CIFailing for a check without workflow metadata", got)
	}
}

func TestCISummary_CIPaginationDefersSupersedableFailures(t *testing.T) {
	for _, conclusion := range []string{"FAILURE", "CANCELLED"} {
		t.Run(conclusion, func(t *testing.T) {
			fx := basePRFixture()
			var pr map[string]any
			fx.prData(func(m map[string]any) {
				pr = m
				contexts := statusRollup(m)["contexts"].(map[string]any)
				check := actionsCheckRun("Go", "lint", conclusion, 1)
				check["databaseId"] = float64(0) // Skip optional job-log enrichment.
				contexts["nodes"] = []any{check}
				contexts["pageInfo"] = map[string]any{"hasNextPage": true}
			})
			if got := ciSummaryFromGraphQL(pr); got != domain.CIUnknown {
				t.Fatalf("CI = %q, want unknown until later pages can rule out a newer run", got)
			}
		})
	}
}

func TestObserve_FetchesRemainingCheckContexts(t *testing.T) {
	cases := []struct {
		name, first, second string
		wantCI              domain.CIState
		wantCheckStatus     domain.PRCheckStatus
	}{
		{name: "superseded cancellation", first: "CANCELLED", second: "SUCCESS", wantCI: domain.CIPassing, wantCheckStatus: domain.PRCheckPassed},
		{name: "current cancellation", first: "SUCCESS", second: "CANCELLED", wantCI: domain.CIFailing, wantCheckStatus: domain.PRCheckCancelled},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGH(t)
			fx := basePRFixture()
			var firstPR map[string]any
			fx.prData(func(pr map[string]any) {
				firstPR = pr
				roll := statusRollup(pr)
				roll["state"] = "FAILURE"
				first := actionsCheckRun("Go", "lint", tc.first, 1)
				first["databaseId"] = float64(0)
				contexts := roll["contexts"].(map[string]any)
				contexts["nodes"] = []any{first}
				contexts["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": "cursor-1"}
			})
			fx.install(t, fake)
			page := basePRFixture()
			var pagePR map[string]any
			page.prData(func(pr map[string]any) {
				pagePR = pr
				second := actionsCheckRun("Go", "lint", tc.second, 2)
				second["databaseId"] = float64(0)
				second["detailsUrl"] = "https://example.com/checks/current-lint"
				contexts := statusRollup(pr)["contexts"].(map[string]any)
				contexts["nodes"] = []any{second}
				contexts["pageInfo"] = map[string]any{"hasNextPage": false}
			})
			fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				body, _ := io.ReadAll(r.Body)
				switch fake.callsTo(http.MethodPost, "/graphql") {
				case 1:
					if !strings.Contains(string(body), "pageInfo{ hasNextPage endCursor }") {
						t.Error("initial GraphQL query does not request endCursor")
						delete(statusContexts(firstPR)["pageInfo"].(map[string]any), "endCursor")
					}
					_ = json.NewEncoder(w).Encode(fx.graphql)
				case 2:
					if !strings.Contains(string(body), `after:\"cursor-1\"`) && !strings.Contains(string(body), `after:"cursor-1"`) {
						t.Fatalf("fallback query missing cursor, body=%s", body)
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repo": map[string]any{"pullRequest": pagePR}}})
				default:
					t.Fatal("unexpected GraphQL request")
				}
			})

			obs, err := newProviderForTest(t, fake).Observe(ctx(), fx.prURL())
			if err != nil {
				t.Fatalf("Observe: %v", err)
			}
			if !obs.Fetched || obs.CI != tc.wantCI || len(obs.Checks) != 1 || obs.Checks[0].Status != tc.wantCheckStatus || obs.Checks[0].URL != "https://example.com/checks/current-lint" {
				t.Fatalf("observation = %+v, want current %s check and CI %q", obs, tc.wantCheckStatus, tc.wantCI)
			}
			if got := fake.callsTo(http.MethodPost, "/graphql"); got != 2 {
				t.Fatalf("GraphQL calls = %d, want initial and next page", got)
			}
		})
	}
}

func TestObserve_CheckContextPageFailureDoesNotMarkFetched(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	fx.prData(func(pr map[string]any) {
		contexts := statusRollup(pr)["contexts"].(map[string]any)
		contexts["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": "cursor-1"}
	})
	fx.install(t, fake)
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		if fake.callsTo(http.MethodPost, "/graphql") == 1 {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(fx.graphql)
			return
		}
		http.Error(w, "page unavailable", http.StatusBadGateway)
	})

	obs, err := newProviderForTest(t, fake).Observe(ctx(), fx.prURL())
	if err == nil || obs.Fetched {
		t.Fatalf("observation = %+v, err = %v; want failed observation on required page fetch", obs, err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 2 {
		t.Fatalf("GraphQL calls = %d, want initial and next page", got)
	}
}

// TestObserve_StatusContextLegacyHasNoLogTail pins that we do NOT try to
// fetch a job log for a legacy commit-status row (those have no Actions
// job ID, so /actions/jobs/0/logs would 404 if we let the path leak).
func TestObserve_StatusContextLegacyHasNoLogTail(t *testing.T) {
	f := newFakeGH(t)
	fx := basePRFixture()
	fx.prData(func(pr map[string]any) {
		commits := pr["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["contexts"].(map[string]any)["nodes"] = []any{
			map[string]any{"__typename": "StatusContext", "context": "ci/legacy", "state": "FAILURE", "targetUrl": "https://ci"},
		}
	})
	fx.install(t, f)
	p := newProviderForTest(t, f)

	obs, err := p.Observe(ctx(), fx.prURL())
	if err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if obs.CI != domain.CIFailing {
		t.Fatalf("CI = %q, want failing", obs.CI)
	}
	if len(obs.Checks) != 1 {
		t.Fatalf("Checks = %#v", obs.Checks)
	}
	if obs.Checks[0].LogTail != "" {
		t.Fatalf("LogTail = %q; want empty (StatusContext has no job log)", obs.Checks[0].LogTail)
	}
	if f.callsTo(http.MethodGet, "/repos/octocat/hello/actions/jobs/0/logs") != 0 {
		t.Fatalf("unexpected attempt to fetch a /actions/jobs/0/logs URL")
	}
}

// TestObserve_AssertsPRObservationShape is a belt-and-braces compile-time
// guard that PRObservation has the fields we depend on. If the port adds
// or renames a field, this test fails to compile rather than failing at
// runtime.
func TestObserve_AssertsPRObservationShape(t *testing.T) {
	var o ports.PRObservation
	o.Fetched = true
	o.URL = ""
	o.Number = 0
	o.Draft = false
	o.Merged = false
	o.Closed = false
	o.CI = domain.CIUnknown
	o.Review = domain.ReviewNone
	o.Mergeability = domain.MergeUnknown
	o.Checks = nil
	o.Comments = nil
	_ = o
}

func TestSCMChecksFromGraphQL_StatusContextUsesState(t *testing.T) {
	pr := map[string]any{
		"commits": map[string]any{"nodes": []any{
			map[string]any{"commit": map[string]any{"statusCheckRollup": map[string]any{
				"contexts": map[string]any{"nodes": []any{
					map[string]any{"__typename": "StatusContext", "context": "legacy", "state": "FAILURE", "targetUrl": "https://ci/legacy", "createdAt": "2026-12-10T08:00:00Z"},
					map[string]any{"__typename": "CheckRun", "name": "actions", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci/actions", "completedAt": "2026-12-10T08:05:00Z"},
				}},
			}}},
		}},
	}
	checks := scmChecksFromGraphQL(pr)
	if len(checks) != 2 {
		t.Fatalf("checks = %d, want 2: %+v", len(checks), checks)
	}
	if checks[0].Name != "legacy" || checks[0].Status != string(domain.PRCheckFailed) || checks[0].Conclusion != "failure" {
		t.Fatalf("legacy StatusContext not normalized from state: %+v", checks[0])
	}
	if checks[1].Name != "actions" || checks[1].Status != string(domain.PRCheckPassed) || checks[1].Conclusion != "success" {
		t.Fatalf("CheckRun not normalized from conclusion: %+v", checks[1])
	}
	if got := checks[0].CompletedAt.UTC().Format(time.RFC3339); got != "2026-12-10T08:00:00Z" {
		t.Fatalf("StatusContext CompletedAt = %s, want its createdAt", got)
	}
	if got := checks[1].CompletedAt.UTC().Format(time.RFC3339); got != "2026-12-10T08:05:00Z" {
		t.Fatalf("CheckRun CompletedAt = %s, want its completedAt", got)
	}
}

func TestSCMThreadFromGraphQLMarksThreadBotOnlyWhenAllCommentsAreBots(t *testing.T) {
	mixed := scmThreadFromGraphQL(map[string]any{
		"id":         "T-mixed",
		"path":       "main.go",
		"line":       float64(12),
		"isResolved": false,
		"comments": map[string]any{"nodes": []any{
			map[string]any{"id": "C-human", "body": "please fix", "author": map[string]any{"login": "alice", "__typename": "User"}},
			map[string]any{"id": "C-bot", "body": "automated note", "author": map[string]any{"login": "review-bot", "__typename": "Bot"}},
		}},
	})
	if mixed.IsBot {
		t.Fatalf("mixed human+bot thread marked as bot: %+v", mixed)
	}
	if len(mixed.Comments) != 2 || mixed.Comments[0].IsBot || !mixed.Comments[1].IsBot {
		t.Fatalf("comment bot flags not preserved on mixed thread: %+v", mixed.Comments)
	}

	allBot := scmThreadFromGraphQL(map[string]any{
		"id":         "T-bot",
		"path":       "main.go",
		"line":       float64(12),
		"isResolved": false,
		"comments": map[string]any{"nodes": []any{
			map[string]any{"id": "C-bot-1", "body": "automated note", "author": map[string]any{"login": "review-bot", "__typename": "Bot"}},
			map[string]any{"id": "C-bot-2", "body": "more automation", "author": map[string]any{"login": "other-bot", "__typename": "Bot"}},
		}},
	})
	if !allBot.IsBot {
		t.Fatalf("all-bot thread not marked as bot: %+v", allBot)
	}
}

// A thread longer than the first comments read still shows its latest one:
// the PR author's reply there is what says the agent answered it.
func TestSCMThreadFromGraphQLKeepsTheLatestCommentPastTheFirstFive(t *testing.T) {
	reviewer := map[string]any{"login": "alice", "__typename": "User"}
	first := []any{}
	for i := 1; i <= githubReviewCommentLimitPerThread; i++ {
		first = append(first, map[string]any{"id": fmt.Sprintf("C%d", i), "body": "more", "author": reviewer, "createdAt": fmt.Sprintf("2026-12-07T10:0%d:00Z", i)})
	}
	reply := map[string]any{"id": "C9", "body": "Fixed in abc123.", "author": map[string]any{"login": "darrenator", "__typename": "User"}, "createdAt": "2026-12-07T11:00:00Z"}
	long := scmThreadFromGraphQL(map[string]any{
		"id": "T-long", "path": "main.go", "isResolved": false,
		"comments":      map[string]any{"nodes": first},
		"latestComment": map[string]any{"nodes": []any{reply}},
	})
	if got := len(long.Comments); got != githubReviewCommentLimitPerThread+1 || long.Comments[got-1].ID != "C9" || long.Comments[got-1].Author != "darrenator" {
		t.Fatalf("comments = %+v, want the first %d and the latest reply", long.Comments, githubReviewCommentLimitPerThread)
	}

	short := scmThreadFromGraphQL(map[string]any{
		"id": "T-short", "path": "main.go", "isResolved": false,
		"comments":      map[string]any{"nodes": first[:2]},
		"latestComment": map[string]any{"nodes": []any{first[1]}},
	})
	if len(short.Comments) != 2 {
		t.Fatalf("comments = %+v, want the latest comment counted once", short.Comments)
	}
	for _, bodies := range []bool{true, false} {
		if fields := reviewThreadFields(bodies); !strings.Contains(fields, "latestComment: comments(last:1)") || strings.Contains(fields, "id body") != bodies {
			t.Fatalf("thread fields (bodies %t) = %s, want the latest comment, with bodies only when asked", bodies, fields)
		}
	}
}

func TestSCMObservationUsesRollupStateWhenContextsPaginated(t *testing.T) {
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		commits := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["state"] = "FAILURE"
		ctxs := roll["contexts"].(map[string]any)
		ctxs["nodes"] = []any{
			map[string]any{"__typename": "CheckRun", "name": "visible-pass", "status": "COMPLETED", "conclusion": "SUCCESS"},
		}
		ctxs["pageInfo"] = map[string]any{"hasNextPage": true}
	})
	obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}, pr)
	if obs.CI.Summary != string(domain.CIFailing) {
		t.Fatalf("observer CI summary = %q, want failing from aggregate rollup state", obs.CI.Summary)
	}
}

// A PR whose head is a fork's branch or the repository's default branch is
// flagged, so the stack-parent lookup never treats it as a stack base.
func TestSCMObservationFlagsHeadsThatCannotBeStackParents(t *testing.T) {
	defaultBranch := func(name string) map[string]any {
		return map[string]any{"defaultBranchRef": map[string]any{"name": name}}
	}
	cases := []struct {
		name               string
		head               string
		crossRepository    bool
		headRepository     any
		wantFork, wantMain bool
	}{
		{name: "feature branch", head: "feat/base", headRepository: defaultBranch("main")},
		{name: "sync from main", head: "main", headRepository: defaultBranch("main"), wantMain: true},
		{name: "fork branch", head: "develop", crossRepository: true, headRepository: defaultBranch("develop"), wantFork: true},
		{name: "deleted fork", head: "patch-1", crossRepository: true, headRepository: nil, wantFork: true},
		{name: "empty repository", head: "main", headRepository: map[string]any{"defaultBranchRef": nil}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				m["headRefName"] = tc.head
				m["isCrossRepository"] = tc.crossRepository
				m["headRepository"] = tc.headRepository
			})
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}, pr)
			if obs.PR.HeadFromFork != tc.wantFork || obs.PR.HeadIsDefaultBranch != tc.wantMain {
				t.Fatalf("fork=%v default=%v, want fork=%v default=%v", obs.PR.HeadFromFork, obs.PR.HeadIsDefaultBranch, tc.wantFork, tc.wantMain)
			}
		})
	}
	if !strings.Contains(scmPRFields(), "isCrossRepository headRepository{ defaultBranchRef{ name } }") {
		t.Fatal("PR query does not read the head repository facts")
	}
}

func actionsCheckRun(workflow, name, conclusion string, id float64) map[string]any {
	n := map[string]any{"__typename": "CheckRun", "name": name, "status": "COMPLETED", "conclusion": conclusion, "databaseId": id}
	if workflow != "" {
		workflowIDs := map[string]float64{"Go": 1, "Frontend": 2, "CLI E2E": 3, "CI": 4}
		n["checkSuite"] = map[string]any{"workflowRun": map[string]any{"event": "pull_request", "runNumber": id, "runAttempt": 1, "workflow": map[string]any{"name": workflow, "databaseId": workflowIDs[workflow]}}}
	}
	return n
}

func actionsCheckRunAt(workflow, name, conclusion string, id, number, attempt float64) map[string]any {
	n := actionsCheckRun(workflow, name, conclusion, id)
	run := n["checkSuite"].(map[string]any)["workflowRun"].(map[string]any)
	run["runNumber"], run["runAttempt"] = number, attempt
	return n
}

func TestCurrentCancelledCheckIsFailing(t *testing.T) {
	var pr map[string]any
	basePRFixture().prData(func(m map[string]any) {
		pr = m
		commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["state"] = "FAILURE"
		old := actionsCheckRun("Go", "lint", "SUCCESS", 1)
		current := actionsCheckRun("Go", "lint", "CANCELLED", 2)
		current["detailsUrl"] = "https://example.com/checks/2"
		roll["contexts"] = map[string]any{"nodes": []any{old, current}, "pageInfo": map[string]any{"hasNextPage": false}}
	})
	if got := ciSummaryFromGraphQL(pr); got != domain.CIFailing {
		t.Fatalf("summary = %q, want failing for the newest cancelled occurrence", got)
	}
	obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello"}, Number: 42}, pr)
	if obs.CI.Summary != string(domain.CIFailing) {
		t.Fatalf("observer summary = %q, want failing", obs.CI.Summary)
	}
	if len(obs.CI.FailedChecks) != 1 || obs.CI.FailedChecks[0].URL != "https://example.com/checks/2" {
		t.Fatalf("failed checks = %#v, want current cancelled check link", obs.CI.FailedChecks)
	}
	statusRollup(pr)["state"] = "PENDING"
	if got := scmCISummary(pr); got != domain.CIFailing {
		t.Fatalf("observer summary with stale rollup = %q, want failing from current check", got)
	}
}

func TestCISummaryUnknownConclusionBlocksPassing(t *testing.T) {
	var pr map[string]any
	basePRFixture().prData(func(m map[string]any) {
		pr = m
		commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["state"] = "PENDING"
		roll["contexts"] = map[string]any{
			"nodes":    []any{actionsCheckRunAt("Go", "lint", "SUCCESS", 1, 1, 1), actionsCheckRunAt("Go", "build", "", 2, 1, 1)},
			"pageInfo": map[string]any{"hasNextPage": false},
		}
	})
	if got := ciSummaryFromGraphQL(pr); got != domain.CIUnknown {
		t.Fatalf("summary = %q, want unknown while a completed check lacks a conclusion", got)
	}
	obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello"}, Number: 42}, pr)
	if obs.CI.Summary != string(domain.CIUnknown) || len(obs.CI.FailedChecks) != 0 {
		t.Fatalf("observer CI = %+v, want unknown without failed checks", obs.CI)
	}
}

// Skipped checks count as success, as they do in GitHub's rollup. A head whose
// current checks were all skipped (a draft PR, path filters, a guard job) used
// to fall through to CIUnknown, which the PR view shows as "Checks unknown".
func TestCISummarySkippedChecks(t *testing.T) {
	inProgress := actionsCheckRun("CI", "build", "", 7)
	inProgress["status"] = "IN_PROGRESS"
	cases := []struct {
		name       string
		rollup     string
		nodes      []any
		hasNext    bool
		wantLegacy domain.CIState
		wantSCM    domain.CIState
		wantChecks int
	}{
		{
			name:       "a single skipped check is passing",
			rollup:     "SUCCESS",
			nodes:      []any{actionsCheckRun("CI", "rerun", "SKIPPED", 1)},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 1,
		},
		{
			name:   "several skipped checks are passing",
			rollup: "SUCCESS",
			nodes: []any{
				actionsCheckRun("Go", "lint", "SKIPPED", 1),
				actionsCheckRun("Frontend", "vitest", "SKIPPED", 2),
			},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 2,
		},
		{
			// STALE means the check never finished, so it is not a success.
			name:       "a stale-only head stays unknown",
			rollup:     "SUCCESS",
			nodes:      []any{actionsCheckRun("Go", "lint", "STALE", 1)},
			wantLegacy: domain.CIUnknown, wantSCM: domain.CIUnknown, wantChecks: 1,
		},
		{
			name:   "a stale check beside a passed check does not block passing",
			rollup: "SUCCESS",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "STALE", 1, 1, 1),
				actionsCheckRunAt("Go", "test", "SUCCESS", 2, 1, 1),
			},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 2,
		},
		{
			name:   "a stale check beside a skipped check is passing",
			rollup: "SUCCESS",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "STALE", 1, 1, 1),
				actionsCheckRunAt("Go", "test", "SKIPPED", 2, 1, 1),
			},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 2,
		},
		{
			name:   "skipped and passed checks are passing",
			rollup: "SUCCESS",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "SKIPPED", 1, 1, 1),
				actionsCheckRunAt("Go", "test", "SUCCESS", 2, 1, 1),
			},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 2,
		},
		{
			// The rollup still counts the superseded failure, so it must not
			// decide the verdict for a head whose current run only skipped.
			name:   "a skipped rerun of a superseded failure is passing",
			rollup: "FAILURE",
			nodes: []any{
				actionsCheckRunAt("CI", "rerun", "FAILURE", 10, 1, 1),
				actionsCheckRunAt("CI", "rerun", "SKIPPED", 20, 2, 1),
			},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 1,
		},
		{
			name:   "skipped beside a running check is pending",
			rollup: "PENDING",
			nodes: []any{
				actionsCheckRun("Go", "lint", "SKIPPED", 1),
				inProgress,
			},
			wantLegacy: domain.CIPending, wantSCM: domain.CIPending, wantChecks: 2,
		},
		{
			name:   "skipped beside a failed check is failing",
			rollup: "FAILURE",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "SKIPPED", 1, 1, 1),
				actionsCheckRunAt("Go", "test", "FAILURE", 2, 1, 1),
			},
			wantLegacy: domain.CIFailing, wantSCM: domain.CIFailing, wantChecks: 2,
		},
		{
			name:   "skipped beside a check without a conclusion stays unknown",
			rollup: "PENDING",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "SKIPPED", 1, 1, 1),
				actionsCheckRunAt("Go", "build", "", 2, 1, 1),
			},
			wantLegacy: domain.CIUnknown, wantSCM: domain.CIUnknown, wantChecks: 2,
		},
		{
			// A later page could still hold a failure; the observer then reads
			// GitHub's aggregate state instead.
			name:       "a paginated skipped page is not decided from the visible checks",
			rollup:     "FAILURE",
			nodes:      []any{actionsCheckRun("Go", "lint", "SKIPPED", 1)},
			hasNext:    true,
			wantLegacy: domain.CIUnknown, wantSCM: domain.CIFailing, wantChecks: 1,
		},
		{
			name:       "no contexts falls back to the rollup state",
			rollup:     "SUCCESS",
			nodes:      []any{},
			wantLegacy: domain.CIPassing, wantSCM: domain.CIPassing, wantChecks: 0,
		},
		{
			name:       "no contexts and no rollup state is unknown",
			rollup:     "",
			nodes:      []any{},
			wantLegacy: domain.CIUnknown, wantSCM: domain.CIUnknown, wantChecks: 0,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				roll := statusRollup(m)
				roll["state"] = tc.rollup
				roll["contexts"] = map[string]any{"nodes": tc.nodes, "pageInfo": map[string]any{"hasNextPage": tc.hasNext}}
			})
			if got := ciSummaryFromGraphQL(pr); got != tc.wantLegacy {
				t.Fatalf("ciSummaryFromGraphQL = %q, want %q", got, tc.wantLegacy)
			}
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello"}, Number: 42}, pr)
			if obs.CI.Summary != string(tc.wantSCM) {
				t.Fatalf("observer CI summary = %q, want %q", obs.CI.Summary, tc.wantSCM)
			}
			if len(obs.CI.Checks) != tc.wantChecks {
				t.Fatalf("observer checks = %#v, want %d", obs.CI.Checks, tc.wantChecks)
			}
			for _, ch := range obs.CI.FailedChecks {
				if ch.Status == string(domain.PRCheckSkipped) {
					t.Fatalf("skipped check %q reported as failed", ch.Name)
				}
			}
		})
	}
}

func TestCISummaryPreservesDifferentEventsOnSameHead(t *testing.T) {
	for _, conclusion := range []string{"FAILURE", "CANCELLED"} {
		t.Run(conclusion, func(t *testing.T) {
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				push := actionsCheckRun("Go", "lint", conclusion, 1)
				push["checkSuite"].(map[string]any)["workflowRun"].(map[string]any)["event"] = "push"
				push["detailsUrl"] = "https://example.com/checks/push-lint"
				pullRequest := actionsCheckRun("Go", "lint", "SUCCESS", 2)
				roll := statusRollup(m)
				roll["state"] = "FAILURE"
				roll["contexts"] = map[string]any{"nodes": []any{push, pullRequest}, "pageInfo": map[string]any{"hasNextPage": false}}
			})
			if got := ciSummaryFromGraphQL(pr); got != domain.CIFailing {
				t.Fatalf("summary = %q, want failing for current %s push check", got, conclusion)
			}
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello"}, Number: 42}, pr)
			if obs.CI.Summary != string(domain.CIFailing) || len(obs.CI.Checks) != 2 || len(obs.CI.FailedChecks) != 1 || obs.CI.FailedChecks[0].URL != "https://example.com/checks/push-lint" {
				t.Fatalf("observer CI = %+v, want both events and actionable push link", obs.CI)
			}
		})
	}
}

// PR #7774: the same commit ran each workflow three times; the first run was
// cancelled, and GitHub's rollup state stays FAILURE although every check's
// newest run passed.
func TestCISummaryIgnoresSupersededCheckRuns(t *testing.T) {
	superseded := []any{
		actionsCheckRunAt("Go", "lint", "CANCELLED", 1, 1, 1),
		actionsCheckRunAt("Go", "build-test", "FAILURE", 2, 1, 1),
		actionsCheckRunAt("CLI E2E", "native (ubuntu-latest)", "CANCELLED", 3, 1, 1),
		actionsCheckRunAt("Go", "lint", "SUCCESS", 10, 2, 1),
		actionsCheckRunAt("Go", "build-test", "SUCCESS", 11, 2, 1),
		actionsCheckRunAt("CLI E2E", "native (ubuntu-latest)", "SUCCESS", 12, 2, 1),
	}
	cases := []struct {
		name          string
		nodes         []any
		wantCI        domain.CIState
		wantChecks    int
		wantFailed    []string
		wantFailedIDs []string
	}{
		{name: "only superseded runs failed", nodes: superseded, wantCI: domain.CIPassing, wantChecks: 3},
		{
			name:       "same job name in another workflow still fails",
			nodes:      append(slices.Clone(superseded), actionsCheckRun("Frontend", "lint", "FAILURE", 4)),
			wantCI:     domain.CIFailing,
			wantChecks: 4,
			wantFailed: []string{"lint"},
		},
		{
			name: "same workflow name with different IDs stays independent",
			nodes: func() []any {
				other := actionsCheckRun("Go", "lint", "CANCELLED", 20)
				other["checkSuite"].(map[string]any)["workflowRun"].(map[string]any)["workflow"].(map[string]any)["databaseId"] = float64(99)
				return append(slices.Clone(superseded), other)
			}(),
			wantCI:     domain.CIFailing,
			wantChecks: 4,
			wantFailed: []string{"lint"},
		},
		{
			name: "both workflow IDs keep their current cancelled failure",
			nodes: func() []any {
				other := actionsCheckRun("Go", "lint", "CANCELLED", 2)
				other["checkSuite"].(map[string]any)["workflowRun"].(map[string]any)["workflow"].(map[string]any)["databaseId"] = float64(99)
				return []any{actionsCheckRun("Go", "lint", "CANCELLED", 1), other}
			}(),
			wantCI:        domain.CIFailing,
			wantChecks:    2,
			wantFailed:    []string{"lint", "lint"},
			wantFailedIDs: []string{"1", "2"},
		},
		{
			name: "newer run number wins over check ID",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "CANCELLED", 20, 1, 1),
				actionsCheckRunAt("Go", "lint", "SUCCESS", 10, 2, 1),
			},
			wantCI:     domain.CIPassing,
			wantChecks: 1,
		},
		{
			name: "newer attempt wins within the same run",
			nodes: []any{
				actionsCheckRunAt("Go", "lint", "SUCCESS", 20, 1, 1),
				actionsCheckRunAt("Go", "lint", "CANCELLED", 10, 1, 2),
			},
			wantCI:     domain.CIFailing,
			wantChecks: 1,
			wantFailed: []string{"lint"},
		},
		{
			name: "runs without a workflow are never merged",
			nodes: []any{
				actionsCheckRun("", "external", "FAILURE", 1),
				actionsCheckRun("", "external", "SUCCESS", 2),
			},
			wantCI:     domain.CIFailing,
			wantChecks: 2,
			wantFailed: []string{"external"},
		},
		{
			name: "newer run drops orphaned cancelled gate job from superseded run",
			nodes: func() []any {
				queued := actionsCheckRunAt("CI", "frontend / typecheck", "", 21, 2, 1)
				queued["status"] = "QUEUED"
				return []any{
					actionsCheckRunAt("CI", "changes", "CANCELLED", 1, 1, 1),
					actionsCheckRunAt("CI", "ci-ok", "CANCELLED", 2, 1, 1),
					actionsCheckRunAt("CI", "changes", "SUCCESS", 20, 2, 1),
					queued,
				}
			}(),
			wantCI:     domain.CIPending,
			wantChecks: 2,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
				roll := commit["statusCheckRollup"].(map[string]any)
				roll["state"] = "FAILURE"
				roll["contexts"] = map[string]any{"nodes": tc.nodes, "pageInfo": map[string]any{"hasNextPage": false}}
			})
			if got := ciSummaryFromGraphQL(pr); got != tc.wantCI {
				t.Fatalf("ciSummaryFromGraphQL = %q, want %q", got, tc.wantCI)
			}
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}, pr)
			if obs.CI.Summary != string(tc.wantCI) {
				t.Fatalf("observer CI summary = %q, want %q", obs.CI.Summary, tc.wantCI)
			}
			if len(obs.CI.Checks) != tc.wantChecks {
				t.Fatalf("checks = %#v, want %d", obs.CI.Checks, tc.wantChecks)
			}
			var failed []string
			var failedIDs []string
			for _, ch := range obs.CI.FailedChecks {
				failed = append(failed, ch.Name)
				failedIDs = append(failedIDs, ch.ProviderID)
			}
			if !slices.Equal(failed, tc.wantFailed) {
				t.Fatalf("failed checks = %v, want %v", failed, tc.wantFailed)
			}
			if tc.wantFailedIDs != nil && !slices.Equal(failedIDs, tc.wantFailedIDs) {
				t.Fatalf("failed provider IDs = %v, want %v", failedIDs, tc.wantFailedIDs)
			}
			if tc.wantCI == domain.CIPassing && obs.CI.FailedFingerprint != "" {
				t.Fatalf("failed fingerprint = %q, want empty so no CI-failure nudge fires", obs.CI.FailedFingerprint)
			}
		})
	}
}

// GitHub's rollup state stays FAILURE for cancelled checks, so every case here
// starts from that rollup. PR #7964: runs cancelled by a PR body edit showed
// "CI failing" while their replacements ran.
func TestCISummaryCancelledCheckTransitions(t *testing.T) {
	inProgress := func(workflow, name string, id float64) map[string]any {
		n := actionsCheckRun(workflow, name, "", id)
		n["status"] = "IN_PROGRESS"
		return n
	}
	cases := []struct {
		name       string
		nodes      []any
		wantCI     domain.CIState
		wantFailed []string
	}{
		{
			name:   "replacement of the same check still running",
			nodes:  []any{actionsCheckRun("Go", "lint", "CANCELLED", 1), inProgress("Go", "lint", 2)},
			wantCI: domain.CIPending,
		},
		{
			name:       "unrelated check running does not hide current cancellation",
			nodes:      []any{actionsCheckRun("Go", "lint", "CANCELLED", 1), inProgress("Frontend", "build", 2)},
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint"},
		},
		{
			name:       "cancelled by hand with no replacement fails",
			nodes:      []any{actionsCheckRun("Go", "lint", "CANCELLED", 1)},
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint"},
		},
		{
			name:       "cancelled beside passing checks fails",
			nodes:      []any{actionsCheckRunAt("Go", "lint", "CANCELLED", 1, 1, 1), actionsCheckRunAt("Go", "build", "SUCCESS", 2, 1, 1)},
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint"},
		},
		{
			name:       "a real failure still wins and lists both actionable checks",
			nodes:      []any{actionsCheckRunAt("Go", "lint", "CANCELLED", 1, 1, 1), actionsCheckRunAt("Go", "build", "FAILURE", 2, 1, 1)},
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint", "build"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
				roll := commit["statusCheckRollup"].(map[string]any)
				roll["state"] = "FAILURE"
				roll["contexts"] = map[string]any{"nodes": tc.nodes, "pageInfo": map[string]any{"hasNextPage": false}}
			})
			if got := ciSummaryFromGraphQL(pr); got != tc.wantCI {
				t.Fatalf("ciSummaryFromGraphQL = %q, want %q", got, tc.wantCI)
			}
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}, pr)
			if obs.CI.Summary != string(tc.wantCI) {
				t.Fatalf("observer CI summary = %q, want %q", obs.CI.Summary, tc.wantCI)
			}
			var failed []string
			for _, ch := range obs.CI.FailedChecks {
				failed = append(failed, ch.Name)
			}
			if !slices.Equal(failed, tc.wantFailed) {
				t.Fatalf("failed checks = %v, want %v", failed, tc.wantFailed)
			}
			if tc.wantCI != domain.CIFailing && obs.CI.FailedFingerprint != "" {
				t.Fatalf("failed fingerprint = %q, want empty", obs.CI.FailedFingerprint)
			}
		})
	}
}

// suiteCheckRun is actionsCheckRun with the conclusion of the check suite
// (workflow run) the job belongs to; "" leaves it null, as GitHub reports it
// while the run is still going.
func suiteCheckRun(workflow, name, conclusion, suiteConclusion string, id float64) map[string]any {
	n := actionsCheckRun(workflow, name, conclusion, id)
	suite := n["checkSuite"].(map[string]any)
	if suiteConclusion != "" {
		suite["conclusion"] = suiteConclusion
	} else {
		suite["conclusion"] = nil
	}
	return n
}

func suiteCheckRunAt(workflow, name, conclusion, suiteConclusion string, id, number float64) map[string]any {
	n := suiteCheckRun(workflow, name, conclusion, suiteConclusion, id)
	if suite, ok := n["checkSuite"].(map[string]any); ok {
		if run, ok := suite["workflowRun"].(map[string]any); ok {
			run["runNumber"] = number
		}
	}
	return n
}

// Issue #7823: a gate job such as build-test fails when the jobs it needs were
// cancelled. Repro on PR #7822: run 42027469065 was cancelled by a PR edit,
// its build-test ended FAILURE inside a check suite that concluded CANCELLED,
// and AO told the worker "CI is failing ... build-test (failed)" while the
// replacement run was still queued.
func TestCISummaryGateFailureInCancelledSuiteIsNotAFailure(t *testing.T) {
	running := func(workflow, name string, id, number float64) map[string]any {
		n := suiteCheckRunAt(workflow, name, "", "", id, number)
		n["status"] = "IN_PROGRESS"
		return n
	}
	cancelledRun := []any{
		suiteCheckRunAt("Go", "lint", "CANCELLED", "CANCELLED", 1, 1),
		suiteCheckRunAt("Go", "backend-core (0)", "CANCELLED", "CANCELLED", 2, 1),
		suiteCheckRunAt("Go", "windows-workspace", "SKIPPED", "CANCELLED", 3, 1),
		suiteCheckRunAt("Go", "build-test", "FAILURE", "CANCELLED", 4, 1),
	}
	cancelledRun[3].(map[string]any)["cancelledGateFailure"] = true
	cases := []struct {
		name       string
		nodes      []any
		wantStatus domain.PRCheckStatus // of the build-test check
		wantCI     domain.CIState
		wantFailed []string
	}{
		{
			name:       "replacement run drops cancelled gate while sibling jobs rerun",
			nodes:      append(slices.Clone(cancelledRun), running("Go", "lint", 10, 2), running("Go", "backend-core (0)", 11, 2)),
			wantStatus: domain.PRCheckCancelled,
			wantCI:     domain.CIPending,
		},
		{
			name:       "cancelled run with no replacement fails",
			nodes:      cancelledRun,
			wantStatus: domain.PRCheckCancelled,
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint", "backend-core (0)", "build-test"},
		},
		{
			name: "real failures before cancellation stay failed",
			nodes: []any{
				suiteCheckRunAt("CI", "go / lint", "FAILURE", "CANCELLED", 131433772348, 1),
				suiteCheckRunAt("CI", "go / storage-race", "FAILURE", "CANCELLED", 131433772189, 1),
				suiteCheckRunAt("CI", "go / backend-core (1)", "CANCELLED", "CANCELLED", 131433772537, 1),
				suiteCheckRunAt("CI", "ci-ok", "FAILURE", "CANCELLED", 131435963322, 1),
			},
			wantCI:     domain.CIFailing,
			wantFailed: []string{"go / lint", "go / storage-race", "go / backend-core (1)", "ci-ok"},
		},
		{
			name: "gate failure in a run that failed is still a failure",
			nodes: []any{
				suiteCheckRunAt("Go", "lint", "FAILURE", "FAILURE", 1, 1),
				suiteCheckRunAt("Go", "build-test", "FAILURE", "FAILURE", 2, 1),
			},
			wantStatus: domain.PRCheckFailed,
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint", "build-test"},
		},
		{
			name: "failure while its run is still going is a failure",
			nodes: []any{
				suiteCheckRunAt("Go", "build-test", "FAILURE", "", 1, 1),
				running("Go", "lint", 2, 1),
			},
			wantStatus: domain.PRCheckFailed,
			wantCI:     domain.CIFailing,
			wantFailed: []string{"build-test"},
		},
		{
			name:       "failure without a readable check suite is a failure",
			nodes:      []any{actionsCheckRun("", "build-test", "FAILURE", 1)},
			wantStatus: domain.PRCheckFailed,
			wantCI:     domain.CIFailing,
			wantFailed: []string{"build-test"},
		},
		{
			name: "timed out job in a cancelled run is still a failure",
			nodes: []any{
				suiteCheckRunAt("Go", "lint", "CANCELLED", "CANCELLED", 1, 1),
				suiteCheckRunAt("Go", "build-test", "TIMED_OUT", "CANCELLED", 2, 1),
			},
			wantStatus: domain.PRCheckFailed,
			wantCI:     domain.CIFailing,
			wantFailed: []string{"lint", "build-test"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, raw := range tc.nodes {
				n := raw.(map[string]any)
				if n["name"] != "build-test" {
					continue
				}
				if got := checkStatusFromGraphQL(n); got != tc.wantStatus {
					t.Fatalf("checkStatusFromGraphQL(build-test) = %q, want %q", got, tc.wantStatus)
				}
			}
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
				roll := commit["statusCheckRollup"].(map[string]any)
				roll["state"] = "FAILURE"
				roll["contexts"] = map[string]any{"nodes": tc.nodes, "pageInfo": map[string]any{"hasNextPage": false}}
			})
			if got := ciSummaryFromGraphQL(pr); got != tc.wantCI {
				t.Fatalf("ciSummaryFromGraphQL = %q, want %q", got, tc.wantCI)
			}
			obs := scmObservationFromGraphQL(ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}, pr)
			if obs.CI.Summary != string(tc.wantCI) {
				t.Fatalf("observer CI summary = %q, want %q", obs.CI.Summary, tc.wantCI)
			}
			var failed []string
			for _, ch := range obs.CI.FailedChecks {
				failed = append(failed, ch.Name)
			}
			if !slices.Equal(failed, tc.wantFailed) {
				t.Fatalf("failed checks = %v, want %v", failed, tc.wantFailed)
			}
			if tc.wantCI != domain.CIFailing && obs.CI.FailedFingerprint != "" {
				t.Fatalf("failed fingerprint = %q, want empty so no CI-failure nudge fires", obs.CI.FailedFingerprint)
			}
			if tc.wantCI == domain.CIFailing && obs.CI.FailedFingerprint == "" {
				t.Fatal("failed fingerprint is empty for a real failure")
			}
		})
	}
}

func TestCancelledGateFailureRequiresEvidence(t *testing.T) {
	const gateLog = "2026Z ##[group]Run gate\n2026Z \x1b[36;1mtest 'cancelled' = success\x1b[0m\n2026Z shell: /usr/bin/bash -e {0}\n"
	const jqLog = "2026Z ##[group]Run gate\n2026Z jq 'map_values(.result)' <<< \"$NEEDS\"\n2026Z jq -e 'all(.[]; .result == \"success\" or .result == \"skipped\")' <<< \"$NEEDS\"\n2026Z shell: /usr/bin/bash -e {0}\n2026Z env: {\"result\": \"cancelled\"}\n2026Z false\n"
	cases := []struct {
		name, log           string
		failureSuite        string
		paginated, noAccess bool
		want                domain.PRCheckStatus
	}{
		{name: "backend gate", log: gateLog, want: domain.PRCheckCancelled},
		{name: "lane gate", log: jqLog, want: domain.PRCheckCancelled},
		{name: "real failure in same run", log: gateLog, failureSuite: "run", want: domain.PRCheckFailed},
		{name: "failure in different run", log: gateLog, failureSuite: "other", want: domain.PRCheckCancelled},
		{name: "ordinary job", log: strings.ReplaceAll(gateLog, "test 'cancelled' = success", "go test ./..."), want: domain.PRCheckFailed},
		{name: "additional work", log: strings.ReplaceAll(gateLog, "shell:", "go test ./...\n2026Z shell:"), want: domain.PRCheckFailed},
		{name: "another step", log: gateLog + gateLog, want: domain.PRCheckFailed},
		{name: "failed dependency", log: jqLog + "2026Z {\"result\": \"failure\"}\n", want: domain.PRCheckFailed},
		{name: "incomplete checks", log: gateLog, paginated: true, want: domain.PRCheckFailed},
		{name: "unreadable log", log: gateLog, noAccess: true, want: domain.PRCheckFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gate := suiteCheckRun("CI", "any job name", "FAILURE", "CANCELLED", 2)
			cancelled := suiteCheckRun("CI", "dependency", "CANCELLED", "CANCELLED", 1)
			for _, n := range []map[string]any{gate, cancelled} {
				n["checkSuite"].(map[string]any)["id"] = "run"
			}
			checks := []any{cancelled, gate}
			if tc.failureSuite != "" {
				failure := suiteCheckRun("CI", "lint", "FAILURE", "CANCELLED", 3)
				failure["checkSuite"].(map[string]any)["id"] = tc.failureSuite
				checks = append(checks, failure)
			}
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) {
				pr = m
				commit := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)["commit"].(map[string]any)
				commit["statusCheckRollup"].(map[string]any)["contexts"] = map[string]any{"nodes": checks, "pageInfo": map[string]any{"hasNextPage": tc.paginated}}
			})
			fake := newFakeGH(t)
			fake.on(http.MethodGet, "/repos/octocat/hello/actions/jobs/2/logs", func(w http.ResponseWriter, _ *http.Request) {
				if tc.noAccess {
					w.WriteHeader(http.StatusForbidden)
				}
				_, _ = io.WriteString(w, tc.log)
			})
			p := newProviderForTest(t, fake)
			p.markCancelledGateFailures(ctx(), "octocat", "hello", pr)
			if got := checkStatusFromGraphQL(gate); got != tc.want {
				t.Fatalf("gate status = %q, want %q", got, tc.want)
			}
		})
	}
}

// A token without Actions read access gets FORBIDDEN on each
// checkSuite.workflowRun; the PR must still be observed.
func TestFetchPullRequestsToleratesWorkflowRunAccessErrors(t *testing.T) {
	fake := newFakeGH(t)
	var pr map[string]any
	basePRFixture().prData(func(m map[string]any) { pr = m })
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "checkSuite{ conclusion id workflowRun{ event runNumber runAttempt workflow{ databaseId } } }") {
			t.Fatalf("batch query should request each check run's suite conclusion and workflow, body=%s", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}},
			"errors": []any{map[string]any{
				"type":    "FORBIDDEN",
				"message": "Resource not accessible by integration",
				"path":    []any{"pr0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0, "checkSuite", "workflowRun"},
			}},
		})
	})
	p := newProviderForTest(t, fake)
	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if len(obs) != 1 || !obs[0].Fetched || obs[0].CI.Summary != string(domain.CIPassing) {
		t.Fatalf("observation = %#v", obs)
	}
}

func TestSCMBatchQueryRequestsStablePullRequestID(t *testing.T) {
	query, _ := buildSCMBatchQuery([]ports.SCMPRRef{{
		Repo:   ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello"},
		Number: 42,
	}})
	if !strings.Contains(query, "number id url") {
		t.Fatalf("batch query does not request the stable pull request id:\n%s", query)
	}
}

func TestSCMObservationCarriesStableIDAndRequestedURLAlias(t *testing.T) {
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		m["id"] = "PR_kwDOStable"
		m["url"] = "https://github.com/new-owner/hello/pull/42"
	})
	ref := ports.SCMPRRef{
		Repo:   ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "old-owner", Name: "hello", Repo: "old-owner/hello"},
		Number: 42,
		URL:    "https://github.com/old-owner/hello/pull/42",
	}

	obs := scmObservationFromGraphQL(ref, pr)
	if obs.PR.ProviderID != "PR_kwDOStable" {
		t.Fatalf("ProviderID = %q, want PR_kwDOStable", obs.PR.ProviderID)
	}
	if obs.PR.URLAlias != ref.URL {
		t.Fatalf("URLAlias = %q, want %s", obs.PR.URLAlias, ref.URL)
	}
	if obs.Repo != "new-owner/hello" {
		t.Fatalf("Repo = %q, want canonical new-owner/hello", obs.Repo)
	}
	if obs.PR.Author != "octocat" || obs.PR.AuthorAvatarURL != "https://avatars.githubusercontent.com/u/583231?v=4" {
		t.Fatalf("author = %q avatar = %q", obs.PR.Author, obs.PR.AuthorAvatarURL)
	}
}

func TestSCMMergeabilityBlocksReviewRequiredAndDraft(t *testing.T) {
	cases := []struct {
		name        string
		review      string
		draft       bool
		wantBlocker string
	}{
		{name: "review required", review: string(domain.ReviewRequired), wantBlocker: "review_required"},
		{name: "draft", review: string(domain.ReviewApproved), draft: true, wantBlocker: "draft"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mergeabilityObservation("MERGEABLE", "CLEAN", string(domain.CIPassing), tc.review, tc.draft)
			if got.State != string(domain.MergeBlocked) || got.Mergeable {
				t.Fatalf("mergeability = %+v, want blocked and not mergeable", got)
			}
			if !contains(got.Blockers, tc.wantBlocker) {
				t.Fatalf("blockers = %v, want %q", got.Blockers, tc.wantBlocker)
			}
		})
	}
}

func TestFetchPullRequestsMarksMissingPRNotFound(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) { pr = m })
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"pr0": map[string]any{"pullRequest": nil},
				"pr1": map[string]any{"pullRequest": pr},
			},
		})
	})
	p := newProviderForTest(t, fake)
	repo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}

	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{
		{Repo: repo, Number: 404},
		{Repo: repo, Number: 42},
	})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if len(obs) != 2 {
		t.Fatalf("observations = %d, want 2", len(obs))
	}
	if obs[0].Fetched || !errors.Is(obs[0].Error, ports.ErrSCMNotFound) {
		t.Fatalf("missing observation = %+v, want Fetched=false ErrSCMNotFound", obs[0])
	}
	if !obs[1].Fetched || obs[1].PR.Number != 42 {
		t.Fatalf("second observation = %+v, want fetched PR 42", obs[1])
	}
}

func TestFetchPullRequestsKeepsBatchWhenOneAliasNotFound(t *testing.T) {
	fake := newFakeGH(t)
	var pr map[string]any
	basePRFixture().prData(func(m map[string]any) { pr = m })
	repo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}
	const missing = 12
	refs := make([]ports.SCMPRRef, 25)
	data := map[string]any{}
	for i := range refs {
		refs[i] = ports.SCMPRRef{Repo: repo, Number: 100 + i}
		alias := fmt.Sprintf("pr%d", i)
		if i == missing {
			refs[i].Number = 99999999
			data[alias] = map[string]any{"pullRequest": nil}
			continue
		}
		healthy := maps.Clone(pr)
		healthy["number"] = 100 + i
		data[alias] = map[string]any{"pullRequest": healthy}
	}
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": data,
			"errors": []any{map[string]any{
				"type":    "NOT_FOUND",
				"path":    []any{fmt.Sprintf("pr%d", missing), "pullRequest"},
				"message": "Could not resolve to a PullRequest with the number of 99999999.",
			}},
		})
	})
	p := newProviderForTest(t, fake)

	obs, err := p.FetchPullRequests(ctx(), refs)
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 1 {
		t.Fatalf("graphql calls = %d, want 1", got)
	}
	if len(obs) != len(refs) {
		t.Fatalf("observations = %d, want %d", len(obs), len(refs))
	}
	for i, o := range obs {
		if i == missing {
			if o.Fetched || !errors.Is(o.Error, ports.ErrSCMNotFound) || o.PR.Number != 99999999 {
				t.Fatalf("missing observation = %+v, want Fetched=false ErrSCMNotFound for #99999999", o)
			}
			continue
		}
		if !o.Fetched || o.Error != nil || o.PR.Number != 100+i {
			t.Fatalf("observation %d = %+v, want fetched PR %d", i, o, 100+i)
		}
	}
}

func TestFetchPullRequestsKeepsBatchWhenOneRepositoryNotFound(t *testing.T) {
	fake := newFakeGH(t)
	var pr map[string]any
	basePRFixture().prData(func(m map[string]any) { pr = m })
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}, "pr1": nil},
			"errors": []any{map[string]any{
				"type":    "NOT_FOUND",
				"path":    []any{"pr1"},
				"message": "Could not resolve to a Repository with the name 'octocat/gone'.",
			}},
		})
	})
	p := newProviderForTest(t, fake)
	repo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}
	gone := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "gone", Repo: "octocat/gone"}

	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: repo, Number: 42}, {Repo: gone, Number: 7}})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if !obs[0].Fetched || obs[0].PR.Number != 42 {
		t.Fatalf("first observation = %+v, want fetched PR 42", obs[0])
	}
	if obs[1].Fetched || !errors.Is(obs[1].Error, ports.ErrSCMNotFound) {
		t.Fatalf("missing observation = %+v, want Fetched=false ErrSCMNotFound", obs[1])
	}
}

func TestFetchPullRequestsFailsOnOtherGraphQLErrors(t *testing.T) {
	notFound := map[string]any{"type": "NOT_FOUND", "path": []any{"pr1", "pullRequest"}, "message": "Could not resolve to a PullRequest with the number of 404."}
	cases := []struct {
		name   string
		errors []any
		noData bool
	}{
		{name: "forbidden", errors: []any{map[string]any{"type": "FORBIDDEN", "path": []any{"pr1"}, "message": "Resource not accessible by integration"}}},
		{name: "internal", errors: []any{map[string]any{"type": "INTERNAL", "path": []any{"pr1"}, "message": "Something went wrong"}}},
		{name: "not found then forbidden", errors: []any{notFound, map[string]any{"type": "FORBIDDEN", "path": []any{"pr0"}, "message": "Resource not accessible by integration"}}},
		{name: "not found without path", errors: []any{map[string]any{"type": "NOT_FOUND", "message": "Could not resolve to a node."}}},
		{name: "not found with numeric path", errors: []any{map[string]any{"type": "NOT_FOUND", "path": []any{float64(0)}, "message": "Could not resolve to a node."}}},
		{name: "not found without type", errors: []any{map[string]any{"path": []any{"pr1"}, "message": "Could not resolve to a PullRequest."}}},
		{name: "not found inside a pull request", errors: []any{map[string]any{"type": "NOT_FOUND", "path": []any{"pr0", "pullRequest", "mergeQueueEntry"}, "message": "Could not resolve to a MergeQueueEntry."}}},
		{name: "not found outside the batch", errors: []any{map[string]any{"type": "NOT_FOUND", "path": []any{"viewer"}, "message": "Could not resolve to a User."}}},
		{name: "not found without data", errors: []any{notFound}, noData: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGH(t)
			var pr map[string]any
			basePRFixture().prData(func(m map[string]any) { pr = m })
			body := map[string]any{"errors": tc.errors}
			if !tc.noData {
				body["data"] = map[string]any{
					"pr0": map[string]any{"pullRequest": pr},
					"pr1": map[string]any{"pullRequest": nil},
				}
			}
			fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(body)
			})
			p := newProviderForTest(t, fake)
			repo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}

			obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: repo, Number: 42}, {Repo: repo, Number: 404}})
			if err == nil || obs != nil {
				t.Fatalf("FetchPullRequests = %+v, %v; want nil observations and an error", obs, err)
			}
		})
	}
}

func TestFetchPullRequestsDoesNotFallbackWhenContextPageComplete(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) { pr = m })
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "contexts(first:100)") {
			t.Fatalf("batch query should request 100 contexts, body=%s", body)
		}
		if !strings.Contains(string(body), "pageInfo{ hasNextPage endCursor }") {
			t.Fatalf("batch query should request endCursor for fallback, body=%s", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}},
		})
	})
	p := newProviderForTest(t, fake)
	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 1 {
		t.Fatalf("graphql calls = %d, want no fallback", got)
	}
	if len(obs) != 1 || len(obs[0].CI.Checks) != 1 || obs[0].CI.Summary != string(domain.CIPassing) {
		t.Fatalf("observation = %#v", obs)
	}
}

func TestFetchPullRequestsFetchesRemainingCheckContexts(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		commits := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		roll := commit["statusCheckRollup"].(map[string]any)
		roll["state"] = "FAILURE"
		ctxs := roll["contexts"].(map[string]any)
		ctxs["nodes"] = []any{
			map[string]any{"__typename": "CheckRun", "name": "visible-pass", "status": "COMPLETED", "conclusion": "SUCCESS"},
		}
		ctxs["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": "cursor-1"}
	})
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		call := fake.callsTo(http.MethodPost, "/graphql")
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch call {
		case 1:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}},
			})
		case 2:
			if !strings.Contains(string(body), `after:\"cursor-1\"`) && !strings.Contains(string(body), `after:"cursor-1"`) {
				t.Fatalf("fallback query missing cursor, body=%s", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"repo": map[string]any{"pullRequest": map[string]any{
					"commits": map[string]any{"nodes": []any{map[string]any{"commit": map[string]any{"statusCheckRollup": map[string]any{
						"contexts": map[string]any{
							"nodes": []any{
								map[string]any{"__typename": "CheckRun", "name": "hidden-fail", "status": "COMPLETED", "conclusion": "FAILURE"},
							},
							"pageInfo": map[string]any{"hasNextPage": false, "endCursor": nil},
						},
					}}}}},
				}}},
			})
		default:
			t.Fatalf("unexpected graphql call %d", call)
		}
	})
	p := newProviderForTest(t, fake)
	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 2 {
		t.Fatalf("graphql calls = %d, want batch + fallback", got)
	}
	if len(obs) != 1 {
		t.Fatalf("observations = %#v", obs)
	}
	if obs[0].CI.Summary != string(domain.CIFailing) {
		t.Fatalf("CI summary = %q, want aggregate failing", obs[0].CI.Summary)
	}
	if len(obs[0].CI.Checks) != 2 || len(obs[0].CI.FailedChecks) != 1 || obs[0].CI.FailedChecks[0].Name != "hidden-fail" {
		t.Fatalf("checks not completed from fallback: %#v failed=%#v", obs[0].CI.Checks, obs[0].CI.FailedChecks)
	}
}

func TestFetchPullRequestsFailsWhenCheckContextFallbackFails(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) {
		pr = m
		commits := m["commits"].(map[string]any)["nodes"].([]any)[0].(map[string]any)
		commit := commits["commit"].(map[string]any)
		ctxs := commit["statusCheckRollup"].(map[string]any)["contexts"].(map[string]any)
		ctxs["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": "cursor-1"}
	})
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		call := fake.callsTo(http.MethodPost, "/graphql")
		if call == 1 {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}},
			})
			return
		}
		http.Error(w, `{"message":"graphql down"}`, http.StatusInternalServerError)
	})
	p := newProviderForTest(t, fake)
	if _, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}, Number: 42}}); err == nil {
		t.Fatal("FetchPullRequests error = nil, want fallback failure")
	}
}

func TestFetchReviewThreadsUsesLatestWindowWithoutFallbackWhenOldestResolved(t *testing.T) {
	fake := newFakeGH(t)
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "reviewThreads(last:50, before:null)") {
			t.Fatalf("review query should fetch latest 50, body=%s", body)
		}
		if !strings.Contains(string(body), "reviews(last:20, states:[APPROVED,CHANGES_REQUESTED,COMMENTED])") {
			t.Fatalf("review query should fetch decisive and commented review summaries, body=%s", body)
		}
		if !strings.Contains(string(body), "submittedAt body commit") {
			t.Fatalf("review query should request the review body and commit, body=%s", body)
		}
		if !strings.Contains(string(body), "comments(first:5)") {
			t.Fatalf("review query should cap comments per thread, body=%s", body)
		}
		if !strings.Contains(string(body), "pullRequestReview{ databaseId }") {
			t.Fatalf("review query should request each comment's parent review id, body=%s", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"repo": map[string]any{"pullRequest": map[string]any{
				"reviewDecision": "CHANGES_REQUESTED",
				"reviewSummaries": map[string]any{"nodes": []any{
					map[string]any{
						"id":          "review-1",
						"state":       "CHANGES_REQUESTED",
						"url":         "https://github.com/o/r/pull/1#pullrequestreview-1",
						"submittedAt": "2026-06-15T00:00:00Z",
						"body":        "please address the failing test",
						"commit":      map[string]any{"oid": "head-sha-1"},
						"author":      map[string]any{"login": "alice", "__typename": "User"},
					},
					map[string]any{
						"id":          "review-2",
						"state":       "COMMENTED",
						"url":         "https://github.com/o/r/pull/1#pullrequestreview-2",
						"submittedAt": "2026-06-16T00:00:00Z",
						"body":        "non-blocking cleanup suggestion",
						"commit":      map[string]any{"oid": "head-sha-1"},
						"author":      map[string]any{"login": "bob", "__typename": "User"},
					},
				}},
				"reviewThreads": map[string]any{
					"nodes": []any{map[string]any{"id": "latest-resolved", "path": "main.go", "line": 1, "isResolved": true, "comments": map[string]any{"nodes": []any{map[string]any{
						"id": "comment-1", "body": "fix", "url": "https://github.com/o/r/pull/1#discussion_r1", "pullRequestReview": map[string]any{"databaseId": float64(4_876_751_117)}, "author": map[string]any{"login": "alice", "__typename": "User"},
					}}}}},
					"pageInfo": map[string]any{"hasPreviousPage": true, "startCursor": "latest-start"},
				},
			}}},
		})
	})
	p := newProviderForTest(t, fake)
	review, err := p.FetchReviewThreads(ctx(), ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}, Number: 1})
	if err != nil {
		t.Fatalf("FetchReviewThreads: %v", err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 1 {
		t.Fatalf("graphql calls = %d, want no fallback when oldest latest thread is resolved", got)
	}
	if !review.Partial {
		t.Fatalf("review Partial = false, want true because older pages exist")
	}
	if len(review.Threads) != 1 || review.Threads[0].ID != "latest-resolved" {
		t.Fatalf("threads = %#v", review.Threads)
	}
	if len(review.Reviews) != 2 || review.Reviews[0].Author != "alice" || review.Reviews[0].URL != "https://github.com/o/r/pull/1#pullrequestreview-1" || review.Reviews[0].Body != "please address the failing test" || review.Reviews[0].TargetSHA != "head-sha-1" {
		t.Fatalf("reviews = %#v", review.Reviews)
	}
	if review.Reviews[1].Author != "bob" || review.Reviews[1].State != string(domain.ReviewNone) || review.Reviews[1].Body != "non-blocking cleanup suggestion" {
		t.Fatalf("commented review = %#v", review.Reviews[1])
	}
	if len(review.Threads[0].Comments) != 1 || review.Threads[0].Comments[0].ReviewID != "4876751117" || review.Threads[0].Comments[0].URL != "https://github.com/o/r/pull/1#discussion_r1" {
		t.Fatalf("thread comments = %#v", review.Threads[0].Comments)
	}
}

func TestFetchReviewThreadsFetchesOneOlderPageWhenOldestUnresolved(t *testing.T) {
	fake := newFakeGH(t)
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		call := fake.callsTo(http.MethodPost, "/graphql")
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch call {
		case 1:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"repo": map[string]any{"pullRequest": map[string]any{
					"reviewDecision": "CHANGES_REQUESTED",
					"reviewThreads": map[string]any{
						"nodes":    []any{map[string]any{"id": "latest-unresolved", "path": "main.go", "line": 2, "isResolved": false, "comments": map[string]any{"nodes": []any{}}}},
						"pageInfo": map[string]any{"hasPreviousPage": true, "startCursor": "latest-start"},
					},
				}}},
			})
		case 2:
			if !strings.Contains(string(body), `before:\"latest-start\"`) && !strings.Contains(string(body), `before:"latest-start"`) {
				t.Fatalf("older review query missing before cursor, body=%s", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"repo": map[string]any{"pullRequest": map[string]any{
					"reviewDecision": "CHANGES_REQUESTED",
					"reviewThreads": map[string]any{
						"nodes":    []any{map[string]any{"id": "older", "path": "old.go", "line": 1, "isResolved": false, "comments": map[string]any{"nodes": []any{}}}},
						"pageInfo": map[string]any{"hasPreviousPage": true, "startCursor": "older-start"},
					},
				}}},
			})
		default:
			t.Fatalf("unexpected graphql call %d", call)
		}
	})
	p := newProviderForTest(t, fake)
	review, err := p.FetchReviewThreads(ctx(), ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}, Number: 1})
	if err != nil {
		t.Fatalf("FetchReviewThreads: %v", err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != githubReviewThreadMaxPages {
		t.Fatalf("graphql calls = %d, want capped at %d", got, githubReviewThreadMaxPages)
	}
	if !review.Partial {
		t.Fatalf("review Partial = false, want true because pagination remains bounded")
	}
	if len(review.Threads) != 2 || review.Threads[0].ID != "older" || review.Threads[1].ID != "latest-unresolved" {
		t.Fatalf("threads order = %#v", review.Threads)
	}
}

// installCheckRunsFake serves the per-commit check-runs endpoint exactly the way
// GitHub does for ETag purposes: 304 when the representation GitHub would return
// for the caller's per_page is unchanged, otherwise 200 with a fresh ETag. The
// authoritative full run list is held behind mu so a test can pivot one run's
// status between calls. This models the real GitHub contract, where the ETag
// covers only the returned page (which is why the old per_page=1 bug existed).
func installCheckRunsFake(t *testing.T, f *fakeGH, owner, repo, sha string, mu *sync.Mutex, runs *[]map[string]any) {
	t.Helper()
	path := repoPath(owner, repo, "commits", sha, "check-runs")
	f.on(http.MethodHead, path, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		perPage := 100
		if q := r.URL.Query().Get("per_page"); q != "" {
			if n, err := strconv.Atoi(q); err == nil && n > 0 {
				perPage = n
			}
		}
		shown := *runs
		if perPage < len(shown) {
			shown = (*runs)[:perPage]
		}
		body, _ := json.Marshal(map[string]any{"total_count": len(*runs), "check_runs": shown})
		sum := sha256.Sum256(body)
		etag := fmt.Sprintf(`W/"%x"`, sum)
		if r.Header.Get("If-None-Match") == etag {
			w.Header().Set("ETag", etag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", etag)
		_, _ = w.Write(body)
	})
}

// TestCommitChecksGuard_OtherRunTransitionInvalidatesGuard is a regression test
// for the "completed checks remain pending" bug: the guard used to condition on
// per_page=1, so GitHub's ETag only covered the first returned run. When a
// DIFFERENT workflow finished, the single-item representation was unchanged and
// GitHub answered 304, leaving AO stuck on "Checks running" until the five-minute
// forced refresh. The guard must now track the complete run set.
func TestCommitChecksGuard_OtherRunTransitionInvalidatesGuard(t *testing.T) {
	f := newFakeGH(t)
	const owner, repo, sha = "octocat", "hello", "abc123"
	var mu sync.Mutex
	runs := []map[string]any{
		{"id": 1, "name": "lint", "status": "completed", "conclusion": "success"},
		{"id": 2, "name": "test", "status": "in_progress", "conclusion": ""},
	}
	installCheckRunsFake(t, f, owner, repo, sha, &mu, &runs)
	p := newProviderForTest(t, f)
	repoRef := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: owner, Name: repo, Repo: owner + "/" + repo}

	// First poll: no cached ETag, must be a fresh fetch -> NotModified=false.
	res, err := p.CommitChecksGuard(ctx(), repoRef, sha, "")
	if err != nil {
		t.Fatalf("first CommitChecksGuard: %v", err)
	}
	if res.NotModified {
		t.Fatal("first poll reported NotModified with no cached ETag")
	}
	if res.ETag == "" {
		t.Fatal("first poll returned an empty ETag")
	}

	// Second poll: representation unchanged -> 304 -> NotModified=true.
	res, err = p.CommitChecksGuard(ctx(), repoRef, sha, res.ETag)
	if err != nil {
		t.Fatalf("unchanged CommitChecksGuard: %v", err)
	}
	if !res.NotModified {
		t.Fatal("unchanged check-runs representation reported NotModified=false")
	}

	// Third poll: the FIRST returned run is stable, but a DIFFERENT run
	// transitions in_progress -> completed. With the old per_page=1 guard this
	// returned 304 and AO kept "Checks running". With the complete-representation
	// guard the full body changed, so GitHub sends a fresh ETag -> NotModified=false.
	mu.Lock()
	runs = []map[string]any{
		{"id": 1, "name": "lint", "status": "completed", "conclusion": "success"},
		{"id": 2, "name": "test", "status": "completed", "conclusion": "success"},
	}
	mu.Unlock()
	res, err = p.CommitChecksGuard(ctx(), repoRef, sha, res.ETag)
	if err != nil {
		t.Fatalf("transitioned CommitChecksGuard: %v", err)
	}
	if res.NotModified {
		t.Fatal("guard stayed NotModified after a non-first run transitioned (per_page=1 regression)")
	}
}

// TestCommitChecksGuard_PaginatedFingerprintInvalidatesLaterPageRun verifies the
// paginated path: when a commit carries more than one page of check runs, the
// guard fingerprints the complete set so a transition on a LATER page (invisible
// to the first page's ETag) still invalidates the guard.
func TestCommitChecksGuard_PaginatedFingerprintInvalidatesLaterPageRun(t *testing.T) {
	f := newFakeGH(t)
	const owner, repo, sha = "octocat", "hello", "abc123"
	path := repoPath(owner, repo, "commits", sha, "check-runs")

	var mu sync.Mutex
	// 150 runs: page 1 holds runs 1..100, page 2 holds 101..150. The first-page
	// ETag only reflects runs 1..100; the transition happens on a page-2 run.
	page1 := make([]map[string]any, 0, githubCheckRunsPageSize)
	for i := 1; i <= 100; i++ {
		page1 = append(page1, map[string]any{"id": i, "name": fmt.Sprintf("job-%d", i), "status": "completed", "conclusion": "success"})
	}
	page2 := make([]map[string]any, 0, 50)
	for i := 101; i <= 150; i++ {
		status, conclusion := "completed", "success"
		if i == 150 {
			// The run whose transition the first page's ETag cannot see.
			status, conclusion = "in_progress", ""
		}
		page2 = append(page2, map[string]any{"id": i, "name": fmt.Sprintf("job-%d", i), "status": status, "conclusion": conclusion})
	}
	state := &struct {
		page1 []map[string]any
		page2 []map[string]any
	}{page1: page1, page2: page2}

	serve := func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		pageNum := 1
		if q := r.URL.Query().Get("page"); q != "" {
			if n, err := strconv.Atoi(q); err == nil && n > 0 {
				pageNum = n
			}
		}
		var shown []map[string]any
		switch pageNum {
		case 1:
			shown = state.page1
		case 2:
			shown = state.page2
		}
		body, _ := json.Marshal(map[string]any{"total_count": 150, "check_runs": shown})
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", fmt.Sprintf(`W/"%x"`, sha256.Sum256(body)))
		if pageNum == 1 {
			w.Header().Set("Link", `<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"`)
		}
		_, _ = w.Write(body)
	}
	f.on(http.MethodHead, path, serve)
	f.on(http.MethodGet, path, serve)
	p := newProviderForTest(t, f)
	repoRef := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: owner, Name: repo, Repo: owner + "/" + repo}

	res, err := p.CommitChecksGuard(ctx(), repoRef, sha, "")
	if err != nil {
		t.Fatalf("first paginated guard: %v", err)
	}
	if res.NotModified {
		t.Fatal("first paginated poll reported NotModified")
	}
	firstFingerprint := res.ETag

	// Unchanged set -> NotModified=true.
	res, err = p.CommitChecksGuard(ctx(), repoRef, sha, firstFingerprint)
	if err != nil {
		t.Fatalf("unchanged paginated guard: %v", err)
	}
	if !res.NotModified {
		t.Fatal("unchanged page-2 content reported NotModified=false")
	}

	// Only a page-2 run transitions; page 1 (whose ETag page-1 callers would see)
	// is untouched. The fingerprint over the whole set must change.
	mu.Lock()
	state.page2[49] = map[string]any{"id": 150, "name": "job-150", "status": "completed", "conclusion": "success"}
	mu.Unlock()
	res, err = p.CommitChecksGuard(ctx(), repoRef, sha, firstFingerprint)
	if err != nil {
		t.Fatalf("transitioned paginated guard: %v", err)
	}
	if res.NotModified {
		t.Fatal("guard stayed NotModified after a page-2 run transitioned (fingerprint bug)")
	}
}

// A ref the batch query cannot resolve (null pullRequest — deleted repo,
// revoked access, dead rename redirect) yields a positionally aligned
// Fetched=false placeholder carrying ErrNotFound, so the observer can log the
// permanent miss at Debug instead of warning every tick.
func TestFetchPullRequestsStampsNotFoundPlaceholder(t *testing.T) {
	fake := newFakeGH(t)
	fx := basePRFixture()
	var pr map[string]any
	fx.prData(func(m map[string]any) { pr = m })
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"pr0": map[string]any{"pullRequest": nil},
				"pr1": map[string]any{"pullRequest": pr},
			},
		})
	})
	p := newProviderForTest(t, fake)
	repoGone := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "gone", Name: "repo", Repo: "gone/repo"}
	repoOK := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "octocat", Name: "hello", Repo: "octocat/hello"}
	obs, err := p.FetchPullRequests(ctx(), []ports.SCMPRRef{
		{Repo: repoGone, Number: 7, URL: "https://github.com/gone/repo/pull/7"},
		{Repo: repoOK, Number: 42},
	})
	if err != nil {
		t.Fatalf("FetchPullRequests: %v", err)
	}
	if len(obs) != 2 {
		t.Fatalf("observations = %d, want 2 (positionally aligned)", len(obs))
	}
	if obs[0].Fetched || !errors.Is(obs[0].Error, ports.ErrSCMNotFound) {
		t.Fatalf("missing PR placeholder = Fetched:%v Error:%v, want Fetched=false wrapping ErrSCMNotFound", obs[0].Fetched, obs[0].Error)
	}
	if obs[0].Repo != "gone/repo" || obs[0].PR.Number != 7 {
		t.Fatalf("placeholder identity = %s#%d, want gone/repo#7", obs[0].Repo, obs[0].PR.Number)
	}
	if !obs[1].Fetched || obs[1].PR.Number != 42 {
		t.Fatalf("aligned hit = Fetched:%v #%d, want fetched #42 at index 1", obs[1].Fetched, obs[1].PR.Number)
	}
}

// TestMergeabilityObservation_UnstableOutranksBlockers pins issue #2401: an
// UNSTABLE PR is mergeable-with-a-failing-optional-check, so it must NOT be
// downgraded to blocked by the ci/review/draft blockers. doc.go rule (3) beats
// rules (5) and (6), matching the mergeabilityFromGraphQL sibling.
func TestMergeabilityObservation_UnstableOutranksBlockers(t *testing.T) {
	cases := []struct {
		name         string
		mergeable    string
		state        string
		ci           string
		review       string
		draft        bool
		want         domain.Mergeability
		wantBlockers []string
		wantBehind   bool
	}{
		{
			// The repro from the issue: optional codecov fails, rollup is
			// FAILURE (-> ci failing), review approved, GitHub still merges.
			name:      "unstable with failing ci stays unstable",
			mergeable: "MERGEABLE", state: "UNSTABLE",
			ci:     string(domain.CIFailing),
			review: string(domain.ReviewApproved),
			want:   domain.MergeUnstable,
		},
		{
			name:      "unstable with changes requested stays unstable",
			mergeable: "MERGEABLE", state: "UNSTABLE",
			ci:     string(domain.CIPassing),
			review: string(domain.ReviewChangesRequest),
			want:   domain.MergeUnstable,
		},
		{
			name:      "unstable behind base keeps the behind_base signal",
			mergeable: "MERGEABLE", state: "BEHIND_BASE",
			ci:         string(domain.CIFailing),
			want:       domain.MergeBlocked,
			wantBehind: true, wantBlockers: []string{"behind_base", "ci_failing"},
		},
		// Regressions guarded: the non-UNSTABLE paths must be untouched.
		{
			name:      "conflicting still wins",
			mergeable: "CONFLICTING", state: "DIRTY",
			want: domain.MergeConflicting, wantBlockers: []string{"conflicts"},
		},
		{
			name:      "blocked by provider still collects every blocker",
			mergeable: "MERGEABLE", state: "BLOCKED",
			ci: string(domain.CIFailing), review: string(domain.ReviewChangesRequest), draft: true,
			want:         domain.MergeBlocked,
			wantBlockers: []string{"blocked_by_provider", "draft", "ci_failing", "changes_requested"},
		},
		{
			name:      "clean + failing ci still blocks",
			mergeable: "MERGEABLE", state: "CLEAN",
			ci:   string(domain.CIFailing),
			want: domain.MergeBlocked, wantBlockers: []string{"ci_failing"},
		},
		{
			name:      "clean + approved is mergeable",
			mergeable: "MERGEABLE", state: "CLEAN",
			ci: string(domain.CIPassing), review: string(domain.ReviewApproved),
			want: domain.MergeMergeable,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mergeabilityObservation(tc.mergeable, tc.state, tc.ci, tc.review, tc.draft)
			if got.State != string(tc.want) {
				t.Fatalf("State = %q, want %q", got.State, tc.want)
			}
			if got.Mergeable != (tc.want == domain.MergeMergeable) {
				t.Fatalf("Mergeable = %v for state %q", got.Mergeable, got.State)
			}
			if got.Conflict != (tc.want == domain.MergeConflicting) {
				t.Fatalf("Conflict = %v for state %q", got.Conflict, got.State)
			}
			if got.BehindBase != tc.wantBehind {
				t.Fatalf("BehindBase = %v, want %v", got.BehindBase, tc.wantBehind)
			}
			if tc.wantBlockers == nil {
				if len(got.Blockers) != 0 {
					t.Fatalf("Blockers = %v, want none", got.Blockers)
				}
				return
			}
			if strings.Join(got.Blockers, ",") != strings.Join(tc.wantBlockers, ",") {
				t.Fatalf("Blockers = %v, want %v", got.Blockers, tc.wantBlockers)
			}
		})
	}
}

// servePRList answers a listing from pulls, newest-updated first, honoring the
// query's page size, cursor and states. It returns each request's variables.
func servePRList(f *fakeGH, pulls []map[string]any) *[]prListVars {
	var seen []prListVars
	f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Variables prListVars `json:"variables"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		v := req.Variables
		seen = append(seen, v)
		listed := pulls
		if v.States != nil {
			listed = slices.DeleteFunc(slices.Clone(pulls), func(pr map[string]any) bool {
				return !slices.Contains(v.States, pr["state"].(string))
			})
		}
		start, _ := strconv.Atoi(v.After)
		end := min(start+v.First, len(listed))
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repository": map[string]any{
			"nameWithOwner": "acme/repo",
			"pullRequests": map[string]any{
				"nodes":    listed[start:end],
				"pageInfo": map[string]any{"hasNextPage": end < len(listed), "endCursor": strconv.Itoa(end)},
			},
		}}})
	})
	return &seen
}

type prListVars struct {
	States []string `json:"states"`
	First  int      `json:"first"`
	After  string   `json:"after"`
}

var prListRepo = ports.SCMRepo{Provider: "github", Owner: "acme", Name: "repo", Repo: "acme/repo"}

func prNumbers(prs []ports.SCMPRObservation) []int {
	out := make([]int, 0, len(prs))
	for _, pr := range prs {
		out = append(out, pr.Number)
	}
	return out
}

// A full listing pages through every open PR. An incremental one reads a small
// first page, includes merged and closed PRs, and stops at the cursor.
func TestListPRsByRepoPages(t *testing.T) {
	newest := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	updatedAt := func(number int) time.Time { return newest.Add(-time.Duration(number) * time.Minute) }
	var pulls []map[string]any
	for n := 1; n <= 130; n++ {
		state := "OPEN"
		switch n {
		case 2:
			state = "MERGED"
		case 3:
			state = "CLOSED"
		}
		pulls = append(pulls, map[string]any{"number": n, "state": state, "updatedAt": updatedAt(n).Format(time.RFC3339)})
	}
	open := []string{"OPEN"}
	for _, tc := range []struct {
		name  string
		after time.Time
		count int
		want  []prListVars
	}{
		{name: "full listing is open only", count: 128, want: []prListVars{{States: open, First: 100}, {States: open, First: 100, After: "100"}}},
		{name: "cursor on the first page keeps the PR updated at it", after: updatedAt(3), count: 3, want: []prListVars{{First: 20}}},
		{name: "cursor past the first page", after: updatedAt(21), count: 21, want: []prListVars{{First: 20}, {First: 100, After: "20"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			seen := servePRList(f, pulls)
			prs, err := newProviderForTest(t, f).ListPRsByRepo(ctx(), prListRepo, tc.after)
			if err != nil {
				t.Fatal(err)
			}
			if len(prs) != tc.count {
				t.Fatalf("listed %v, want %d PRs", prNumbers(prs), tc.count)
			}
			if !reflect.DeepEqual(*seen, tc.want) {
				t.Fatalf("requests = %+v, want %+v", *seen, tc.want)
			}
			if tc.after.IsZero() {
				return
			}
			if !prs[1].Merged || prs[1].Closed || prs[1].State != "merged" || prs[2].Merged || !prs[2].Closed || prs[2].State != "closed" {
				t.Fatalf("terminal rows = %+v, want #2 merged and #3 closed", prs[1:3])
			}
		})
	}
}

// A missing or malformed updatedAt parses to zero. The incremental listing
// keeps that PR and reads on to the valid rows after it, instead of reading
// zero as older than the cursor and dropping the rest of the listing.
func TestListPRsByRepoKeepsUnparseableUpdatedAt(t *testing.T) {
	after := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	f := newFakeGH(t)
	servePRList(f, []map[string]any{
		{"number": 1, "state": "OPEN", "updatedAt": "not-a-time"},
		{"number": 2, "state": "OPEN"},
		{"number": 3, "state": "OPEN", "updatedAt": after.Add(time.Minute).Format(time.RFC3339)},
		{"number": 4, "state": "OPEN", "updatedAt": after.Add(-time.Minute).Format(time.RFC3339)},
		{"number": 5, "state": "OPEN", "updatedAt": after.Add(-2 * time.Minute).Format(time.RFC3339)},
	})

	prs, err := newProviderForTest(t, f).ListPRsByRepo(ctx(), prListRepo, after)
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprint(prNumbers(prs)); got != "[1 2 3]" {
		t.Fatalf("listed PRs %v, want [1 2 3]: keep the unparseable rows, then stop at the first older one", got)
	}
}

// Discovery attributes a PR by its author, head and current repository name,
// and the listing may be served under a renamed repository's old name.
func TestListPRsByRepoMapsDiscoveryFields(t *testing.T) {
	f := newFakeGH(t)
	servePRList(f, []map[string]any{{
		"id": "PR_7", "number": 7, "url": "https://github.com/acme/repo/pull/7", "state": "OPEN", "isDraft": true,
		"headRefName": "ao/x/fix", "headRefOid": "head7", "baseRefName": "main", "baseRefOid": "base7",
		"createdAt": "2026-01-02T10:00:00Z", "updatedAt": "2026-01-02T12:00:00Z",
		"author":         map[string]any{"login": "alice"},
		"headRepository": map[string]any{"nameWithOwner": "alice/fork"},
	}, {"number": 6, "state": "OPEN", "author": nil, "headRepository": nil}})

	prs, err := newProviderForTest(t, f).ListPRsByRepo(ctx(), ports.SCMRepo{Provider: "github", Owner: "old", Name: "repo", Repo: "old/repo"}, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	want := ports.SCMPRObservation{
		ProviderID: "PR_7", Number: 7, URL: "https://github.com/acme/repo/pull/7", HTMLURL: "https://github.com/acme/repo/pull/7",
		State: "draft", ProviderState: "OPEN", Draft: true,
		SourceBranch: "ao/x/fix", HeadSHA: "head7", HeadRepo: "alice/fork",
		TargetBranch: "main", BaseSHA: "base7", BaseRepo: "acme/repo", Author: "alice",
		CreatedAtProvider: time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC),
		UpdatedAtProvider: time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC),
	}
	if len(prs) != 2 || !reflect.DeepEqual(prs[0], want) {
		t.Fatalf("listed %+v, want %+v first", prs, want)
	}
	if prs[1].Author != "" || prs[1].HeadRepo != "" {
		t.Fatalf("deleted author and fork = %q, %q, want empty", prs[1].Author, prs[1].HeadRepo)
	}
}

// A fork the token may not read nulls that PR's head repository and adds an
// error. The other PRs are still listed. Any other error fails the listing, so
// the cursor does not move past PRs that were not read.
func TestListPRsByRepoErrors(t *testing.T) {
	for _, tc := range []struct {
		name, errType, field, data string
		wantErr                    error
	}{
		{name: "unreadable fork", errType: "FORBIDDEN", field: "headRepository", data: `{"nameWithOwner":"acme/repo","pullRequests":{"nodes":[{"number":1,"state":"OPEN","headRepository":null},{"number":2,"state":"OPEN"}]}}`},
		{name: "unreadable pull request", errType: "FORBIDDEN", field: "author", data: `{"nameWithOwner":"acme/repo","pullRequests":{"nodes":[null,{"number":2,"state":"OPEN"}]}}`, wantErr: errGraphQL},
		{name: "missing repository", errType: "FORBIDDEN", field: "headRepository", data: `null`, wantErr: ErrNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
				_, _ = fmt.Fprintf(w, `{"data":{"repository":%s},"errors":[{"type":%q,"path":["repository","pullRequests","nodes",0,%q],"message":"denied"}]}`, tc.data, tc.errType, tc.field)
			})
			prs, err := newProviderForTest(t, f).ListPRsByRepo(ctx(), prListRepo, time.Time{})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if err == nil && fmt.Sprint(prNumbers(prs)) != "[1 2]" {
				t.Fatalf("listed %v, want [1 2]", prNumbers(prs))
			}
		})
	}
}

// The guard covers closed and merged PRs, so a merge changes it even when the
// merged PR was not the last one updated.
// A failed HEAD has no body, and only the body names a secondary rate limit.
// The guard asks again with GET so the limit is not read as a bad token.
func TestRepoPRListGuardClassifiesAFailedHEADFromItsBody(t *testing.T) {
	f := newFakeGH(t)
	limited := func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"message":"You have exceeded a secondary rate limit."}`))
	}
	f.on(http.MethodHead, "/repos/acme/repo/pulls", limited)
	f.on(http.MethodGet, "/repos/acme/repo/pulls", limited)
	_, err := newProviderForTest(t, f).RepoPRListGuard(ctx(), prListRepo, "")
	if !errors.Is(err, ErrRateLimited) {
		t.Fatalf("err = %v, want a rate limit", err)
	}
}

func TestRepoPRListGuardCoversEveryState(t *testing.T) {
	f := newFakeGH(t)
	var query url.Values
	f.on(http.MethodHead, "/repos/acme/repo/pulls", func(w http.ResponseWriter, r *http.Request) {
		query = r.URL.Query()
		w.Header().Set("ETag", "v1")
	})
	if _, err := newProviderForTest(t, f).RepoPRListGuard(ctx(), prListRepo, ""); err != nil {
		t.Fatal(err)
	}
	if query.Get("state") != "all" || query.Get("sort") != "updated" || query.Get("direction") != "desc" || query.Get("per_page") != "1" {
		t.Fatalf("query = %v, want state=all sort=updated direction=desc per_page=1", query)
	}
}

// A branch lookup asks GitHub to filter by head owner:branch in one request,
// so a repository's other open PRs are never paged through. It keeps each
// PR's author, which decides whether AO may attach it.
func TestListOpenPRsByBranchFiltersOnTheServer(t *testing.T) {
	f := newFakeGH(t)
	var query url.Values
	f.on(http.MethodGet, "/repos/acme/repo/pulls", func(w http.ResponseWriter, r *http.Request) {
		query = r.URL.Query()
		_ = json.NewEncoder(w).Encode([]map[string]any{{
			"number": 7, "html_url": "https://github.com/acme/repo/pull/7", "state": "open",
			"user": map[string]any{"login": "alice"},
			"head": map[string]any{"ref": "ao/x/fix", "repo": map[string]any{"full_name": "acme/repo"}},
			"base": map[string]any{"ref": "main", "repo": map[string]any{"full_name": "acme/repo"}},
		}})
	})
	p := newProviderForTest(t, f)

	prs, err := p.ListOpenPRsByBranch(ctx(), ports.SCMRepo{Provider: "github", Owner: "acme", Name: "repo", Repo: "acme/repo"}, "ao/x/fix")
	if err != nil {
		t.Fatal(err)
	}
	if query.Get("head") != "acme:ao/x/fix" || query.Get("state") != "open" {
		t.Fatalf("query = %v, want head=acme:ao/x/fix state=open", query)
	}
	if len(prs) != 1 || prs[0].HTMLURL != "https://github.com/acme/repo/pull/7" || prs[0].SourceBranch != "ao/x/fix" || prs[0].Author != "alice" {
		t.Fatalf("prs = %+v", prs)
	}
	if n := f.callsTo(http.MethodGet, "/repos/acme/repo/pulls"); n != 1 {
		t.Fatalf("list requests = %d, want 1", n)
	}
}

// A repository moved to another owner still answers under its old name
// through GitHub's redirect, but the head filter matches only the current
// owner. An empty answer is asked again once under the owner GitHub reports.
func TestListOpenPRsByBranchFollowsATransferredRepositorysOwner(t *testing.T) {
	f := newFakeGH(t)
	var heads []string
	f.on(http.MethodGet, "/repos/oldorg/repo/pulls", func(w http.ResponseWriter, r *http.Request) {
		head := r.URL.Query().Get("head")
		heads = append(heads, head)
		if head != "neworg:ao/x/fix" {
			_ = json.NewEncoder(w).Encode([]any{})
			return
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{{
			"number": 7, "html_url": "https://github.com/neworg/repo/pull/7", "state": "open",
			"user": map[string]any{"login": "alice"},
			"head": map[string]any{"ref": "ao/x/fix", "repo": map[string]any{"full_name": "neworg/repo"}},
			"base": map[string]any{"ref": "main", "repo": map[string]any{"full_name": "neworg/repo"}},
		}})
	})
	f.on(http.MethodGet, "/repos/oldorg/repo", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"full_name": "neworg/repo", "owner": map[string]any{"login": "neworg"}})
	})
	p := newProviderForTest(t, f)

	prs, err := p.ListOpenPRsByBranch(ctx(), ports.SCMRepo{Provider: "github", Owner: "oldorg", Name: "repo", Repo: "oldorg/repo"}, "ao/x/fix")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(heads, ",") != "oldorg:ao/x/fix,neworg:ao/x/fix" {
		t.Fatalf("head filters = %v, want the old owner then the current one", heads)
	}
	if len(prs) != 1 || prs[0].HTMLURL != "https://github.com/neworg/repo/pull/7" || prs[0].Author != "alice" {
		t.Fatalf("prs = %+v", prs)
	}
}

// A branch with no PR yet costs no second listing when the owner has not
// changed. The owner is remembered, so a repeat lookup does not read the
// repository again, while a failed read keeps the empty answer and is retried.
func TestListOpenPRsByBranchEmptyWithoutATransfer(t *testing.T) {
	for name, tc := range map[string]struct {
		repoHandler http.HandlerFunc
		repoReads   int
	}{
		"same owner": {repoHandler: func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"owner": map[string]any{"login": "Acme"}})
		}, repoReads: 1},
		"read fails": {repoHandler: func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, `{"message":"Not Found"}`, http.StatusNotFound)
		}, repoReads: 2},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeGH(t)
			f.on(http.MethodGet, "/repos/acme/repo/pulls", func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode([]any{})
			})
			f.on(http.MethodGet, "/repos/acme/repo", tc.repoHandler)
			p := newProviderForTest(t, f)
			for range 2 {
				prs, err := p.ListOpenPRsByBranch(ctx(), ports.SCMRepo{Provider: "github", Owner: "acme", Name: "repo", Repo: "acme/repo"}, "ao/x/fix")
				if err != nil || len(prs) != 0 {
					t.Fatalf("prs=%+v err=%v", prs, err)
				}
			}
			if n := f.callsTo(http.MethodGet, "/repos/acme/repo/pulls"); n != 2 {
				t.Fatalf("list requests = %d, want one per lookup", n)
			}
			if n := f.callsTo(http.MethodGet, "/repos/acme/repo"); n != tc.repoReads {
				t.Fatalf("repository reads = %d, want %d", n, tc.repoReads)
			}
		})
	}
}

// Stored threads a windowed read no longer reaches are re-read by id, in
// batches of githubNodesBatch, with the fields the windowed read returns. A
// deleted thread comes back null and is left out.
func TestFetchReviewThreadsByIDBatchesAndSkipsDeletedThreads(t *testing.T) {
	ids := make([]string, githubNodesBatch+1)
	for i := range ids {
		ids[i] = fmt.Sprintf("PRRT_%d", i)
	}
	fake := newFakeGH(t)
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "nodes(ids:[") || !strings.Contains(string(body), "... on PullRequestReviewThread") || !strings.Contains(string(body), "comments(first:5)") {
			t.Fatalf("by-id query = %s", body)
		}
		w.Header().Set("Content-Type", "application/json")
		if fake.callsTo(http.MethodPost, "/graphql") == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"nodes": []any{
				map[string]any{"id": "PRRT_0", "path": "a.go", "isResolved": true, "comments": map[string]any{"nodes": []any{
					map[string]any{"id": "c1", "body": "done", "author": map[string]any{"login": "wopr-review", "__typename": "Bot"}},
				}}},
				nil,
			}}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"nodes": []any{
			map[string]any{"id": "PRRT_100", "path": "b.go", "isResolved": false, "comments": map[string]any{"nodes": []any{}}},
		}}})
	})
	p := newProviderForTest(t, fake)
	threads, err := p.FetchReviewThreadsByID(ctx(), ports.SCMPRRef{Repo: ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}, Number: 1}, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got := fake.callsTo(http.MethodPost, "/graphql"); got != 2 {
		t.Fatalf("graphql calls = %d, want 2 batches", got)
	}
	if len(threads) != 2 || threads[0].ID != "PRRT_0" || !threads[0].Resolved || len(threads[0].Comments) != 1 || !threads[0].IsBot || threads[1].ID != "PRRT_100" || threads[1].Resolved {
		t.Fatalf("threads = %#v", threads)
	}
}
