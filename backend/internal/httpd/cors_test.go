package httpd

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

// TestCORS exercises the allowlist boundary on a real router: trusted origins
// get per-origin CORS headers (REST reads and preflights), everything else —
// including the opaque "null" origin and no-Origin CLI traffic — gets none.
func TestCORS(t *testing.T) {
	cfg := config.Config{AllowedOrigins: []string{"app://renderer"}}
	router := newTestRouter(cfg, discardLogger(), nil)
	srv := httptest.NewServer(router)
	defer srv.Close()

	tests := []struct {
		name       string
		method     string
		headers    map[string]string
		wantStatus int
		wantACAO   string
	}{
		{
			name:       "allowed origin gets ACAO",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "app://renderer"},
			wantStatus: http.StatusOK,
			wantACAO:   "app://renderer",
		},
		{
			// A local web server is not an authenticated AO renderer.
			name:       "loopback origin rejected without an allowlist entry",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://localhost:5181"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			name:       "loopback IP origin rejected",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://127.0.0.1:8080"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			name:       "isolated localhost preview origin rejected",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://ao-preview.mfxs2mi.localhost:5181"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			// localhost in the host position of a non-loopback origin must not
			// fool the predicate.
			name:       "lookalike origin rejected",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://localhost.evil.example"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			// Rejected outright, not just denied CORS headers: a missing ACAO
			// hides the response but a "simple" cross-origin POST would still
			// execute the handler on this no-auth daemon.
			name:       "unknown origin is rejected before handlers",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://evil.example"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			name:       "localhost suffix lookalike rejected",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "http://ao-preview.localhost.evil.example"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			name:       "null origin is rejected",
			method:     http.MethodGet,
			headers:    map[string]string{"Origin": "null"},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
		{
			name:       "no origin passes through untouched",
			method:     http.MethodGet,
			headers:    nil,
			wantStatus: http.StatusOK,
			wantACAO:   "",
		},
		{
			name:   "preflight from allowed origin",
			method: http.MethodOptions,
			headers: map[string]string{
				"Origin":                         "app://renderer",
				"Access-Control-Request-Method":  "POST",
				"Access-Control-Request-Headers": "content-type",
			},
			wantStatus: http.StatusNoContent,
			wantACAO:   "app://renderer",
		},
		{
			name:   "preflight from unknown origin is rejected",
			method: http.MethodOptions,
			headers: map[string]string{
				"Origin":                        "http://evil.example",
				"Access-Control-Request-Method": "POST",
			},
			wantStatus: http.StatusForbidden,
			wantACAO:   "",
		},
	}

	client := &http.Client{}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequest(tt.method, srv.URL+"/healthz", nil)
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			for k, v := range tt.headers {
				req.Header.Set(k, v)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("%s /healthz: %v", tt.method, err)
			}
			defer resp.Body.Close()

			if resp.StatusCode != tt.wantStatus {
				t.Errorf("status = %d, want %d", resp.StatusCode, tt.wantStatus)
			}
			if got := resp.Header.Get("Access-Control-Allow-Origin"); got != tt.wantACAO {
				t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, tt.wantACAO)
			}
			if tt.headers["Origin"] != "" && resp.Header.Get("Vary") == "" {
				t.Error("Vary header missing for request with Origin")
			}
		})
	}
}

