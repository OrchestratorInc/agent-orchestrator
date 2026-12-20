package agentaccounts

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agentaccount"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver"
)

func TestDefaultLaunchEnvFollowsNewTaskAccount(t *testing.T) {
	ctx := context.Background()
	store := &memStore{
		accounts: []domain.AgentAccount{
			{ID: "team", Provider: domain.AgentAccountProviderClaude, Home: "/accounts/team", Email: "team@example.com"},
			{ID: "max", Provider: domain.AgentAccountProviderClaude, Home: "/accounts/max", Email: "max@example.com"},
		},
		defaults: map[domain.AgentAccountProvider]string{domain.AgentAccountProviderClaude: "team"},
		bindings: map[domain.SessionID]string{},
	}
	provider := &fakeClaude{signedInAs: map[string]string{"/accounts/team": "team@example.com", "/accounts/max": "max@example.com"}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	assertHome := func(want string) {
		t.Helper()
		env, err := svc.DefaultLaunchEnv(ctx, domain.HarnessClaudeCode)
		if err != nil || env["CLAUDE_CONFIG_DIR"] != want {
			t.Fatalf("discovery home = %q, error = %v; want %q", env["CLAUDE_CONFIG_DIR"], err, want)
		}
		if len(store.bindings) != 0 {
			t.Fatal("discovery bound a session")
		}
	}
	assertHome("/accounts/team")
	if err := svc.SetDefault(ctx, "max"); err != nil {
		t.Fatal(err)
	}
	assertHome("/accounts/max")
	delete(provider.signedInAs, "/accounts/max")
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	assertHome("/accounts/team")
	delete(provider.signedInAs, "/accounts/team")
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DefaultLaunchEnv(ctx, domain.HarnessClaudeCode); !errors.Is(err, ports.ErrAgentAccountDefaultUnusable) {
		t.Fatalf("unusable accounts error = %v", err)
	}
	if env, err := svc.DefaultAccountEnv(ctx, domain.HarnessClaudeCode); err != nil || env["CLAUDE_CONFIG_DIR"] != "/accounts/max" {
		t.Fatalf("signed-out default home = %q, error = %v; want /accounts/max", env["CLAUDE_CONFIG_DIR"], err)
	}
	provider.unshared = true
	if _, err := svc.DefaultAccountEnv(ctx, domain.HarnessClaudeCode); !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("default env without sharing the computer's settings: err = %v", err)
	}
}

// With the default signed out, choosing an account checks a fallback whose
// reading is old through the CLI, which could renew a login about to expire.
// Background work asks DefaultKnownUnusable first, which must not do the same.
func TestDefaultKnownUnusableChecksNoAccount(t *testing.T) {
	ctx := context.Background()
	store := &memStore{
		accounts: []domain.AgentAccount{
			{ID: "team", Provider: domain.AgentAccountProviderClaude, Home: "/accounts/team", Email: "team@example.com"},
			{ID: "max", Provider: domain.AgentAccountProviderClaude, Home: "/accounts/max", Email: "max@example.com"},
		},
		defaults: map[domain.AgentAccountProvider]string{domain.AgentAccountProviderClaude: "team"},
		bindings: map[domain.SessionID]string{},
	}
	provider := &fakeClaude{signedInAs: map[string]string{"/accounts/team": "team@example.com", "/accounts/max": "max@example.com"}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	for _, signedOut := range []bool{false, true} {
		if signedOut {
			delete(provider.signedInAs, "/accounts/team")
		}
		svc.now = time.Now
		if _, err := svc.List(ctx, true); err != nil {
			t.Fatal(err)
		}
		svc.now = func() time.Time { return time.Now().Add(2 * freshFor) }
		provider.checked = nil
		if got := svc.DefaultKnownUnusable(ctx, domain.HarnessClaudeCode); got != signedOut {
			t.Fatalf("default signed out = %v: known unusable = %v", signedOut, got)
		}
		if len(provider.checked) != 0 {
			t.Fatalf("default signed out = %v: checked accounts %v, want none", signedOut, provider.checked)
		}
		if _, err := svc.DefaultLaunchEnv(ctx, domain.HarnessClaudeCode); err != nil {
			t.Fatal(err)
		}
		if checked := len(provider.checked) != 0; checked != signedOut {
			t.Fatalf("default signed out = %v: choosing an account checked %v", signedOut, provider.checked)
		}
	}
	// A custom endpoint sends its own key, so the signed-out default must not hold its listing back.
	svc.SetCustomEndpoint(func(p domain.AgentAccountProvider) bool { return p == domain.AgentAccountProviderClaude })
	if svc.DefaultKnownUnusable(ctx, domain.HarnessClaudeCode) {
		t.Fatal("a signed-out default reads as unusable on a custom endpoint")
	}
}

func TestDefaultLaunchEnvLeavesComputerLoginUnchanged(t *testing.T) {
	svc := New(&memStore{}, []ports.AgentAccountProviderCLI{&fakeClaude{}}, t.TempDir(), nil, nil)
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex, "other"} {
		env, err := svc.DefaultLaunchEnv(context.Background(), harness)
		if err != nil || len(env) != 0 {
			t.Fatalf("computer login env = %v, error = %v", env, err)
		}
	}
}

