package claudecode

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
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

func apiKeyContext(baseURL string) claudeProviderContext {
	resolved := storedLoginContext(time.Time{}, false, baseURL)
	resolved.credential.Kind = agentcreds.KindAPIKey
	resolved.credential.Secret = "fixture-key"
	resolved.credential.Source = "ANTHROPIC_API_KEY"
	return resolved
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
			resolved: apiKeyContext(server.URL),
			status:   http.StatusInternalServerError,
			want:     "claude-code model discovery: the configured gateway returned HTTP 500",
		},
		{
			name:     "no models",
			resolved: apiKeyContext(server.URL),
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

func TestExpiredLoginThatCannotRenewIsRejectedWithoutSendingIt(t *testing.T) {
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	pinClaudeNow(t, now)
	server := withStubValidator(t, func(http.ResponseWriter, *http.Request) {
		t.Error("the plan login was sent to the provider")
	})
	lapsed := storedLoginContext(now.Add(-time.Hour), true, server.URL)
	lapsed.credential.RefreshExpiresAt = now.Add(-time.Minute)
	for name, resolved := range map[string]claudeProviderContext{
		"no refresh token":     storedLoginContext(now.Add(-time.Minute), false, server.URL),
		"refresh token lapsed": lapsed,
	} {
		t.Run(name, func(t *testing.T) {
			InvalidateAuthCache()
			t.Cleanup(InvalidateAuthCache)
			loggedIn := true
			resolved.cliOK, resolved.report = true, claudeAuthReport{LoggedIn: &loggedIn}
			status, ok, step := (&Plugin{}).probeResolvedAuthDiagnostics(context.Background(), resolved, true)
			if !ok || status != ports.AgentAuthStatusUnauthorized || step.Code != "login_expired" {
				t.Fatalf("status=%s ok=%v step=%+v", status, ok, step)
			}
			if _, err := providerModelsFor(context.Background(), resolved); !errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) {
				t.Fatalf("discovery error = %v, want ErrAgentModelDiscoveryCredentialRejected", err)
			}
		})
	}
}

