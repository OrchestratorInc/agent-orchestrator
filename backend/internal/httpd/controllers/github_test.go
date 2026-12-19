package controllers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/githubpat"
)

type invalidGitHubPATService struct{}

func (invalidGitHubPATService) StorePAT(context.Context, string) error { return nil }
func (invalidGitHubPATService) StoreOAuthToken(context.Context, string, string, time.Time, time.Time) error {
	return nil
}
func (invalidGitHubPATService) HasPAT(context.Context) bool { return true }

func (invalidGitHubPATService) Login(context.Context) string { return "" }

func (invalidGitHubPATService) DeletePAT(context.Context) error {
	return nil
}
func (invalidGitHubPATService) ListRepos(context.Context) ([]githubpat.Repo, error) {
	return nil, githubpat.ErrInvalidCredentials
}

type loginGitHubPATService struct {
	invalidGitHubPATService
	login string
}

type unavailableGitHubPATService struct{ invalidGitHubPATService }

func (unavailableGitHubPATService) ListRepos(context.Context) ([]githubpat.Repo, error) {
	return nil, apierr.Unavailable("GITHUB_REFRESH_UNAVAILABLE", "GitHub credential refresh is temporarily unavailable")
}

func (s loginGitHubPATService) Login(context.Context) string { return s.login }

func TestGitHubStatusReportsConnectionAndLogin(t *testing.T) {
	for name, tc := range map[string]struct{ login, want string }{
		"signed in": {"octocat", `{"connected":true,"login":"octocat"}`},
		"unknown":   {"", `{"connected":true}`},
	} {
		router := chi.NewRouter()
		(&GitHubController{Svc: loginGitHubPATService{login: tc.login}}).Register(router)
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/github/status", nil))
		if recorder.Code != http.StatusOK || strings.TrimSpace(recorder.Body.String()) != tc.want {
			t.Errorf("%s: status=%d body=%s, want %s", name, recorder.Code, recorder.Body.String(), tc.want)
		}
	}
}

func TestGitHubListReposReportsInvalidCredentials(t *testing.T) {
	router := chi.NewRouter()
	controller := GitHubController{Svc: invalidGitHubPATService{}}
	controller.Register(router)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/github/repos", nil)
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d; body=%s", recorder.Code, http.StatusUnauthorized, recorder.Body.String())
	}
	var response envelope.APIError
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if response.Code != "GITHUB_AUTH_INVALID" {
		t.Fatalf("code = %q, want GITHUB_AUTH_INVALID", response.Code)
	}
}

func TestGitHubListReposReportsRefreshOutageAsRetryable(t *testing.T) {
	router := chi.NewRouter()
	(&GitHubController{Svc: unavailableGitHubPATService{}}).Register(router)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/github/repos", nil))
	var response envelope.APIError
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusServiceUnavailable || response.Code != "GITHUB_REFRESH_UNAVAILABLE" {
		t.Fatalf("status=%d code=%q, want retryable refresh outage", recorder.Code, response.Code)
	}
}

type fakeGitHubRepos struct {
	repo  ports.GitHubRepository
	err   error
	asked []string
}

func (f *fakeGitHubRepos) ResolveGitHubRepository(_ context.Context, owner, name string) (ports.GitHubRepository, error) {
	f.asked = append(f.asked, owner+"/"+name)
	return f.repo, f.err
}

func TestGitHubRepositoryResolvesOnlyGitHubURLs(t *testing.T) {
	avatar := "https://avatars.githubusercontent.com/u/310302959?v=4"
	for name, tc := range map[string]struct {
		url      string
		repos    *fakeGitHubRepos
		status   int
		body     string
		wantAsk  string
		wantCode string
	}{
		"renamed repository": {
			url:     "https://github.com/Untrivial-ai/agent-orchestrator.git",
			repos:   &fakeGitHubRepos{repo: ports.GitHubRepository{ID: 1, FullName: "OrchestratorInc/agent-orchestrator", OwnerAvatarURL: avatar}},
			status:  http.StatusOK,
			body:    `{"repo":"OrchestratorInc/agent-orchestrator","ownerAvatarUrl":"` + avatar + `"}`,
			wantAsk: "Untrivial-ai/agent-orchestrator",
		},
		"ssh remote": {
			url:     "git@github.com:acme/widgets.git",
			repos:   &fakeGitHubRepos{repo: ports.GitHubRepository{ID: 2, FullName: "acme/widgets"}},
			status:  http.StatusOK,
			body:    `{"repo":"acme/widgets"}`,
			wantAsk: "acme/widgets",
		},
		"other host is never sent to GitHub": {
			url:    "https://git.internal.example/team/app",
			repos:  &fakeGitHubRepos{},
			status: http.StatusOK,
			body:   `{}`,
		},
		"unknown repository": {
			url:     "https://github.com/acme/gone",
			repos:   &fakeGitHubRepos{err: fmt.Errorf("%w: gone", ports.ErrSCMNotFound)},
			status:  http.StatusOK,
			body:    `{}`,
			wantAsk: "acme/gone",
		},
		"GitHub unreachable": {
			url:      "https://github.com/acme/widgets",
			repos:    &fakeGitHubRepos{err: errors.New("dial tcp: no route to host")},
			status:   http.StatusServiceUnavailable,
			wantAsk:  "acme/widgets",
			wantCode: "GITHUB_REPOSITORY_UNAVAILABLE",
		},
		"missing url": {
			url:      "",
			repos:    &fakeGitHubRepos{},
			status:   http.StatusBadRequest,
			wantCode: "INVALID_REQUEST",
		},
	} {
		router := chi.NewRouter()
		(&GitHubController{Repos: tc.repos}).Register(router)
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/github/repository?url="+url.QueryEscape(tc.url), nil))
		if recorder.Code != tc.status {
			t.Errorf("%s: status=%d body=%s, want %d", name, recorder.Code, recorder.Body.String(), tc.status)
			continue
		}
		if tc.body != "" && strings.TrimSpace(recorder.Body.String()) != tc.body {
			t.Errorf("%s: body=%s, want %s", name, recorder.Body.String(), tc.body)
		}
		if tc.wantCode != "" {
			var response envelope.APIError
			if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil || response.Code != tc.wantCode {
				t.Errorf("%s: code=%q err=%v, want %s", name, response.Code, err, tc.wantCode)
			}
		}
		if got := strings.Join(tc.repos.asked, ","); got != tc.wantAsk {
			t.Errorf("%s: asked GitHub for %q, want %q", name, got, tc.wantAsk)
		}
	}
}

func TestGitHubRepositoryWithoutResolverReportsNothing(t *testing.T) {
	router := chi.NewRouter()
	(&GitHubController{}).Register(router)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/github/repository?url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets", nil))
	if recorder.Code != http.StatusOK || strings.TrimSpace(recorder.Body.String()) != `{}` {
		t.Fatalf("status=%d body=%s, want 200 {}", recorder.Code, recorder.Body.String())
	}
}
