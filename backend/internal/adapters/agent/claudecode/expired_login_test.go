package claudecode

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

func pinClaudeNow(t *testing.T, now time.Time) {
	t.Helper()
	previous := claudeNow
	claudeNow = func() time.Time { return now }
	t.Cleanup(func() { claudeNow = previous })
}

func storedLoginContext(expiresAt time.Time, renewable bool, baseURL string) claudeProviderContext {
	return claudeProviderContext{
		providerOK: true, provider: agentcreds.ProviderGateway, found: true,
		credential: agentcreds.Credential{
			Kind: agentcreds.KindOAuthToken, Secret: "sk-ant-oat01-stored", Source: "keychain",
			Provider: agentcreds.ProviderGateway, BaseURL: baseURL,
			ExpiresAt: expiresAt, Renewable: renewable,
		},
	}
}

// An access token past its recorded expiry is renewed by Claude Code on its
// next run, so it must not read as signed out — and nothing is sent, because
// the provider can only answer with a 401 that looks like a sign-out.
func TestExpiredRenewableLoginIsConfiguredNotSignedOut(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	requests := 0
	server := withStubValidator(t, func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"OAuth access token has expired."}}`))
	})

	status, ok := (&Plugin{}).probeResolvedAuthStatus(context.Background(), storedLoginContext(now.Add(-time.Minute), true, server.URL), true)
	if !ok || status != ports.AgentAuthStatusConfigured {
		t.Fatalf("status = %q ok=%v, want configured", status, ok)
	}
	if requests != 0 {
		t.Fatalf("provider requests = %d, want none for a known-expired token", requests)
	}

	_, err := providerModelsFor(context.Background(), storedLoginContext(now.Add(-time.Minute), true, server.URL))
	if !errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired) {
		t.Fatalf("model discovery err = %v, want the expired-login classification", err)
	}
	if requests != 0 {
		t.Fatalf("provider requests = %d, want none for a known-expired token", requests)
	}
}

// Without a refresh token Claude Code cannot renew the login, so the provider
// still decides — and a rejection is classified for the login shortcut while
// keeping the provider's own words.
func TestExpiredLoginWithoutRefreshTokenStillProbes(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	requests := 0
	server := withStubValidator(t, func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"OAuth access token has expired."}}`))
	})

	_, err := providerModelsFor(context.Background(), storedLoginContext(now.Add(-time.Minute), false, server.URL))
	if !errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) {
		t.Fatalf("err = %v, want a rejected-credential classification", err)
	}
	if !strings.Contains(err.Error(), "OAuth access token has expired.") {
		t.Fatalf("err = %q, want the provider's explanation kept", err)
	}
	if requests != 1 {
		t.Fatalf("provider requests = %d, want one probe", requests)
	}
}

// The catalog names the agent and the step when it wraps a discovery failure,
// so the reason must not repeat them: the picker shows the warning verbatim.
func TestModelDiscoveryWarningNamesDiscoveryOnce(t *testing.T) {
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	status := http.StatusInternalServerError
	server := withStubValidator(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"data":[]}`))
	})
	for _, tc := range []struct {
		name     string
		resolved claudeProviderContext
		status   int
		kind     error
		want     string
	}{
		{
			name:     "expired stored login",
			resolved: storedLoginContext(now.Add(-time.Minute), true, server.URL),
			kind:     ports.ErrAgentModelDiscoveryCredentialExpired,
			want:     "claude-code model discovery: the saved Claude Code login token expired; Claude Code renews it the next time it runs",
		},
		{
			name:     "unsupported provider",
			resolved: claudeProviderContext{},
			want:     "claude-code model discovery: configured provider is unsupported",
		},
		{
			name:     "provider detail",
			resolved: storedLoginContext(now.Add(time.Hour), true, server.URL),
			status:   http.StatusInternalServerError,
			want:     "claude-code model discovery: the configured gateway returned HTTP 500",
		},
		{
			name:     "no models",
			resolved: storedLoginContext(now.Add(time.Hour), true, server.URL),
			status:   http.StatusOK,
			want:     "claude-code model discovery: provider reported no Claude models",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			InvalidateAuthCache()
			t.Cleanup(InvalidateAuthCache)
			status = tc.status
			discoverer := modelcatalog.Discoverer{
				ClaudeModels: func(ctx context.Context, _ ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
					return providerModelsFor(ctx, tc.resolved)
				},
			}
			_, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "claude-code"})
			if err == nil {
				t.Fatal("discovery succeeded, want a failure")
			}
			if got := strings.Count(err.Error(), "model discovery"); got != 1 {
				t.Fatalf("warning %q names model discovery %d times, want once", err, got)
			}
			if got := strings.Count(err.Error(), "claude-code"); got != 1 {
				t.Fatalf("warning %q names claude-code %d times, want once", err, got)
			}
			if !strings.HasPrefix(err.Error(), tc.want) {
				t.Fatalf("warning = %q, want prefix %q", err, tc.want)
			}
			if tc.kind != nil && !errors.Is(err, tc.kind) {
				t.Fatalf("warning %v lost its %v classification", err, tc.kind)
			}
		})
	}
}

// Once the refresh token has lapsed too, Claude Code cannot renew the login, so
// the expired access token goes to the provider. The 401 must read as a
// definite rejection: auth diagnostics report it rejected, and model discovery
// fails with the credential-rejected error that the catalog service turns into
// auth_required (the composer's Log in), not into a generic stale catalog.
func TestExpiredLoginWithLapsedRefreshTokenIsRejectedByProvider(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	requests := 0
	server := withStubValidator(t, func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"OAuth access token has expired."}}`))
	})
	resolved := storedLoginContext(now.Add(-time.Hour), true, server.URL)
	resolved.credential.RefreshExpiresAt = now.Add(-time.Minute)

	status, ok, step := (&Plugin{}).probeResolvedAuthDiagnostics(context.Background(), resolved, true)
	if !ok || status != ports.AgentAuthStatusUnauthorized || step.Code != "provider_rejected" || step.HTTPStatus != http.StatusUnauthorized {
		t.Fatalf("status=%s ok=%v step=%+v", status, ok, step)
	}
	InvalidateAuthCache()
	_, err := providerModelsFor(context.Background(), resolved)
	if !errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) {
		t.Fatalf("discovery error = %v, want ErrAgentModelDiscoveryCredentialRejected", err)
	}
	if requests == 0 {
		t.Fatal("a login whose refresh token lapsed must be sent to the provider")
	}
}

