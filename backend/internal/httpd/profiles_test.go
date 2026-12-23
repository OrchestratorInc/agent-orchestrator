package httpd

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
)

func TestRuntimeProfiles(t *testing.T) {
	dir := t.TempDir()
	credentials, err := teamcredential.LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	principal, err := teamcredential.ReadPrincipal(dir)
	if err != nil {
		t.Fatal(err)
	}
	deps := APIDeps{ProfileCredentials: credentials}
	disabled := NewRouterWithControl(config.Config{}, discardLogger(), nil, deps, ControlDeps{})
	enabledConfig := config.Config{RuntimeProfiles: true, AllowedOrigins: config.DefaultAllowedOrigins}
	enabled := NewRouterWithControl(enabledConfig, discardLogger(), nil, deps, ControlDeps{})
	noCredential := NewRouterWithControl(enabledConfig, discardLogger(), nil, APIDeps{}, ControlDeps{})
	lan := NewMobileLAN(enabled, "h_test", 0, discardLogger(), nil)
	lan.SetPasswordHash(mobilebridge.HashPassword("test-password"))

	for _, name := range []string{"heap", "goroutine"} {
		for _, tc := range []struct {
			name    string
			handler http.Handler
			token   string
			peer    string
			origin  string
			want    int
		}{
			{"disabled", disabled, principal, "127.0.0.1:12345", "", http.StatusNotFound},
			{"credential unavailable", noCredential, principal, "127.0.0.1:12345", "", http.StatusNotFound},
			{"missing credential", enabled, "", "127.0.0.1:12345", "", http.StatusUnauthorized},
			{"wrong credential", enabled, "wrong", "127.0.0.1:12345", "", http.StatusUnauthorized},
			{"agent credential", enabled, credentials.Session("example"), "127.0.0.1:12345", "", http.StatusUnauthorized},
			{"non-loopback peer", enabled, principal, "192.0.2.10:12345", "", http.StatusNotFound},
			{"browser origin", enabled, principal, "127.0.0.1:12345", "app://renderer", http.StatusNotFound},
			{"LAN", lan.handler, principal, "127.0.0.1:12345", "", http.StatusNotFound},
			{"IPv4 Principal", enabled, principal, "127.0.0.1:12345", "", http.StatusOK},
			{"IPv6 Principal", enabled, principal, "[::1]:12345", "", http.StatusOK},
		} {
			t.Run(name+"/"+tc.name, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3001"+runtimeProfilePrefix+"/"+name, nil)
				req.RemoteAddr = tc.peer
				if tc.origin != "" {
					req.Header.Set("Origin", tc.origin)
				}
				req.Header.Set(teamcredential.Header, tc.token)
				if tc.name == "LAN" {
					req.Header.Set("Authorization", "Bearer test-password")
				}
				rec := httptest.NewRecorder()
				tc.handler.ServeHTTP(rec, req)
				if rec.Code != tc.want {
					t.Fatalf("status = %d, want %d", rec.Code, tc.want)
				}
				if tc.want != http.StatusOK {
					return
				}
				if rec.Header().Get("Cache-Control") != "no-store" {
					t.Fatal("profile response must not be cached")
				}
				profile, err := gzip.NewReader(rec.Body)
				if err != nil {
					t.Fatal(err)
				}
				defer profile.Close()
				if count, err := io.Copy(io.Discard, profile); err != nil || count == 0 {
					t.Fatalf("profile bytes = %d, error = %v", count, err)
				}
			})
		}
	}
}
