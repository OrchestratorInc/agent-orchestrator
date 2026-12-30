package claudecode

import (
	"context"
	"errors"
	"fmt"
	"io"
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
// survive the token expiring, and never carry over to another account's token,
// whatever .claude.json says.
func TestProviderCatalogFingerprintFollowsTheStoredToken(t *testing.T) {
	now := time.Now()
	pinClaudeNow(t, now)
	previous := claudeModelAuthReport
	claudeModelAuthReport = func(context.Context, string, string, map[string]string) (claudeAuthReport, bool) {
		loggedIn := true
		return claudeAuthReport{LoggedIn: &loggedIn, APIProvider: "firstParty"}, true
	}
	t.Cleanup(func() { claudeModelAuthReport = previous })

	const accountA = `{"oauthAccount":{"accountUuid":"account-a"}}`
	current, expired := now.Add(time.Hour), now.Add(-time.Hour)
	for _, tc := range []struct {
		name, config, token string
		expiresAt           time.Time
		same                bool
	}{
		{"token expired", accountA, "token-a", expired, true},
		{"token expired, config unreadable", `{"oauthAcc`, "token-a", expired, true},
		{"login replaced, config names the old account", accountA, "token-b", current, false},
		{"login replaced and expired, config names the old account", accountA, "token-b", expired, false},
		{"login replaced, config unreadable", `{"oauthAcc`, "token-b", current, false},
		{"login replaced and expired, config unreadable", `{"oauthAcc`, "token-b", expired, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := storedLoginDir(t)
			fingerprint := func(config, token string, expiresAt time.Time) string {
				writeStoredLogin(t, dir, config, token, expiresAt)
				return ProviderCatalogFingerprint(context.Background(), "claude", "", map[string]string{"CLAUDE_CONFIG_DIR": dir})
			}
			base := fingerprint(accountA, "token-a", current)
			// Lists saved before expiry was handled must stay usable after an update.
			if !strings.HasPrefix(base, "firstParty\x00firstParty\x00") {
				t.Fatalf("fingerprint of a valid login = %q, want the encoding saved lists already carry", base)
			}
			got := fingerprint(tc.config, tc.token, tc.expiresAt)
			if (got == base) != tc.same {
				t.Fatalf("fingerprint %q -> %q, want same = %v", base, got, tc.same)
			}
			if strings.Contains(got, tc.token) {
				t.Fatalf("fingerprint %q exposes the token", got)
			}
		})
	}
}

// The periodic look for a renewed login must not run the CLI, which can renew a
// token that is about to expire and race the user's sessions for it.
func TestCurrentStoredLoginReadsOnlyAValidTokenWithoutTheCLI(t *testing.T) {
	now := time.Now()
	pinClaudeNow(t, now)
	previous := claudeAuthCommand
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		t.Error("claude auth status ran")
		return claudeCommandOutput{}, errors.New("unexpected")
	}
	t.Cleanup(func() { claudeAuthCommand = previous })
	dir := storedLoginDir(t)
	read := func(token string, expiresAt time.Time) (string, bool) {
		writeStoredLogin(t, dir, `{}`, token, expiresAt)
		return CurrentStoredLogin(context.Background(), "", map[string]string{"CLAUDE_CONFIG_DIR": dir})
	}
	first, firstDue := read("token-1", now.Add(time.Hour))
	renewed, renewedDue := read("token-2", now.Add(time.Hour))
	if first == "" || renewed == "" || first == renewed || firstDue || renewedDue {
		t.Fatalf("valid tokens = %q (renewal due %v), %q (%v); want two distinct fingerprints, none due", first, firstDue, renewed, renewedDue)
	}
	for name, expiresAt := range map[string]time.Time{"expired": now.Add(-time.Hour), "about to expire": now.Add(time.Minute)} {
		if got, due := read("token-2", expiresAt); got != "" || !due {
			t.Fatalf("%s token = %q, renewal due = %v; want none, due", name, got, due)
		}
	}
}

// An API key never expires into the skipped-CLI state, so its fingerprint keeps
// the empty provider that lists saved by earlier versions carry.
func TestProviderCatalogFingerprintKeepsAPIKeyEncoding(t *testing.T) {
	storedLoginDir(t)
	previous := claudeModelAuthReport
	claudeModelAuthReport = func(context.Context, string, string, map[string]string) (claudeAuthReport, bool) {
		loggedIn := true
		return claudeAuthReport{LoggedIn: &loggedIn}, true
	}
	t.Cleanup(func() { claudeModelAuthReport = previous })
	got := ProviderCatalogFingerprint(context.Background(), "claude", "", map[string]string{"ANTHROPIC_API_KEY": "project-key"})
	if !strings.HasPrefix(got, "firstParty\x00\x00") || strings.HasSuffix(got, "\x00") {
		t.Fatalf("API key fingerprint = %q, want an empty reported provider and the key's identity", got)
	}
}

func storedLoginDir(t *testing.T) string {
	t.Helper()
	clearClaudeCredentialEnv(t)
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", dir)
	return dir
}