// A gateway without a models endpoint answers 404: that is a missing listing,
// which the catalog can fill from the configured model, not a failed login.
// Any other failure stays unclassified.
func TestModelDiscoveryClassifiesAMissingListing(t *testing.T) {
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	for _, tc := range []struct {
		status    int
		noListing bool
	}{
		{http.StatusNotFound, true},
		{http.StatusMethodNotAllowed, true},
		{http.StatusInternalServerError, false},
	} {
		InvalidateAuthCache()
		server := withStubValidator(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
		})
		_, err := providerModelsFor(context.Background(), storedLoginContext(now.Add(time.Hour), true, server.URL))
		if err == nil || errors.Is(err, ports.ErrAgentModelDiscoveryNoListing) != tc.noListing {
			t.Fatalf("HTTP %d: discovery err = %v, want missing listing = %v", tc.status, err, tc.noListing)
		}
		if errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) {
			t.Fatalf("HTTP %d: err = %v, must not read as a rejected credential", tc.status, err)
		}
	}
	InvalidateAuthCache()
}

// The fingerprint decides whether a saved model list may still be shown: it must
// survive a login's token expiring and renewing, and never another account.
func TestProviderCatalogFingerprintFollowsTheAccountNotItsToken(t *testing.T) {
	now := time.Now()
	pinClaudeNow(t, now)
	previous := claudeModelAuthReport
	claudeModelAuthReport = func(context.Context, string, string, map[string]string) (claudeAuthReport, bool) {
		loggedIn := true
		return claudeAuthReport{LoggedIn: &loggedIn, APIProvider: "firstParty"}, true
	}
	t.Cleanup(func() { claudeModelAuthReport = previous })

	fingerprint := func(t *testing.T, dir, storage, account, organization, token string, expiresAt time.Time) string {
		t.Helper()
		clearClaudeCredentialEnv(t)
		t.Setenv("CLAUDE_CONFIG_DIR", dir)
		t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", storage)
		config := map[string]any{}
		if account != "" {
			config["oauthAccount"] = map[string]any{"accountUuid": account, "organizationUuid": organization}
		}
		for name, value := range map[string]any{
			".claude.json": config,
			".credentials.json": map[string]any{"claudeAiOauth": map[string]any{
				"accessToken": token, "refreshToken": "refresh-" + token, "expiresAt": expiresAt.UnixMilli(),
			}},
		} {
			data, err := json.Marshal(value)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		got := ProviderCatalogFingerprint(context.Background(), "claude", "", map[string]string{"CLAUDE_CONFIG_DIR": dir})
		if strings.Contains(got, token) || (account != "" && strings.Contains(got, account)) {
			t.Fatalf("fingerprint %q exposes login data", got)
		}
		return got
	}

	current, expired := now.Add(time.Hour), now.Add(-time.Hour)
	for _, tc := range []struct {
		name                         string
		baseAccount                  string
		account, organization, token string
		expiresAt                    time.Time
		same                         bool
	}{
		{"token expired", "account-1", "account-1", "org-1", "token-1", expired, true},
		{"token renewed", "account-1", "account-1", "org-1", "token-2", current, true},
		{"renewed token expired", "account-1", "account-1", "org-1", "token-2", expired, true},
		{"another account", "account-1", "account-2", "org-1", "token-2", current, false},
		{"another account, expired", "account-1", "account-2", "org-1", "token-2", expired, false},
		{"another organization", "account-1", "account-1", "org-2", "token-2", current, false},
		{"unnamed login expired", "", "", "", "token-1", expired, true},
		{"unnamed login replaced", "", "", "", "token-2", current, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			base := fingerprint(t, dir, dir, tc.baseAccount, "org-1", "token-1", current)
			got := fingerprint(t, dir, dir, tc.account, tc.organization, tc.token, tc.expiresAt)
			if (got == base) != tc.same {
				t.Fatalf("fingerprint %q -> %q, want same = %v", base, got, tc.same)
			}
		})
	}
	t.Run("config briefly unreadable", func(t *testing.T) {
		dir := t.TempDir()
		base := fingerprint(t, dir, dir, "account-1", "org-1", "token-1", current)
		if err := os.WriteFile(filepath.Join(dir, ".claude.json"), []byte(`{"oauthAcc`), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := ProviderCatalogFingerprint(context.Background(), "claude", "", map[string]string{"CLAUDE_CONFIG_DIR": dir}); got != base {
			t.Fatalf("fingerprint %q -> %q while the config was unreadable, want it kept", base, got)
		}
		if got := fingerprint(t, dir, dir, "account-2", "org-1", "token-2", current); got == base {
			t.Fatal("another account kept the fingerprint once the config was readable")
		}
	})
	t.Run("another credential store", func(t *testing.T) {
		dir := t.TempDir()
		base := fingerprint(t, dir, dir, "account-1", "org-1", "token-1", current)
		if got := fingerprint(t, dir, t.TempDir(), "account-1", "org-1", "token-2", current); got == base {
			t.Fatal("a login from another credential store kept the fingerprint")
		}
	})
}