func TestCodexAccountOriginBoundaryBlocksPreviewAndAllowsRenderers(t *testing.T) {
	cfg := config.Config{AllowedOrigins: []string{"app://renderer", "http://localhost:5173"}}
	router := newTestRouter(cfg, discardLogger(), nil)

	tests := []struct {
		name       string
		method     string
		path       string
		origin     string
		wantStatus int
		wantACAO   string
	}{
		{
			name:       "preview cannot delete an account",
			method:     http.MethodDelete,
			path:       "/api/v1/agents/codex/accounts/account-1",
			origin:     "http://ao-preview.hostile.localhost:5181",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "packaged renderer can read accounts",
			method:     http.MethodGet,
			path:       "/api/v1/agents/codex/accounts",
			origin:     "app://renderer",
			wantStatus: http.StatusNotImplemented,
			wantACAO:   "app://renderer",
		},
		{
			name:       "configured development renderer can mutate accounts",
			method:     http.MethodDelete,
			path:       "/api/v1/agents/codex/accounts/account-1",
			origin:     "http://localhost:5173",
			wantStatus: http.StatusNotImplemented,
			wantACAO:   "http://localhost:5173",
		},
		{
			name:       "native caller without origin can mutate accounts",
			method:     http.MethodDelete,
			path:       "/api/v1/agents/codex/accounts/account-1",
			wantStatus: http.StatusNotImplemented,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, tt.path, nil)
			if tt.origin != "" {
				req.Header.Set("Origin", tt.origin)
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			body := response.Body.String()
			if response.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", response.Code, tt.wantStatus, body)
			}
			if got := response.Header().Get("Access-Control-Allow-Origin"); got != tt.wantACAO {
				t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, tt.wantACAO)
			}
			if tt.wantStatus == http.StatusForbidden && !strings.Contains(body, `"code":"ORIGIN_FORBIDDEN"`) {
				t.Errorf("forbidden response = %s, want ORIGIN_FORBIDDEN", body)
			}
		})
	}
}

// TestComputerUseOriginBoundaryBlocksPreviewAndAllowsRenderers keeps workspace
// previews, which corsMiddleware admits as loopback content, from driving the
// desktop through Cua Driver or turning on agent computer use.
func TestComputerUseOriginBoundaryBlocksPreviewAndAllowsRenderers(t *testing.T) {
	cfg := config.Config{AllowedOrigins: []string{"app://renderer", "http://localhost:5173"}}
	router := newTestRouter(cfg, discardLogger(), nil)
	const preview = "http://ao-preview.hostile.localhost:17018"

	tests := []struct {
		name       string
		method     string
		path       string
		origin     string
		preflight  bool
		wantStatus int
		wantACAO   string
	}{
		{name: "preview cannot manage dictation models", method: http.MethodPost, path: "/api/v1/dictation", origin: preview, wantStatus: http.StatusForbidden},
		{name: "preview cannot stream dictation audio", method: http.MethodGet, path: "/api/v1/dictation/stream", origin: preview, wantStatus: http.StatusForbidden},
		{
			name:       "preview cannot call a tool",
			method:     http.MethodPost,
			path:       "/api/v1/computer-use/call",
			origin:     preview,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "preview preflight for a tool call is refused",
			method:     http.MethodOptions,
			path:       "/api/v1/computer-use/call",
			origin:     preview,
			preflight:  true,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "preview cannot read status",
			method:     http.MethodGet,
			path:       "/api/v1/computer-use/status",
			origin:     preview,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "preview cannot call a tool for another computer",
			method:     http.MethodPost,
			path:       "/api/v1/remote-computer-use/call",
			origin:     preview,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "preview cannot let another computer use this one",
			method:     http.MethodPut,
			path:       "/api/v1/computer-use/remote/devices/dev-1",
			origin:     preview,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "preview cannot turn on agent computer use",
			method:     http.MethodPatch,
			path:       "/api/v1/settings/computer-use",
			origin:     preview,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "packaged renderer can call a tool",
			method:     http.MethodPost,
			path:       "/api/v1/computer-use/call",
			origin:     "app://renderer",
			wantStatus: http.StatusNotImplemented,
			wantACAO:   "app://renderer",
		},
		{
			name:       "packaged renderer preflight is answered",
			method:     http.MethodOptions,
			path:       "/api/v1/computer-use/call",
			origin:     "app://renderer",
			preflight:  true,
			wantStatus: http.StatusNoContent,
			wantACAO:   "app://renderer",
		},
		{
			name:       "configured development renderer can read status",
			method:     http.MethodGet,
			path:       "/api/v1/computer-use/status",
			origin:     "http://localhost:5173",
			wantStatus: http.StatusNotImplemented,
			wantACAO:   "http://localhost:5173",
		},
		{
			name:       "native caller without origin can call a tool",
			method:     http.MethodPost,
			path:       "/api/v1/computer-use/call",
			wantStatus: http.StatusNotImplemented,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, tt.path, strings.NewReader(`{"tool":"list_apps"}`))
			req.Header.Set("Content-Type", "application/json")
			if tt.origin != "" {
				req.Header.Set("Origin", tt.origin)
			}
			if tt.preflight {
				req.Header.Set("Access-Control-Request-Method", http.MethodPost)
				req.Header.Set("Access-Control-Request-Headers", "content-type")
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			body := response.Body.String()
			if response.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", response.Code, tt.wantStatus, body)
			}
			if got := response.Header().Get("Access-Control-Allow-Origin"); got != tt.wantACAO {
				t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, tt.wantACAO)
			}
			if tt.wantStatus == http.StatusForbidden && !strings.Contains(body, `"code":"ORIGIN_FORBIDDEN"`) {
				t.Errorf("forbidden response = %s, want ORIGIN_FORBIDDEN", body)
			}
		})
	}
}

