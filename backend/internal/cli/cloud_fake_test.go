package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCloud is an Orchestrator Cloud control plane for tests: the CLI token
// routes of contracts/cloud/openapi.yaml with rotation and reuse detection,
// bearer checks for every other route, and per-test route handlers.
type fakeCloud struct {
	t   *testing.T
	srv *httptest.Server

	mu sync.Mutex
	// cliAuth false answers the token routes 404 CLI_AUTH_DISABLED.
	cliAuth   bool
	access    string
	refresh   string
	accessTTL time.Duration
	issued    int
	rotated   map[string]bool
	revoked   []string
	// workOSAccess is the WorkOS access token the control plane accepts.
	workOSAccess string
	serviceKey   string
	routes       map[string]http.HandlerFunc
	requests     []fakeRequest
	exchanges    int
	// exchangeStatus, when set, is how the token exchange fails, with
	// exchangeCode (default "unavailable").
	exchangeStatus int
	exchangeCode   string
	// authUnavailable answers every authenticated call, refresh and
	// exchange 503 authentication_unavailable, as when WorkOS cannot be asked.
	authUnavailable bool
	refreshes       int
}

type fakeRequest struct {
	Method, Path, Query, Auth string
	Header                    http.Header
	Body                      []byte
}

const (
	fakeOrgID     = "11111111-1111-4111-8111-111111111111"
	fakeOrg2ID    = "22222222-2222-4222-8222-222222222222"
	fakeProjectID = "33333333-3333-4333-8333-333333333333"
	fakeSessionID = "44444444-4444-4444-8444-444444444444"
	fakeKeyID     = "55555555-5555-4555-8555-555555555555"
	fakeServiceKy = "aok_testkey0000000000000000000000000000000abcdef"
)

func newFakeCloud(t *testing.T) *fakeCloud {
	t.Helper()
	f := &fakeCloud{t: t, cliAuth: true, accessTTL: time.Hour, rotated: map[string]bool{}, workOSAccess: "workos-access", serviceKey: fakeServiceKy, routes: map[string]http.HandlerFunc{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	f.route("GET /api/cloud/v1/me", func(w http.ResponseWriter, r *http.Request) {
		me := map[string]any{
			"user": map[string]any{"id": "u-1", "email": "me@example.com", "displayName": "Me", "authProvider": "workos"},
			"organizations": []map[string]any{
				{"id": fakeOrgID, "slug": "acme", "displayName": "Acme", "role": "owner", "kind": "team"},
				{"id": fakeOrg2ID, "slug": "mine", "displayName": "Mine", "role": "owner", "kind": "personal"},
			},
			"agentAccounts": true,
		}
		if bearer(r) == f.serviceKey {
			me["organizations"] = []map[string]any{{"id": fakeOrg2ID, "slug": "mine", "displayName": "Mine", "role": "member", "kind": "personal"}}
			me["authKind"] = "service_key"
			me["serviceKey"] = map[string]any{"id": fakeKeyID, "name": "ci", "orgId": fakeOrg2ID}
		}
		writeFakeJSON(w, http.StatusOK, me)
	})
	return f
}

func bearer(r *http.Request) string {
	return strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func writeFakeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fakeError(w http.ResponseWriter, status int, code string, details map[string]any) {
	writeFakeJSON(w, status, map[string]any{"error": strings.ToLower(code), "code": code, "message": "fake " + code, "requestId": "req-1", "details": details})
}

// route registers a handler for "METHOD /path".
func (f *fakeCloud) route(key string, h http.HandlerFunc) {
	f.mu.Lock()
	f.routes[key] = h
	f.mu.Unlock()
}

// json registers a handler answering status with v.
func (f *fakeCloud) json(key string, status int, v any) {
	f.route(key, func(w http.ResponseWriter, _ *http.Request) { writeFakeJSON(w, status, v) })
}

func (f *fakeCloud) newPair() map[string]any {
	f.issued++
	f.access = "aoc_access" + strconv.Itoa(f.issued)
	f.refresh = "aor_refresh" + strconv.Itoa(f.issued)
	return map[string]any{
		"accessToken": f.access, "accessTokenExpiresAt": time.Now().Add(f.accessTTL).UTC().Format(time.RFC3339),
		"refreshToken": f.refresh, "refreshTokenExpiresAt": time.Now().Add(30 * 24 * time.Hour).UTC().Format(time.RFC3339),
		"sessionId": "66666666-6666-4666-8666-666666666666",
	}
}

func (f *fakeCloud) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, fakeRequest{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, Auth: r.Header.Get("Authorization"), Header: r.Header.Clone(), Body: body})
	f.mu.Unlock()
	r.Body = io.NopCloser(strings.NewReader(string(body)))

	f.mu.Lock()
	unavailable := f.authUnavailable && !strings.HasPrefix(r.URL.Path, "/api/cloud/v1/artifact-files/")
	f.mu.Unlock()
	if unavailable {
		fakeError(w, http.StatusServiceUnavailable, "authentication_unavailable", nil)
		return
	}

	if strings.HasPrefix(r.URL.Path, "/api/cloud/v1/auth/cli/") {
		f.mu.Lock()
		defer f.mu.Unlock()
		if !f.cliAuth {
			fakeError(w, http.StatusNotFound, "CLI_AUTH_DISABLED", nil)
			return
		}
		var in struct {
			RefreshToken string `json:"refreshToken"`
		}
		_ = json.Unmarshal(body, &in)
		switch r.URL.Path {
		case "/api/cloud/v1/auth/cli/token":
			if bearer(r) != f.workOSAccess {
				fakeError(w, http.StatusUnauthorized, "TOKEN_INVALID", nil)
				return
			}
			if f.exchangeStatus != 0 {
				fakeError(w, f.exchangeStatus, or(f.exchangeCode, "unavailable"), nil)
				return
			}
			f.exchanges++
			writeFakeJSON(w, http.StatusOK, f.newPair())
		case "/api/cloud/v1/auth/cli/refresh":
			switch {
			case in.RefreshToken != "" && in.RefreshToken == f.refresh:
				f.refreshes++
				f.rotated[f.refresh] = true
				writeFakeJSON(w, http.StatusOK, f.newPair())
			case f.rotated[in.RefreshToken]:
				// Reuse revokes the whole family.
				f.access, f.refresh = "", ""
				fakeError(w, http.StatusUnauthorized, "REFRESH_TOKEN_REUSED", nil)
			default:
				fakeError(w, http.StatusUnauthorized, "TOKEN_INVALID", nil)
			}
		case "/api/cloud/v1/auth/cli/revoke":
			f.revoked = append(f.revoked, in.RefreshToken)
			f.access, f.refresh = "", ""
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
		return
	}

	f.mu.Lock()
	token := bearer(r)
	ok := strings.HasPrefix(r.URL.Path, "/api/cloud/v1/artifact-files/") || (token != "" && (token == f.workOSAccess || token == f.serviceKey || (f.cliAuth && token == f.access)))
	h := f.routes[r.Method+" "+r.URL.Path]
	f.mu.Unlock()
	if !ok {
		fakeError(w, http.StatusUnauthorized, "TOKEN_INVALID", nil)
		return
	}
	if h == nil {
		fakeError(w, http.StatusNotFound, "not_found", nil)
		return
	}
	h(w, r)
}

// last returns the last request to method+path, failing when there is none.
func (f *fakeCloud) last(method, path string) fakeRequest {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := len(f.requests) - 1; i >= 0; i-- {
		if f.requests[i].Method == method && f.requests[i].Path == path {
			return f.requests[i]
		}
	}
	f.t.Fatalf("no %s %s request; got %v", method, path, f.paths())
	return fakeRequest{}
}

func (f *fakeCloud) count(method, path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.requests {
		if r.Method == method && r.Path == path {
			n++
		}
	}
	return n
}

func (f *fakeCloud) paths() []string {
	out := make([]string, 0, len(f.requests))
	for _, r := range f.requests {
		out = append(out, r.Method+" "+r.Path)
	}
	return out
}

func (r fakeRequest) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.Body, &m); err != nil {
		t.Fatalf("%s %s body %q: %v", r.Method, r.Path, r.Body, err)
	}
	return m
}