func writeStoredLogin(t *testing.T, dir, config, token string, expiresAt time.Time) {
	t.Helper()
	for name, content := range map[string]string{
		".claude.json":      config,
		".credentials.json": fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"refreshToken":"refresh","expiresAt":%d}}`, token, expiresAt.UnixMilli()),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestClaudeRevisionScopesWarmStatusAndRenewal(t *testing.T) {
	dir := storedLoginDir(t)
	ctx := t.Context()
	previous, validator := claudeAuthCommand, claudeValidator
	t.Cleanup(func() { claudeAuthCommand, claudeValidator = previous, validator; InvalidateAuthCache() })
	InvalidateAuthCache()
	binary := filepath.Join(dir, "claude")
	cli, requests := 0, 0
	org := "org-a"
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		cli++
		return claudeCommandOutput{Stdout: []byte(fmt.Sprintf(`{"loggedIn":%t,"apiProvider":"firstParty","authMethod":"claude.ai","email":"example@example.invalid","orgId":%q}`, org != "", org))}, nil
	}
	claudeValidator = func() *agentcreds.Validator {
		return agentcreds.New(&http.Client{Transport: claudeTestTransport(func(req *http.Request) (*http.Response, error) {
			requests++
			if !strings.HasPrefix(req.Header.Get("Authorization"), "Bearer synthetic-") {
				return nil, errors.New("unexpected test credential")
			}
			return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"data":[{"id":"claude-sonnet-4-6"}]}`))}, nil
		})})
	}
	list := func(token string) (string, string) {
		t.Helper()
		writeStoredLogin(t, dir, `{}`, token, time.Now().Add(time.Hour))
		revision := agentcreds.ClaudeLoginRevision(ctx, "", nil)
		if revision == "" || strings.Contains(revision, token) {
			t.Fatal("missing or non-opaque revision")
		}
		models, err := ProviderModelsForLogin(ctx, binary, "", nil, revision)
		if err != nil || len(models) != 1 {
			t.Fatalf("models = %v, err = %v", models, err)
		}
		return revision, VerifiedModelAccount(ctx, ports.AgentModelDiscoveryRequest{Binary: binary, ModelLoginRevision: revision})
	}
	a, scope := list("synthetic-original")
	renewed, renewedScope := list("synthetic-renewal")
	if a == renewed || scope == "" || scope != renewedScope {
		t.Fatal("renewal lost verified identity or reused the old revision")
	}
	org = "org-b"
	b, other := list("synthetic-other")
	if other == "" || scope == other || renewed == b {
		t.Fatal("replaced account retained previous selection")
	}
	if _, err := ProviderModelsForLogin(ctx, binary, "", nil, a); !errors.Is(err, ports.ErrModelLoginChanged) {
		t.Fatalf("stale revision: %v", err)
	}
	org = "org-a"
	again, againScope := list("synthetic-original")
	if again != a || againScope != scope || cli != 3 || requests != 4 {
		t.Fatalf("A-B-A: same scope %v, cli=%d provider=%d", againScope == scope, cli, requests)
	}
	org = ""
	if err := os.Remove(filepath.Join(dir, ".credentials.json")); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"warm", "repeat"} {
		got, err := (&Plugin{resolvedBinary: binary}).ValidateLaunchAuth(ctx, "", nil)
		if err != nil || got != ports.AgentAuthStatusUnauthorized {
			t.Fatalf("%s logout: status=%v err=%v", state, got, err)
		}
	}
	if cli != 4 || requests != 4 {
		t.Fatalf("logout calls cli=%d provider=%d", cli, requests)
	}
}

func TestLaunchDoesNotReuseUnverifiedCLIOnlyLogin(t *testing.T) {
	dir := storedLoginDir(t)
	ctx := t.Context()
	previous := claudeAuthCommand
	t.Cleanup(func() { claudeAuthCommand = previous; InvalidateAuthCache() })
	InvalidateAuthCache()
	calls := 0
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		calls++
		return claudeCommandOutput{Stdout: []byte(fmt.Sprintf(`{"loggedIn":%t,"apiProvider":"firstParty","authMethod":"claude.ai"}`, calls != 2))}, nil
	}
	p := &Plugin{resolvedBinary: filepath.Join(dir, "claude")}
	if status, err := p.AuthStatus(ctx); err != nil || status != ports.AgentAuthStatusConfigured {
		t.Fatalf("warm %s %v", status, err)
	}
	if status, err := p.ValidateLaunchAuth(ctx, "", nil); err != nil || status != ports.AgentAuthStatusUnauthorized || calls != 2 {
		t.Fatalf("after logout %s %v, CLI calls %d", status, err, calls)
	}
	InvalidateAuthCache()
	if status, err := p.ValidateLaunchAuth(ctx, "", nil); err != nil || status != ports.AgentAuthStatusConfigured || calls != 3 {
		t.Fatalf("after sign-in %s %v, CLI calls %d", status, err, calls)
	}
}