type fakeCodex struct{ fakeClaude }

func (*fakeCodex) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderCodex }

func TestCustomCodexModelProviderStartsOnSignedOutDefault(t *testing.T) {
	ctx := context.Background()
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	store := &memStore{bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{&fakeCodex{}}, t.TempDir(), nil, nil)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "openai", domain.HarnessCodex, ""); !errors.Is(err, ports.ErrAgentAccountDefaultUnusable) {
		t.Fatalf("signed-out default with the OpenAI provider: %v", err)
	}

	config := "model_provider = \"litellm\"\n[model_providers.litellm]\nenv_key = \"LITELLM_API_KEY\"\n"
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderCodex)
	if err := svc.BindSession(ctx, "litellm", domain.HarnessCodex, ""); err != nil || store.bindings["litellm"] != device {
		t.Fatalf("bind with a custom provider = %q, %v; want %q", store.bindings["litellm"], err, device)
	}
}

func TestCodexLinkedSQLiteHomeRefusesDiscoveryAndSessionLaunch(t *testing.T) {
	device, home := t.TempDir(), t.TempDir()
	t.Setenv("CODEX_HOME", device)
	if err := os.Symlink(device, filepath.Join(home, ".ao-sqlite")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	store := &memStore{
		accounts: []domain.AgentAccount{{ID: "saved", Provider: domain.AgentAccountProviderCodex, Home: home}},
		defaults: map[domain.AgentAccountProvider]string{domain.AgentAccountProviderCodex: "saved"},
		bindings: map[domain.SessionID]string{"s": "saved"},
	}
	svc := New(store, []ports.AgentAccountProviderCLI{&agentaccount.Codex{DeviceHome: device}}, t.TempDir(), nil, nil)
	if env, err := svc.DefaultLaunchEnv(t.Context(), domain.HarnessCodex); !errors.Is(err, ports.ErrCodexSQLiteHome) || env != nil {
		t.Fatalf("discovery returned env %v, error %v", env, err)
	}
	if env, err := svc.SessionLaunchEnv(t.Context(), "s", domain.HarnessCodex); !errors.Is(err, ports.ErrCodexSQLiteHome) || env != nil {
		t.Fatalf("session returned env %v, error %v", env, err)
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, ""} {
		env, err := svc.SessionLaunchEnv(t.Context(), "s", harness)
		if err != nil || env["CODEX_HOME"] != home || env["CODEX_SQLITE_HOME"] != os.DevNull {
			t.Fatalf("harness %q should omit the unsafe store, got %v, %v", harness, env, err)
		}
	}
}

func TestUnsafeCodexStoreAllowsClaudeMoveAndKeepsLoginForLogoutRetry(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "codex", "saved")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".ao-sqlite"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_API_KEY", "device-test-key")
	target := t.TempDir()
	store := &memStore{
		accounts: []domain.AgentAccount{
			{ID: "saved", Provider: domain.AgentAccountProviderCodex, Home: home},
			{ID: "target", Provider: domain.AgentAccountProviderClaude, Home: target},
		},
		bindings: map[domain.SessionID]string{"s": "saved"},
	}
	factory := codexappserver.NewAccountFactoryWithResolver(func(context.Context) (string, error) {
		t.Fatal("attempted to start Codex with an unsafe store")
		return "", nil
	}, "", nil)
	providers := []ports.AgentAccountProviderCLI{&fakeClaude{}, &agentaccount.Codex{Accounts: factory, DeviceHome: t.TempDir()}}
	svc := New(store, providers, root, nil, nil)
	env, err := svc.SessionLaunchEnvWith(t.Context(), "s", domain.HarnessClaudeCode, "target")
	if err != nil || env["CLAUDE_CONFIG_DIR"] != target || env["CODEX_HOME"] != home || env["CODEX_SQLITE_HOME"] != os.DevNull {
		t.Errorf("Claude move lost a bound login or selected unsafe storage: %v", err)
	}
	if key, ok := env["CODEX_API_KEY"]; !ok || key != "" {
		t.Error("nested Codex command could inherit device credentials")
	}
	svc.SetAgentStopper(func(context.Context, string) error {
		t.Error("stopped running agents before refusing removal")
		return nil
	})
	if err := svc.Remove(t.Context(), "saved"); !errors.Is(err, ports.ErrCodexSQLiteHome) {
		t.Errorf("removal after blocked logout returned %v", err)
	}
	if _, err := svc.find(t.Context(), "saved"); err != nil {
		t.Errorf("removed login after blocked logout: %v", err)
	}
	if _, err := os.Stat(home); err != nil {
		t.Errorf("removed account folder after blocked logout: %v", err)
	}
}