// cloudEnv points the CLI at the fake with no sign-in, no service key and no
// daemon.
func cloudEnv(t *testing.T) (*fakeCloud, testConfig) {
	t.Helper()
	cfg := setConfigEnv(t)
	f := newFakeCloud(t)
	t.Setenv("AO_CLOUD_URL", f.srv.URL)
	t.Setenv("AO_WORKOS_CLIENT_ID", "")
	t.Setenv(cloudAPIKeyEnv, "")
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", "")
	return f, cfg
}

// signInCLI saves a CLI-token sign-in as `ao login` leaves it.
func (f *fakeCloud) signInCLI(t *testing.T, orgID string) {
	t.Helper()
	f.mu.Lock()
	pair := f.newPair()
	f.mu.Unlock()
	auth := cloudCLIAuth{CloudURL: f.srv.URL, ClientID: defaultWorkOSClientID, UserID: "user_01ABC", UserEmail: "me@example.com", ActiveOrgID: orgID, ActiveOrgKind: "team"}
	applyCLITokens(&auth, cliTokenPair{AccessToken: pair["accessToken"].(string), AccessTokenExpiresAt: time.Now().Add(time.Hour), RefreshToken: pair["refreshToken"].(string), RefreshTokenExpiresAt: time.Now().Add(720 * time.Hour)})
	if err := saveCloudAuth(auth); err != nil {
		t.Fatal(err)
	}
}

func runCloud(t *testing.T, args ...string) (string, string, error) {
	t.Helper()
	return executeCLI(t, Deps{ProcessAlive: func(int) bool { return false }}, args...)
}

// runCloudIn runs args with stdin.
func runCloudIn(t *testing.T, stdin string, args ...string) (string, string, error) {
	t.Helper()
	return executeCLI(t, Deps{In: strings.NewReader(stdin), ProcessAlive: func(int) bool { return false }}, args...)
}