// TestCORSPreflightHeaders pins the preflight grant shape: methods, echoed
// request headers, max-age, and the private-network opt-in.
func TestCORSPreflightHeaders(t *testing.T) {
	cfg := config.Config{AllowedOrigins: []string{"app://renderer"}}
	router := newTestRouter(cfg, discardLogger(), nil)
	srv := httptest.NewServer(router)
	defer srv.Close()

	req, err := http.NewRequest(http.MethodOptions, srv.URL+"/api/v1/sessions", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Origin", "app://renderer")
	req.Header.Set("Access-Control-Request-Method", "POST")
	req.Header.Set("Access-Control-Request-Headers", "content-type")
	req.Header.Set("Access-Control-Request-Private-Network", "true")

	resp, err := (&http.Client{}).Do(req)
	if err != nil {
		t.Fatalf("OPTIONS: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
	for header, want := range map[string]string{
		"Access-Control-Allow-Origin":          "app://renderer",
		"Access-Control-Allow-Methods":         "GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS",
		"Access-Control-Allow-Headers":         "content-type",
		"Access-Control-Max-Age":               "600",
		"Access-Control-Allow-Private-Network": "true",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}
}

func TestUILoginRequiresConfiguredRendererOrigin(t *testing.T) {
	for _, path := range []string{
		"/api/v1/agents/codex/auth/operations",
		"/api/v1/agents/codex/auth/operations/login-1",
		"/api/v1/agents/claude-code/auth/operations",
		"/api/v1/agents/claude-code/auth/operations/login-1",
		"/api/v1/agents/opencode-v2/auth/operations",
		"/api/v1/agents/goose/auth/operations/login-1/actions",
		"/api/v1/agents/claude-code/auth/operations/login-1/code",
	} {
		for _, origin := range []string{"app://renderer", "http://localhost:5173", "http://localhost", "http://ao-preview.hostile.localhost:5181", "null", ""} {
			for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodDelete} {
				r := httptest.NewRequest(method, path, nil)
				if origin != "" {
					r.Header.Set("Origin", origin)
				}
				w := httptest.NewRecorder()
				rendererOriginMiddleware([]string{"app://renderer", "http://localhost:5173"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
				want := http.StatusForbidden
				if origin == "" || origin == "app://renderer" || origin == "http://localhost:5173" {
					want = http.StatusNoContent
				}
				if w.Code != want {
					t.Fatalf("%s %s origin=%q: status=%d want=%d", method, path, origin, w.Code, want)
				}
			}
		}
	}
}

func TestAgentAccountsAllowPairedMobileOrigin(t *testing.T) {
	for _, tc := range []struct {
		path      string
		origin    string
		lanBearer bool
		want      int
	}{
		{"/api/v1/agents/accounts", "http://localhost", true, http.StatusNoContent},
		{"/api/v1/agents/accounts/sessions/s1", "http://localhost", true, http.StatusNoContent},
		{"/api/v1/agents/accounts", "http://localhost", false, http.StatusForbidden},
		{"/api/v1/agents/accounts", "http://ao-preview.hostile.localhost:5181", true, http.StatusForbidden},
		{"/api/v1/agents/codex/accounts", "http://localhost", true, http.StatusForbidden},
		{"/api/v1/agents/claude-code/auth/operations", "http://localhost", true, http.StatusForbidden},
	} {
		r := httptest.NewRequest(http.MethodPost, tc.path, nil)
		r.Header.Set("Origin", tc.origin)
		if tc.lanBearer {
			r = r.WithContext(context.WithValue(r.Context(), lanBearerContextKey{}, true))
		}
		w := httptest.NewRecorder()
		rendererOriginMiddleware([]string{"app://renderer"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%s origin=%q lanBearer=%v: status=%d want=%d", tc.path, tc.origin, tc.lanBearer, w.Code, tc.want)
		}
	}
}

func TestRenderDocumentNavigationBoundary(t *testing.T) {
	for _, tc := range []struct {
		method, path, origin string
		want                 int
	}{
		{"GET", "/api/v1/sessions/s1/renders/r1", "", 204},
		{"HEAD", "/api/v1/sessions/s1/renders/r1?source=1", "", 204},
		{"POST", "/api/v1/sessions/s1/renders/r1", "", 403},
		{"GET", "/api/v1/sessions/s1/renders/check", "", 403},
		{"GET", "/api/v1/sessions/s1/renders/r1/artifact", "", 403},
		{"GET", "/api/v1/sessions/s1/workspace/file/blob", "", 403},
		{"GET", "/api/v1/sessions/s1/renders/r1", "null", 403},
		{"GET", "/api/v1/sessions/s1/renders/r1", "http://evil.localhost", 403},
		{"POST", "/api/v1/sessions/s1/media", "", 403},
		{"POST", "/api/v1/sessions/s1/media/m1.mp4", "", 403},
		{"GET", "/api/v1/sessions/s1/media/m1.mp4/artifact", "", 403},
		{"GET", "/api/v1/sessions/s1/media/m1.mp4", "null", 403},
		{"GET", "/api/v1/sessions/s1/media/m1.mp4", "http://evil.localhost", 403},
		// Default httptest Host is example.com (DNS rebinding must be refused).
		{"GET", "/api/v1/sessions/s1/media/m1.mp4", "", 403},
	} {
		for _, site := range []string{"cross-site", "none"} {
			r := httptest.NewRequest(tc.method, tc.path, nil)
			r.Header.Set("Sec-Fetch-Site", site)
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			w := httptest.NewRecorder()
			corsMiddleware([]string{"app://renderer"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Errorf("%s %s origin=%q site=%s: got %d want %d", tc.method, tc.path, tc.origin, site, w.Code, tc.want)
			}
		}
	}
	// Direct GET/HEAD media loads on loopback hosts remain allowed, while
	// non-loopback hosts are rejected even on same-origin DNS-rebinding fetches.
	for _, tc := range []struct {
		method, host, site string
		want               int
	}{
		{"GET", "127.0.0.1:3001", "none", 204},
		{"HEAD", "localhost:3001", "cross-site", 204},
		{"GET", "[::1]:3001", "same-origin", 204},
		{"GET", "attacker.example:3001", "same-origin", 403},
		{"GET", "127.0.0.1.evil.example:3001", "same-origin", 403},
	} {
		r := httptest.NewRequest(tc.method, "http://"+tc.host+"/api/v1/sessions/s1/media/m1.mp4", nil)
		r.Header.Set("Sec-Fetch-Site", tc.site)
		w := httptest.NewRecorder()
		corsMiddleware([]string{"app://renderer"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%s host=%q site=%s: got %d want %d", tc.method, tc.host, tc.site, w.Code, tc.want)
		}
	}
}

// Moving a session is the desktop app's: a preview, another local web page or
// a paired phone (which pins Origin http://localhost) is refused; the app and
// native callers without browser metadata are let through. The move's
// read-only preview and targets stay open.
func TestSessionMoveRoutesAreRendererOnly(t *testing.T) {
	for _, tc := range []struct {
		method, path, origin string
		lanBearer            bool
		want                 int
	}{
		{http.MethodGet, "/api/v1/sessions/app-1/move/transcript", "app://renderer", false, http.StatusNoContent},
		{http.MethodPost, "/api/v1/sessions/app-1/move/export", "", false, http.StatusNoContent},
		{http.MethodGet, "/api/v1/sessions/app-1/move/transcript", "http://ao-preview.hostile.localhost:5181", false, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/app-1/move/export", "http://localhost:3000", false, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/app-1/move/complete", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/app-1/move/abandon", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/app-1/move/abandon", "app://renderer", false, http.StatusNoContent},
		{http.MethodPost, "/api/v1/sessions/move/clone", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/move/clone", "app://renderer", false, http.StatusNoContent},
		{http.MethodGet, "/api/v1/sessions/move/progress", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/move/import", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/move/import", "app://renderer", false, http.StatusNoContent},
		{http.MethodPost, "/api/v1/sessions/app-1/move/cancel", "http://localhost", true, http.StatusForbidden},
		{http.MethodPost, "/api/v1/sessions/app-1/move/cancel", "app://renderer", false, http.StatusNoContent},
		{http.MethodPost, "/api/v1/sessions/move/cancel", "http://localhost", true, http.StatusForbidden},
		{http.MethodGet, "/api/v1/sessions/app-1/move/preview", "http://localhost", true, http.StatusNoContent},
		{http.MethodGet, "/api/v1/sessions/move/targets", "http://localhost", true, http.StatusNoContent},
		{http.MethodGet, "/api/v1/sessions/app-1/messages", "http://localhost", true, http.StatusNoContent},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		if tc.lanBearer {
			r = r.WithContext(context.WithValue(r.Context(), lanBearerContextKey{}, true))
		}
		w := httptest.NewRecorder()
		rendererOriginMiddleware([]string{"app://renderer"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%s %s origin=%q lan=%v: status=%d want=%d", tc.method, tc.path, tc.origin, tc.lanBearer, w.Code, tc.want)
		}
	}
}

func FuzzIsLoopbackRequestHost(f *testing.F) {
	for _, seed := range []string{
		"127.0.0.1", "127.0.0.1:3001", "[::1]", "[::1]:3001", "localhost", "localhost:3001",
		"ao-preview.mfxs2mi.localhost:3001", "localhost.", ".localhost", "a..localhost",
		"evil.example", "localhost.evil.example", "127.0.0.1.evil.example", "[::1", "::1]",
		"[localhost]", "evil.com/a.localhost", "evil.com:80:x.localhost", "192.168.1.1:3001", "",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, rawHost string) {
		if !isLoopbackRequestHost(rawHost) {
			return
		}
		if strings.ContainsAny(rawHost, " \t\r\n/\\?#") {
			t.Fatalf("isLoopbackRequestHost(%q) = true with forbidden host character", rawHost)
		}
		host := rawHost
		if h, _, err := net.SplitHostPort(rawHost); err == nil {
			host = h
		} else if strings.HasPrefix(rawHost, "[") || strings.HasSuffix(rawHost, "]") {
			if !strings.HasPrefix(rawHost, "[") || !strings.HasSuffix(rawHost, "]") {
				t.Fatalf("isLoopbackRequestHost(%q) = true with unbalanced brackets", rawHost)
			}
			host = rawHost[1 : len(rawHost)-1]
			if net.ParseIP(host) == nil {
				t.Fatalf("isLoopbackRequestHost(%q) = true with bracketed non-IP", rawHost)
			}
		}
		host = strings.TrimSuffix(strings.ToLower(host), ".")
		if ip := net.ParseIP(host); ip != nil {
			if !ip.IsLoopback() {
				t.Fatalf("isLoopbackRequestHost(%q) = true for non-loopback IP %s", rawHost, ip)
			}
			return
		}
		if host != "localhost" {
			if !strings.HasSuffix(host, ".localhost") || strings.HasPrefix(host, ".") || strings.Contains(host, "..") {
				t.Fatalf("isLoopbackRequestHost(%q) = true for malformed localhost name %q", rawHost, host)
			}
		}
	})
}

func FuzzExactAllowedOrigins(f *testing.F) {
	for _, seed := range []string{
		"app://renderer", "http://localhost:5173", "https://example.com",
		"*", "null", "http://user:pass@localhost:5173", "http://localhost:5173/path",
		"http://localhost:5173?q=1", "http://localhost:5173#frag", "javascript:alert(1)",
		"file:///etc/passwd", "http://a.test, http://b.test", "",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		got := exactAllowedOrigins([]string{raw})
		for origin := range got {
			if origin == "*" || origin == "null" {
				t.Fatalf("exactAllowedOrigins(%q) admitted %q", raw, origin)
			}
			if strings.ContainsAny(origin, " ,\t\r\n") {
				t.Fatalf("exactAllowedOrigins(%q) admitted whitespace/comma origin %q", raw, origin)
			}
			u, err := url.Parse(origin)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "app") || u.Host == "" ||
				u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
				t.Fatalf("exactAllowedOrigins(%q) admitted malformed origin %q", raw, origin)
			}
		}
	})
}

func FuzzBrowserRequestAllowed(f *testing.F) {
	f.Add("GET", "/api/v1/sessions", "127.0.0.1:3001", "http://evil.example", "cross-site")
	f.Add("POST", "/api/v1/sessions", "127.0.0.1:3001", "null", "cross-site")
	f.Add("POST", "/api/v1/sessions", "127.0.0.1:3001", "*", "same-origin")
	f.Add("POST", "/api/v1/sessions", "127.0.0.1:3001", "", "same-site")
	f.Add("GET", "/api/v1/sessions/s1/preview/files/index.html", "ao-preview.mfxs2mi.localhost:3001", "http://ao-preview.mfxs2mj.localhost:3001", "cross-site")
	f.Add("GET", "/api/v1/sessions/s1/media/photo.png", "evil.example:3001", "", "same-origin")
	f.Fuzz(func(t *testing.T, method, reqPath, host, origin, fetchSite string) {
		if !strings.HasPrefix(reqPath, "/") || strings.ContainsAny(reqPath, "\r\n") {
			reqPath = "/"
		}
		if method == "" || strings.ContainsAny(method, " \t\r\n") {
			method = http.MethodPost
		}
		allowed := exactAllowedOrigins([]string{"app://renderer"})
		r := &http.Request{
			Method: method,
			Host:   host,
			URL:    &url.URL{Path: reqPath},
			Header: http.Header{},
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if fetchSite != "" {
			r.Header.Set("Sec-Fetch-Site", fetchSite)
		}
		ok := browserRequestAllowed(r, allowed)
		if !ok {
			return
		}
		if origin == "null" || origin == "*" {
			t.Fatalf("browserRequestAllowed admitted forbidden origin %q on host %q", origin, host)
		}
		if origin != "" && origin != "app://renderer" && !isPreviewHost(host) {
			t.Fatalf("browserRequestAllowed admitted non-allowlisted origin %q on non-preview host %q", origin, host)
		}
		if origin == "" && fetchSite != "" && !isPreviewHost(host) && !isPreviewFileRequest(r) && !isRenderDocumentRequest(r) && !isMediaFileRequest(r) && !isConnectorSignInReturn(r) {
			t.Fatalf("browserRequestAllowed admitted origin-less browser request %s %s host=%q site=%q", method, reqPath, host, fetchSite)
		}
	})
}