func TestPlanLoginIsNeverSentToTheProvider(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	pinClaudeNow(t, time.Now())
	server := withStubValidator(t, func(http.ResponseWriter, *http.Request) {
		t.Error("the plan login was sent to the provider")
	})
	dir := storedLoginDir(t)
	writeStoredLogin(t, dir, `{}`, "plan-token", time.Now().Add(time.Hour))
	previousAuth, previousModels := claudeAuthCommand, claudePlanModels
	t.Cleanup(func() { claudeAuthCommand, claudePlanModels = previousAuth, previousModels })
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		return claudeCommandOutput{Stdout: []byte(`{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}`)}, nil
	}
	asked := 0
	claudePlanModels = func(context.Context, string, map[string]string) ([]agentcreds.Model, error) {
		asked++
		return planModelsFromAnswer([]byte(`{"models":[
			{"value":"default","resolvedModel":"claude-opus-5-6","displayName":"Default (recommended)","supportedEffortLevels":["low","high"]},
			{"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus 5.6","supportedEffortLevels":["low","high"]},
			{"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5"},
			{"value":"sonnet","displayName":"Sonnet"}]}`))
	}
	for name, env := range map[string]map[string]string{
		"stored login": {"CLAUDE_CONFIG_DIR": dir},
		"setup token":  {"CLAUDE_CONFIG_DIR": dir, "CLAUDE_CODE_OAUTH_TOKEN": testSetupToken},
		"gateway":      {"CLAUDE_CONFIG_DIR": dir, "ANTHROPIC_BASE_URL": server.URL},
	} {
		t.Run(name, func(t *testing.T) {
			asked = 0
			plugin := &Plugin{resolvedBinary: "/fixture/claude"}
			if status, err := plugin.ValidateLaunchAuth(context.Background(), "", env); err != nil || status != ports.AgentAuthStatusAuthorized {
				t.Fatalf("status = %q err = %v, want Claude Code's own signed-in answer", status, err)
			}
			for range 2 {
				models, err := ProviderModels(context.Background(), "/fixture/claude", "", env)
				if err != nil {
					t.Fatal(err)
				}
				want := []ports.AgentModelInfo{
					{ID: "claude-opus-5-6", Label: "Opus 5.6", Efforts: []string{"low", "high"}},
					{ID: "claude-haiku-4-5-20251001", Label: "Haiku 4.5"},
					{ID: "sonnet", Label: "Sonnet"},
				}
				if !reflect.DeepEqual(models, want) {
					t.Fatalf("models = %+v, want %+v", models, want)
				}
			}
			if asked != 1 {
				t.Fatalf("Claude Code was asked for models %d times, want once", asked)
			}
		})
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
		_, err := providerModelsFor(context.Background(), apiKeyContext(server.URL))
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
	claudeModelAuthReport = func(context.Context, string, string, map[string]string, string) (claudeAuthReport, bool) {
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
	claudeModelAuthReport = func(context.Context, string, string, map[string]string, string) (claudeAuthReport, bool) {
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

func TestPlanLoginDueForRenewalDoesNotStartClaudeForModels(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	now := time.Now()
	pinClaudeNow(t, now)
	previous := claudePlanModels
	t.Cleanup(func() { claudePlanModels = previous })
	claudePlanModels = func(context.Context, string, map[string]string) ([]agentcreds.Model, error) {
		t.Error("Claude Code was started, and stopped again, while its login was due for renewal")
		return nil, errors.New("unexpected")
	}
	for _, refreshExpiresAt := range []time.Time{{}, now.Add(5 * time.Minute)} {
		resolved := storedLoginContext(now.Add(time.Minute), true, "")
		resolved.credential.RefreshExpiresAt = refreshExpiresAt
		_, err := providerModelsFor(context.Background(), resolved)
		if !errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired) {
			t.Fatalf("refresh expiry %v: err = %v, want the renewal classification", refreshExpiresAt, err)
		}
	}
}

func TestPlanLoginModelsAreNotSharedAcrossModelOverrides(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	now := time.Now()
	pinClaudeNow(t, now)
	previous := claudePlanModels
	t.Cleanup(func() { claudePlanModels = previous })
	asked := 0
	claudePlanModels = func(_ context.Context, _ string, env map[string]string) ([]agentcreds.Model, error) {
		asked++
		return []agentcreds.Model{{ID: env["ANTHROPIC_DEFAULT_OPUS_MODEL"]}}, nil
	}
	for _, step := range []struct {
		opus  string
		asked int
	}{{"claude-opus-5-6", 1}, {"claude-opus-5-6", 1}, {"claude-opus-4-8", 2}} {
		resolved := storedLoginContext(now.Add(time.Hour), true, "")
		resolved.cliOK, resolved.report = true, claudeAuthReport{LoggedIn: new(bool)}
		*resolved.report.LoggedIn = true
		resolved.fingerprint = "same-login"
		resolved.opts.CommandEnv = map[string]string{"ANTHROPIC_DEFAULT_OPUS_MODEL": step.opus}
		models, err := providerModelsFor(context.Background(), resolved)
		if err != nil || len(models) != 1 || models[0].ID != step.opus || asked != step.asked {
			t.Fatalf("%s: models = %v err = %v asked = %d, want %d", step.opus, models, err, asked, step.asked)
		}
	}
}

func TestSignedOutReportIsNotReusedAfterSigningIn(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	pinClaudeNow(t, time.Now())
	dir := storedLoginDir(t)
	env := map[string]string{"CLAUDE_CONFIG_DIR": dir}
	previous := claudeAuthCommand
	t.Cleanup(func() { claudeAuthCommand = previous })
	report := `{"loggedIn":false,"apiProvider":"firstParty"}`
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		return claudeCommandOutput{Stdout: []byte(report)}, nil
	}
	plugin := &Plugin{resolvedBinary: "/fixture/claude"}
	if status, err := plugin.ValidateLaunchAuth(context.Background(), "", env); err != nil || status != ports.AgentAuthStatusUnauthorized {
		t.Fatalf("signed out: status = %q err = %v", status, err)
	}
	report = `{"loggedIn":true,"apiProvider":"firstParty"}`
	writeStoredLogin(t, dir, `{}`, "new-token", time.Now().Add(time.Hour))
	if status, err := plugin.ValidateLaunchAuth(context.Background(), "", env); err != nil || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("after signing in: status = %q err = %v, want authorized", status, err)
	}
}
