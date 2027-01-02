package harnessendpoint

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

var testNow = time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)

func TestSaveLoadEnvBearer(t *testing.T) {
	store := NewStore(t.TempDir())
	status, err := store.Save(t.Context(), "claude-code", Input{BaseURL: " https://gateway.example.com/ ", APIKey: "sk-test", Model: "glm-4.6"}, testNow)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if !status.Configured || !status.HasAPIKey || status.BaseURL != "https://gateway.example.com" || status.AuthStyle != AuthBearer || status.Model != "glm-4.6" {
		t.Fatalf("status = %+v", status)
	}
	env, err := store.Env("claude-code")
	if err != nil {
		t.Fatalf("Env: %v", err)
	}
	want := map[string]string{
		"ANTHROPIC_BASE_URL":      "https://gateway.example.com",
		"ANTHROPIC_AUTH_TOKEN":    "sk-test",
		"ANTHROPIC_API_KEY":       "",
		"ANTHROPIC_MODEL":         "glm-4.6",
		"CLAUDE_CODE_OAUTH_TOKEN": "",
		"CLAUDE_CODE_USE_BEDROCK": "",
		"CLAUDE_CODE_USE_VERTEX":  "",
		"CLAUDE_CODE_USE_FOUNDRY": "",
	}
	if len(env) != len(want) {
		t.Fatalf("env = %v, want %v", env, want)
	}
	for key, value := range want {
		if got, ok := env[key]; !ok || got != value {
			t.Fatalf("env[%s] = %q (present=%v), want %q", key, got, ok, value)
		}
	}
}

func TestEnvAPIKeyStyleBlanksBearer(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://api.example.com", AuthStyle: AuthAPIKey, APIKey: "sk-x"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	env, err := store.Env("claude-code")
	if err != nil {
		t.Fatalf("Env: %v", err)
	}
	if env["ANTHROPIC_API_KEY"] != "sk-x" || env["ANTHROPIC_AUTH_TOKEN"] != "" {
		t.Fatalf("env = %v", env)
	}
	if _, ok := env["ANTHROPIC_MODEL"]; ok {
		t.Fatalf("model must not be set when not configured: %v", env)
	}
}

func TestEnvUnconfiguredAndUnsupported(t *testing.T) {
	store := NewStore(t.TempDir())
	for _, agent := range []string{"claude-code", "not-a-harness"} {
		env, err := store.Env(agent)
		if err != nil || env != nil {
			t.Fatalf("Env(%s) = %v, %v", agent, env, err)
		}
	}
	var nilStore *Store
	if env, err := nilStore.Env("claude-code"); err != nil || env != nil {
		t.Fatalf("nil store Env = %v, %v", env, err)
	}
}

func TestForDataDir(t *testing.T) {
	dataDir := t.TempDir()
	if _, err := ForDataDir(dataDir).Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "k"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "harness-endpoints", "claude-code", "endpoint.json")); err != nil {
		t.Fatalf("endpoint not stored under the data dir: %v", err)
	}
	if configured, err := ForDataDir("").Configured("claude-code"); err != nil || configured {
		t.Fatalf("empty data dir must disable the store: %v, %v", configured, err)
	}
}

func TestEndpointStorageUsesRegisteredAgentID(t *testing.T) {
	const alias = "fixture-agent"
	specs[alias] = specs["codex"]
	t.Cleanup(func() { delete(specs, alias) })
	store := ForDataDir(t.TempDir())
	in := Input{BaseURL: "https://gateway.example.com", APIKey: "fixture-key"}
	if _, err := store.Save(t.Context(), alias, in, testNow); err != nil {
		t.Fatal(err)
	}
	if cfg, found, err := store.Load(t.Context(), "codex"); err != nil || !found || cfg.APIKey != in.APIKey {
		t.Fatal("the registered harness must own the endpoint and its key")
	}
	if err := store.Delete(t.Context(), "codex"); err != nil {
		t.Fatal(err)
	}
	if _, found, err := store.Load(t.Context(), alias); err != nil || found {
		t.Fatal("removal left a separate endpoint under the lookup name")
	}
}

func TestSaveKeepsStoredKeyWhenOmitted(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "sk-keep"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	// A new path on the same host keeps the key.
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com/anthropic"}, testNow); err != nil {
		t.Fatalf("Save without key: %v", err)
	}
	cfg, found, err := store.Load(t.Context(), "claude-code")
	if err != nil || !found || cfg.APIKey != "sk-keep" || cfg.BaseURL != "https://a.example.com/anthropic" {
		t.Fatalf("Load = %+v, %v, %v", cfg, found, err)
	}
}

// A key saved for one host is never moved to another scheme, host or port
// unless the user enters it again.
func TestSaveNeedsTheKeyAgainForANewOrigin(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "sk-keep"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	for _, baseURL := range []string{"https://b.example.com", "https://a.example.com:8443", "http://localhost:4000"} {
		_, err := store.Save(t.Context(), "claude-code", Input{BaseURL: baseURL}, testNow)
		var validation *ValidationError
		if !errors.As(err, &validation) || !strings.Contains(validation.Message, "API key again") {
			t.Fatalf("Save(%s) without key: err = %v, want the key asked again", baseURL, err)
		}
		if _, _, err := store.ProbeTarget(t.Context(), "claude-code", Input{BaseURL: baseURL}); !errors.As(err, &validation) {
			t.Fatalf("ProbeTarget(%s) without key: err = %v, want no target for the saved key", baseURL, err)
		}
	}
	if cfg, _, _ := store.Load(t.Context(), "claude-code"); cfg.BaseURL != "https://a.example.com" {
		t.Fatalf("saved URL = %q, want the refused saves to change nothing", cfg.BaseURL)
	}
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://b.example.com", APIKey: "sk-b"}, testNow); err != nil {
		t.Fatalf("Save with a new key: %v", err)
	}
}

func TestSaveWaitsForWriterInAnotherStore(t *testing.T) {
	root := t.TempDir()
	path, err := NewStore(root).path("claude-code")
	if err != nil {
		t.Fatalf("path: %v", err)
	}
	// Each request builds its own Store; a writer holding the file's lock in
	// one must block a key-keeping save made through another.
	unlock, err := lockPath(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, _, err := NewStore(root).Status(ctx, "claude-code"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("status did not respect its deadline while waiting for the writer")
	}
	done := make(chan error, 1)
	go func() {
		_, err := NewStore(root).Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "sk-new"}, testNow)
		done <- err
	}()
	select {
	case err := <-done:
		unlock()
		t.Fatalf("Save finished while another store held the lock: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatalf("Save after unlock: %v", err)
	}
}

func TestSaveValidation(t *testing.T) {
	cases := map[string]Input{
		"missing key":      {BaseURL: "https://a.example.com"},
		"missing url":      {APIKey: "k"},
		"relative url":     {BaseURL: "gateway.example.com", APIKey: "k"},
		"bad scheme":       {BaseURL: "ftp://a.example.com", APIKey: "k"},
		"remote http":      {BaseURL: "http://gateway.example.com", APIKey: "k"},
		"userinfo in url":  {BaseURL: "https://user:pw@a.example.com", APIKey: "k"},
		"newline in key":   {BaseURL: "https://a.example.com", APIKey: "k\nX=1"},
		"unknown style":    {BaseURL: "https://a.example.com", APIKey: "k", AuthStyle: "basic"},
		"space in model":   {BaseURL: "https://a.example.com", APIKey: "k", Model: "a b"},
		"newline in model": {BaseURL: "https://a.example.com", APIKey: "k", Model: "a\nb"},
		// Claude Code adds /v1 to every request itself.
		"version suffix":       {BaseURL: "https://a.example.com/v1", APIKey: "k"},
		"version suffix slash": {BaseURL: "https://a.example.com/anthropic/v1/", APIKey: "k"},
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := NewStore(t.TempDir()).Save(t.Context(), "claude-code", in, testNow)
			var validation *ValidationError
			if !errors.As(err, &validation) {
				t.Fatalf("err = %v, want ValidationError", err)
			}
		})
	}
}

func TestSaveAllowsLoopbackHTTP(t *testing.T) {
	for _, baseURL := range []string{"http://localhost:4000", "http://127.0.0.1:8080/proxy", "http://[::1]:9000"} {
		store := NewStore(t.TempDir())
		if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: baseURL, APIKey: "k"}, testNow); err != nil {
			t.Fatalf("Save(%s): %v", baseURL, err)
		}
		if env, err := store.Env("claude-code"); err != nil || env["ANTHROPIC_BASE_URL"] == "" {
			t.Fatalf("Env(%s) = %v, %v", baseURL, env, err)
		}
	}
}

func TestEnvRefusesStoredCleartextRemoteURL(t *testing.T) {
	store := NewStore(t.TempDir())
	path, err := store.path("claude-code")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"baseUrl":"http://gateway.example.com","authStyle":"bearer","apiKey":"k"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if env, err := store.Env("claude-code"); err == nil || env != nil {
		t.Fatalf("Env = %v, %v; want the cleartext URL refused", env, err)
	}
}

func TestEnvRejectsIncompleteSavedEndpoint(t *testing.T) {
	store := NewStore(t.TempDir())
	path, err := store.path("codex")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"baseUrl":"https://gateway.example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if env, err := store.Env("codex"); err == nil || env != nil {
		t.Fatalf("incomplete endpoint must fail instead of allowing a native launch, got env=%t, err=%v", env != nil, err)
	}
}

func TestSaveReplacesCorruptConfigOnlyWithNewKey(t *testing.T) {
	store := NewStore(t.TempDir())
	path, err := store.path("claude-code")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com"}, testNow); err == nil {
		t.Fatal("an update keeping the key must fail while the stored config is unreadable")
	}
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "sk-new"}, testNow); err != nil {
		t.Fatalf("complete replacement: %v", err)
	}
	if cfg, found, err := store.Load(t.Context(), "claude-code"); err != nil || !found || cfg.APIKey != "sk-new" {
		t.Fatalf("Load = %+v, %v, %v", cfg, found, err)
	}
}

func TestSaveUnsupportedHarness(t *testing.T) {
	_, err := NewStore(t.TempDir()).Save(t.Context(), "aider", Input{BaseURL: "https://a.example.com", APIKey: "k"}, testNow)
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("err = %v, want ErrUnsupported", err)
	}
}

func TestSaveWritesOwnerOnlyFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	root := t.TempDir()
	if _, err := NewStore(root).Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "k"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	info, err := os.Stat(filepath.Join(root, "claude-code", "endpoint.json"))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("perm = %o, want 600", perm)
	}
}

func TestDeleteAndStatus(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://a.example.com", APIKey: "k"}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if err := store.Delete(t.Context(), "claude-code"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if err := store.Delete(t.Context(), "claude-code"); err != nil {
		t.Fatalf("second Delete: %v", err)
	}
	status, ok, err := store.Status(t.Context(), "claude-code")
	if err != nil || !ok || status.Configured || status.HasAPIKey {
		t.Fatalf("Status = %+v, %v, %v", status, ok, err)
	}
	if len(status.AuthStyles) != 2 || status.DefaultAuthStyle != AuthBearer || !status.SupportsModel {
		t.Fatalf("spec status = %+v", status)
	}
	if _, ok, _ := store.Status(t.Context(), "aider"); ok {
		t.Fatal("codex must report unsupported until it has a spec")
	}
}

// Codex takes its endpoint from launch overrides, so the store hands the
// adapter AO-owned variables and blanks Codex's own sign-in credentials.
func TestCodexEnvUsesAOVariablesAndClearsCodexCredentials(t *testing.T) {
	store := NewStore(t.TempDir())
	status, err := store.Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com/v1", APIKey: "sk-codex", Model: "gpt-oss-120b"}, testNow)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if len(status.AuthStyles) != 1 || status.AuthStyles[0] != AuthBearer || !status.SupportsModel {
		t.Fatalf("codex status = %+v, want bearer only with a model", status)
	}
	env, err := store.Env("codex")
	if err != nil {
		t.Fatalf("Env: %v", err)
	}
	want := map[string]string{
		CodexBaseURLEnv:      "https://gateway.example.com/v1",
		CodexAPIKeyEnv:       "sk-codex",
		CodexModelEnv:        "gpt-oss-120b",
		"OPENAI_API_KEY":     "",
		"CODEX_API_KEY":      "",
		"CODEX_ACCESS_TOKEN": "",
	}
	if len(env) != len(want) {
		t.Fatalf("env = %v, want %v", env, want)
	}
	for key, value := range want {
		if got, ok := env[key]; !ok || got != value {
			t.Fatalf("env[%s] = %q (present=%v), want %q", key, got, ok, value)
		}
	}
	if _, err := store.Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com", APIKey: "k", AuthStyle: AuthAPIKey}, testNow); err == nil {
		t.Fatal("codex accepts only the bearer style")
	}
}

func TestProjectEnvKeepsKeyWithItsOrigin(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com/anthropic", APIKey: "sk-endpoint"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		project map[string]string
		insens  bool
		applied bool
		wantErr bool
	}{
		"no project env":            {project: nil, applied: true},
		"unrelated project keys":    {project: map[string]string{"ANTHROPIC_MODEL": "m"}, applied: true},
		"same origin other path":    {project: map[string]string{"ANTHROPIC_BASE_URL": "https://GATEWAY.example.com:443/v2"}, applied: true},
		"other origin, url only":    {project: map[string]string{"ANTHROPIC_BASE_URL": "https://other.example.net"}, wantErr: true},
		"other port, url only":      {project: map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com:8443"}, wantErr: true},
		"blanked url, no key":       {project: map[string]string{"ANTHROPIC_BASE_URL": ""}, wantErr: true},
		"other origin, project key": {project: map[string]string{"ANTHROPIC_BASE_URL": "https://other.example.net", "ANTHROPIC_API_KEY": "sk-project"}},
		"other origin, windows key": {project: map[string]string{"anthropic_base_url": "https://other.example.net", "Anthropic_Auth_Token": "sk-project"}, insens: true},
	} {
		t.Run(name, func(t *testing.T) {
			env, err := store.ProjectEnv("claude-code", tc.project, tc.insens)
			if tc.wantErr != errors.Is(err, ErrIncompleteOverride) {
				t.Fatalf("err = %v, want incomplete override %v", err, tc.wantErr)
			}
			if got := env["ANTHROPIC_AUTH_TOKEN"] == "sk-endpoint"; got != tc.applied {
				t.Fatalf("saved endpoint applied = %v, want %v (env %v)", got, tc.applied, env)
			}
		})
	}
	if env, err := store.ProjectEnv("goose", map[string]string{"ANTHROPIC_BASE_URL": "https://x.example"}, false); env != nil || err != nil {
		t.Fatalf("unsupported harness: %v %v", env, err)
	}
}

// A complete override on another origin replaces the saved endpoint with the
// project's gateway and key, blanking the other key variable and competing
// credentials so a bound account's cannot ride along.
func TestProjectEnvReturnsCompleteProjectOverride(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", APIKey: "sk-endpoint", Model: "saved-model"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	env, err := store.ProjectEnv("claude-code", map[string]string{
		"ANTHROPIC_BASE_URL": "https://other.example.net",
		"ANTHROPIC_API_KEY":  "sk-project",
		"ANTHROPIC_MODEL":    "project-model",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"ANTHROPIC_BASE_URL":      "https://other.example.net",
		"ANTHROPIC_API_KEY":       "sk-project",
		"ANTHROPIC_AUTH_TOKEN":    "",
		"ANTHROPIC_MODEL":         "project-model",
		"CLAUDE_CODE_OAUTH_TOKEN": "",
		"CLAUDE_CODE_USE_BEDROCK": "",
		"CLAUDE_CODE_USE_VERTEX":  "",
		"CLAUDE_CODE_USE_FOUNDRY": "",
	}
	if len(env) != len(want) {
		t.Fatalf("env has %d entries, want %d: %v", len(env), len(want), keysOf(env))
	}
	for key, value := range want {
		if got, ok := env[key]; !ok || got != value {
			t.Fatalf("env[%s] = %q (set=%v), want %q", key, got, ok, value)
		}
	}
}

func keysOf(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for key := range env {
		keys = append(keys, key)
	}
	return keys
}

// The version check follows the harness's own request paths: Claude Code adds
// /v1 itself, so only a base URL ending with exactly /v1 is refused.
func TestSaveChecksTheVersionSegmentPerHarness(t *testing.T) {
	store := NewStore(t.TempDir())
	for _, baseURL := range []string{"https://gateway.example.com/anthropic", "https://gateway.example.com/v1beta", "https://gateway.example.com/v1/anthropic"} {
		if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: baseURL, APIKey: "k"}, testNow); err != nil {
			t.Fatalf("claude-code %s: %v", baseURL, err)
		}
	}
	_, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com/v1", APIKey: "k"}, testNow)
	var validation *ValidationError
	if !errors.As(err, &validation) || !strings.Contains(validation.Message, "Remove /v1") {
		t.Fatalf("claude-code with /v1: err = %v, want a message naming /v1", err)
	}
}

// Codex requests start right under its base URL, so the version stays in it.
func TestSaveKeepsTheVersionInACodexBaseURL(t *testing.T) {
	if _, err := NewStore(t.TempDir()).Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com/v1", APIKey: "k"}, testNow); err != nil {
		t.Fatalf("codex with /v1: %v", err)
	}
}

// On Windows two spellings of one variable are one variable, and the process
// could receive either. ProjectEnv refuses a conflicting pair rather than
// validating one URL while the launch runs with the other.
func TestProjectEnvRefusesConflictingCaseVariants(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", APIKey: "sk-endpoint"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	conflicting := map[string]string{
		"ANTHROPIC_BASE_URL": "https://gateway.example.com",
		"anthropic_base_url": "https://other.example.net",
	}
	if _, err := store.ProjectEnv("claude-code", conflicting, true); !errors.Is(err, ErrIncompleteOverride) || !strings.Contains(err.Error(), "letter case") {
		t.Fatalf("conflicting spellings: err = %v, want the launch stopped", err)
	}
	// Off Windows they are two variables and only the exact one counts.
	env, err := store.ProjectEnv("claude-code", conflicting, false)
	if err != nil || env["ANTHROPIC_BASE_URL"] != "https://gateway.example.com" || env["ANTHROPIC_AUTH_TOKEN"] != "sk-endpoint" {
		t.Fatalf("case-sensitive: env = %v, err = %v", env, err)
	}
	same := map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com/v2", "Anthropic_Base_Url": "https://gateway.example.com/v2"}
	if env, err := store.ProjectEnv("claude-code", same, true); err != nil || env["ANTHROPIC_BASE_URL"] != "https://gateway.example.com/v2" {
		t.Fatalf("identical spellings: env = %v, err = %v", env, err)
	}
}

// The resolved environment is complete: the project's endpoint values are
// folded in, and the variables the endpoint clears stay blank even when the
// project sets them.
func TestProjectEnvKeepsClearedVariablesBlank(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", APIKey: "sk-endpoint"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	env, err := store.ProjectEnv("claude-code", map[string]string{
		"CLAUDE_CODE_USE_BEDROCK": "1",
		"CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat-project",
		"ANTHROPIC_MODEL":         "project-model",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if env["CLAUDE_CODE_USE_BEDROCK"] != "" || env["CLAUDE_CODE_OAUTH_TOKEN"] != "" || env["ANTHROPIC_MODEL"] != "project-model" || env["ANTHROPIC_AUTH_TOKEN"] != "sk-endpoint" {
		t.Fatalf("env = %v, want cleared variables blank and the project model kept", env)
	}
}

// Model IDs added for an endpoint that lists none are saved trimmed, in order
// and without duplicates, reach discovery and launches in their own variable,
// survive saves that leave them out while the base URL stays, and are cleared
// by an empty list or a new base URL.
func TestSaveKeepsTheAddedModelsOfAnEndpoint(t *testing.T) {
	store := NewStore(t.TempDir())
	status, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", APIKey: "sk-test", Model: "m-1", Models: []string{" m-2 ", "m-3", "m-2", ""}}, testNow)
	if err != nil || !slices.Equal(status.Models, []string{"m-2", "m-3"}) {
		t.Fatalf("Save = %+v, %v; want the added models trimmed and de-duplicated", status, err)
	}
	env, err := store.Env("claude-code")
	if err != nil || env[ClaudeModelListEnv] != "m-2,m-3" {
		t.Fatalf("Env = %v, %v; want the added models in %s", env, err, ClaudeModelListEnv)
	}
	spec, _ := Lookup("claude-code")
	if got := spec.ModelList(env); !slices.Equal(got, []string{"m-1", "m-2", "m-3"}) {
		t.Fatalf("ModelList = %v, want the default first, then the added models", got)
	}

	// A new default that leaves the list out keeps it.
	if status, err = store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", Model: "m-3"}, testNow); err != nil || !slices.Equal(status.Models, []string{"m-2", "m-3"}) {
		t.Fatalf("default change = %+v, %v; want the list kept", status, err)
	}
	if got := spec.ModelList(map[string]string{"ANTHROPIC_MODEL": "m-3", ClaudeModelListEnv: "m-2,m-3"}); !slices.Equal(got, []string{"m-3", "m-2"}) {
		t.Fatalf("ModelList = %v, want the default once, first", got)
	}

	// An empty list clears it.
	if status, err = store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", Models: []string{}}, testNow); err != nil || len(status.Models) != 0 {
		t.Fatalf("empty list = %+v, %v; want the list cleared", status, err)
	}
	if env, _ := store.Env("claude-code"); env[ClaudeModelListEnv] != "" {
		t.Fatalf("Env = %v, want no added models", env)
	}

	// A new base URL names another endpoint, whose models these are not.
	if _, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", Models: []string{"m-2"}}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if status, err = store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com/other", Model: "x"}, testNow); err != nil || len(status.Models) != 0 {
		t.Fatalf("new base URL = %+v, %v; want the list dropped", status, err)
	}
}

func TestSaveValidatesTheAddedModels(t *testing.T) {
	store := NewStore(t.TempDir())
	tooMany := make([]string, MaxModels+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("m-%d", i)
	}
	for _, models := range [][]string{{"two words"}, {"a,b"}, {"line\nbreak"}, {"vertical\vtab"}, {strings.Repeat("m", 257)}, tooMany, {"gateway-model", "opus"}, {"Sonnet"}} {
		_, err := store.Save(t.Context(), "claude-code", Input{BaseURL: "https://gateway.example.com", APIKey: "sk-test", Models: models}, testNow)
		var validation *ValidationError
		if !errors.As(err, &validation) {
			t.Fatalf("models %q: err = %v, want a validation error", models, err)
		}
	}
}

// A project gateway on another origin gets neither the saved default nor the
// added models: they name models of the saved endpoint.
func TestProjectEnvDropsTheAddedModelsForAnotherOrigin(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com/v1", APIKey: "sk-test", Model: "m-1", Models: []string{"m-2"}}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	env, err := store.ProjectEnv("codex", map[string]string{CodexBaseURLEnv: "https://other.example.com/v1", CodexAPIKeyEnv: "sk-other"}, false)
	if err != nil {
		t.Fatalf("ProjectEnv: %v", err)
	}
	if _, ok := env[CodexModelListEnv]; ok {
		t.Fatalf("env = %v, want no added models for another origin", env)
	}
	if env, err = store.ProjectEnv("codex", nil, false); err != nil || env[CodexModelListEnv] != "m-2" {
		t.Fatalf("ProjectEnv = %v, %v; want the added models on the saved endpoint", env, err)
	}
}

// A Claude alias names Claude Code's own model, never the endpoint's, so the
// endpoint's list leaves it out even when it is the saved default.
func TestModelListLeavesOutTheHarnessAliases(t *testing.T) {
	spec, _ := Lookup("claude-code")
	got := spec.ModelList(map[string]string{spec.ModelEnv: "opus", spec.ModelListEnv: "gateway-model,HAIKU,other"})
	if want := []string{"gateway-model", "other"}; !slices.Equal(got, want) {
		t.Fatalf("ModelList = %v, want %v", got, want)
	}
}

// Another path on the saved host keeps the key but not the added models,
// which name models of the saved base URL.
func TestProjectEnvDropsTheAddedModelsForAnotherPath(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, err := store.Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com/tenant-a/v1", APIKey: "sk-test", Models: []string{"tenant-a-only"}}, testNow); err != nil {
		t.Fatalf("Save: %v", err)
	}
	env, err := store.ProjectEnv("codex", map[string]string{CodexBaseURLEnv: "https://gateway.example.com/tenant-b/v1"}, false)
	if err != nil {
		t.Fatalf("ProjectEnv: %v", err)
	}
	if _, ok := env[CodexModelListEnv]; ok || env[CodexAPIKeyEnv] != "sk-test" {
		t.Fatalf("env = %v, want the saved key and no added models for another path", env)
	}
	if env, err = store.ProjectEnv("codex", map[string]string{CodexBaseURLEnv: "https://gateway.example.com/tenant-a/v1/"}, false); err != nil || env[CodexModelListEnv] != "tenant-a-only" {
		t.Fatalf("ProjectEnv = %v, %v; want the added models on the saved base URL", env, err)
	}
}

func TestMain(m *testing.M) {
	keyring.MockInit()
	if len(os.Args) == 3 && os.Args[1] == helperArg && os.Args[2] == "block" {
		time.Sleep(time.Minute)
		os.Exit(1)
	}
	if code, handled := KeyringHelper(); handled {
		os.Exit(code)
	}
	runKeyring = func(ctx context.Context, op, account, value string) (string, error) {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		return keyringOperation(op, account, value)
	}
	os.Exit(m.Run())
}

func TestProtectedKeyLifecycle(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	path, _ := store.path("codex")
	in := Input{BaseURL: "https://gateway.example.com", APIKey: "fixture-first", Model: "chosen"}
	check := func(want string) Config {
		t.Helper()
		cfg, found, err := NewStore(root).Load(t.Context(), "codex")
		if err != nil || !found || cfg.APIKey != want || cfg.Model != "chosen" {
			t.Fatal("credential or settings did not survive a fresh store")
		}
		data, err := os.ReadFile(path)
		if err != nil || strings.Contains(string(data), "fixture-") || strings.Contains(string(data), "apiKey") {
			t.Fatal("expected metadata only")
		}
		return cfg
	}
	status, err := store.Save(t.Context(), "codex", in, testNow)
	if err != nil || status.KeyStorage != Protected {
		t.Fatal("new endpoints should use the credential store")
	}
	first := check(in.APIKey)
	data, err := json.Marshal(status)
	if err != nil || strings.Contains(string(data), first.KeyID) || strings.Contains(string(data), in.APIKey) {
		t.Fatal("status disclosed credential data")
	}
	in.APIKey, in.Model = "fixture-second", ""
	if _, err := store.Save(t.Context(), "codex", in, testNow); err != nil {
		t.Fatal(err)
	}
	second := check(in.APIKey)
	if _, err := keyring.Get(service, first.account(path)); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("rotation left the old credential")
	}
	in.APIKey, in.KeyStorage = "", Memory
	if _, err := store.Save(t.Context(), "codex", in, testNow); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(service, second.account(path)); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("switch to memory left a protected copy")
	}
	in.KeyStorage = ""
	if status, err := store.Save(t.Context(), "codex", in, testNow); err != nil || status.KeyStorage != Memory {
		t.Fatal("an edit changed the storage choice")
	}
	current := check("fixture-second")
	memoryKeys.Delete(current.account(path))
	status, _, err = store.Status(t.Context(), "codex")
	if err == nil || status.ErrorReason != "memory-key-missing" || status.HasAPIKey || status.KeyStorage != Memory || status.Model != "chosen" {
		t.Fatal("missing memory key must require re-entry and keep the settings")
	}
	if env, err := store.Env("codex"); err == nil || env != nil {
		t.Fatal("launch must stop when the memory key expires")
	}
}

func TestLegacyKeyMigrationWithUnavailableStore(t *testing.T) {
	store := NewStore(t.TempDir())
	path, _ := store.path("claude-code")
	const original = `{"baseUrl":"https://gateway.example.com","apiKey":"fixture-old","authStyle":"api-key","model":"chosen","models":["added"]}`
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	keyring.MockInitWithError(errors.New("private backend error"))
	defer keyring.MockInit()
	if env, err := store.Env("claude-code"); err == nil || env != nil {
		t.Fatal("legacy keys may only be used to migrate")
	}
	in := Input{BaseURL: "https://gateway.example.com"}
	if _, _, err := store.ProbeTarget(t.Context(), "claude-code", in); err == nil {
		t.Fatal("a legacy key needs a storage choice before probing")
	}
	in.KeyStorage = Protected
	if _, err := store.Save(t.Context(), "claude-code", in, testNow); !errors.Is(err, ErrProtectedStore) || strings.Contains(err.Error(), "private") {
		t.Fatal("expected a safe storage error")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != original {
		t.Fatal("failed migration must leave the original intact")
	}
	in.KeyStorage = Memory
	status, err := store.Save(t.Context(), "claude-code", in, testNow)
	if err != nil || status.Model != "chosen" || !slices.Equal(status.Models, []string{"added"}) || status.AuthStyle != AuthAPIKey {
		t.Fatal("migration lost settings")
	}
	if data, err := os.ReadFile(path); err != nil || strings.Contains(string(data), "fixture-old") {
		t.Fatal("migration did not remove the old key")
	}
	in.KeyStorage = Protected
	if _, err := store.Save(t.Context(), "claude-code", in, testNow); !errors.Is(err, ErrProtectedStore) {
		t.Fatal("failed switch to protected storage was not reported")
	}
	if env, err := store.Env("claude-code"); err != nil || env["ANTHROPIC_API_KEY"] != "fixture-old" {
		t.Fatal("memory mode needs to work without the credential store")
	}
}

func TestInterruptedCredentialChangeKeepsCommittedKey(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	path, _ := store.path("codex")
	if _, err := store.Save(t.Context(), "codex", Input{BaseURL: "https://gateway.example.com", APIKey: "fixture-old"}, testNow); err != nil {
		t.Fatal(err)
	}
	old, _, err := store.Load(t.Context(), "codex")
	if err != nil {
		t.Fatal(err)
	}
	next := old
	next.KeyID = "7e691746-4137-4a46-937b-6e16b1804426"
	next.APIKey = "fixture-next"
	for _, committed := range []bool{false, true} {
		if err := beginChange(path, old, next); err != nil {
			t.Fatal(err)
		}
		if data, err := os.ReadFile(path + ".pending"); err != nil || strings.Contains(string(data), "fixture-") {
			t.Fatal("expected only credential references during a change")
		}
		if err := keyring.Set(service, next.account(path), next.APIKey); err != nil {
			t.Fatal(err)
		}
		keep, discard := old, next
		if committed {
			if err := next.writeMetadata(path); err != nil {
				t.Fatal(err)
			}
			keep, discard = next, old
		}
		got, found, err := NewStore(root).Load(t.Context(), "codex")
		if err != nil || !found || got.APIKey != keep.APIKey {
			t.Fatal("interrupted rotation lost the committed key")
		}
		if _, err := keyring.Get(service, discard.account(path)); !errors.Is(err, keyring.ErrNotFound) {
			t.Fatal("interrupted rotation left a stale credential")
		}
	}
}

func TestNativeKeyringStopsOnDeadline(t *testing.T) {
	started := time.Now()
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	if _, err := nativeKeyring(ctx, "block", strings.Repeat("a", accountLength), ""); !errors.Is(err, context.DeadlineExceeded) || time.Since(started) > 3*time.Second {
		t.Fatal("blocked credential helper did not stop on deadline")
	}
	if _, err := nativeKeyring(t.Context(), "get", strings.Repeat("a", accountLength), ""); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("expected a fresh mock helper after cancellation")
	}
}

func TestFailedProtectedWriteKeepsCleanupUntilConfirmed(t *testing.T) {
	for _, cancelWrite := range []bool{false, true} {
		t.Run(fmt.Sprintf("cancel=%t", cancelWrite), func(t *testing.T) {
			store := NewStore(t.TempDir())
			path, _ := store.path("codex")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			in := Input{KeyStorage: Memory, BaseURL: "https://gateway.example.com", APIKey: "fixture-first"}
			if _, err := store.Save(ctx, "codex", in, testNow); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			mock := runKeyring
			defer func() { runKeyring = mock }()
			var candidate string
			runKeyring = func(ctx context.Context, op, account, value string) (string, error) {
				if op == "delete" {
					return "", nil
				}
				result, err := mock(ctx, op, account, value)
				if op == "set" {
					candidate = account
					if cancelWrite {
						cancel()
						return "", ctx.Err()
					}
					return "", errors.New("private fixture error")
				}
				return result, err
			}
			in.KeyStorage = Protected
			if _, err := store.Save(ctx, "codex", in, testNow); !errors.Is(err, ErrProtectedStore) || strings.Contains(err.Error(), "private") || (cancelWrite && !errors.Is(err, context.Canceled)) {
				t.Fatal("failed write did not return a safe error")
			}
			if after, err := os.ReadFile(path); err != nil || string(after) != string(before) {
				t.Fatal("failed write replaced settings")
			}
			if status, _, err := store.Status(t.Context(), "codex"); !errors.Is(err, ErrProtectedStore) || status.KeyStorage != Memory || status.ErrorReason != "protected-cleanup" || status.HasAPIKey {
				t.Fatal("unconfirmed deletion needs protected cleanup before memory access")
			}
			if _, err := os.Stat(path + ".pending"); err != nil {
				t.Fatal("lost cleanup record")
			}
			runKeyring = mock
			cfg, _, err := store.Load(t.Context(), "codex")
			if err != nil || cfg.APIKey != in.APIKey || candidate == "" {
				t.Fatal("failed to restore memory endpoint")
			}
			if _, err := keyring.Get(service, candidate); !errors.Is(err, keyring.ErrNotFound) {
				t.Fatal("candidate survived recovery")
			}
			if _, err := os.Stat(path + ".pending"); !os.IsNotExist(err) {
				t.Fatal("unexpected pending cleanup")
			}
			if err := store.Delete(t.Context(), "codex"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestUnconfirmedProtectedDeletion(t *testing.T) {
	store := NewStore(t.TempDir())
	ctx := t.Context()
	in := Input{BaseURL: "https://gateway.example.com", APIKey: "fixture-only"}
	if _, err := store.Save(ctx, "codex", in, testNow); err != nil {
		t.Fatal(err)
	}
	mock := runKeyring
	defer func() { runKeyring = mock }()
	runKeyring = func(ctx context.Context, op, account, value string) (string, error) {
		if op == "delete" {
			return "", nil
		}
		return mock(ctx, op, account, value)
	}
	in.KeyStorage = Memory
	if _, err := store.Save(ctx, "codex", in, testNow); !errors.Is(err, ErrProtectedStore) || errors.Is(err, ErrChangeCommitted) {
		t.Fatal("switch succeeded with protected copy still present")
	}
	if err := store.Delete(ctx, "codex"); !errors.Is(err, ErrProtectedStore) || errors.Is(err, ErrChangeCommitted) {
		t.Fatal("removal succeeded with protected copy still present")
	}
	if cfg, _, err := store.Load(ctx, "codex"); err != nil || cfg.KeyStorage != Protected || cfg.APIKey != in.APIKey {
		t.Fatal("expected protected settings after rollback")
	}
	deleted := false
	runKeyring = func(ctx context.Context, op, account, value string) (string, error) {
		if op == "get" && deleted {
			return "", ErrProtectedStore
		}
		if op == "delete" {
			deleted = true
		}
		return mock(ctx, op, account, value)
	}
	if _, err := store.Save(ctx, "codex", in, testNow); !errors.Is(err, ErrProtectedStore) || !errors.Is(err, ErrChangeCommitted) {
		t.Fatal("switch did not report a committed change awaiting verification")
	}
	runKeyring = mock
	if cfg, _, err := store.Load(ctx, "codex"); err != nil || cfg.KeyStorage != Memory || cfg.APIKey != in.APIKey {
		t.Fatal("inconclusive verification lost the surviving key")
	}
	in.KeyStorage = Protected
	if _, err := store.Save(ctx, "codex", in, testNow); err != nil {
		t.Fatal(err)
	}
	runKeyring = func(ctx context.Context, op, account, value string) (string, error) {
		if op == "get" {
			return "", ErrProtectedStore
		}
		return mock(ctx, op, account, value)
	}
	if err := store.Delete(ctx, "codex"); !errors.Is(err, ErrProtectedStore) || !errors.Is(err, ErrChangeCommitted) {
		t.Fatal("deletion did not report a committed change awaiting verification")
	}
	runKeyring = mock
	if _, found, err := store.Load(ctx, "codex"); err != nil || found {
		t.Fatal("cleanup restored a deleted endpoint")
	}
}

func TestInvalidSettingsRetainPendingCredentialsUntilExplicitCleanup(t *testing.T) {
	for _, action := range []string{Memory, Protected, "delete"} {
		t.Run(action, func(t *testing.T) {
			ctx := t.Context()
			store := NewStore(t.TempDir())
			path, _ := store.path("codex")
			in := Input{KeyStorage: Protected, BaseURL: "https://gateway.example.com", APIKey: "fixture-original"}
			if _, err := store.Save(ctx, "codex", in, testNow); err != nil {
				t.Fatal(err)
			}
			old, _, err := store.Load(ctx, "codex")
			if err != nil {
				t.Fatal(err)
			}
			if err := beginChange(path, old, Config{}); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, err := store.Status(ctx, "codex"); !errors.Is(err, errInvalidConfig) {
				t.Fatal("expected invalid settings")
			}
			in.APIKey = "fixture-replacement"
			if _, ok, err := store.ProbeTarget(ctx, "codex", in); err != nil || !ok {
				t.Fatal("explicit replacement could not be probed")
			}
			if _, err := keyring.Get(service, old.account(path)); err != nil {
				t.Fatal("read removed an unidentifiable credential")
			}
			change := func() error {
				if action == "delete" {
					return store.Delete(ctx, "codex")
				}
				in.KeyStorage = action
				_, err := store.Save(ctx, "codex", in, testNow)
				return err
			}
			mock := runKeyring
			defer func() { runKeyring = mock }()
			runKeyring = func(context.Context, string, string, string) (string, error) { return "", ErrProtectedStore }
			if err := change(); !errors.Is(err, ErrProtectedStore) || errors.Is(err, ErrChangeCommitted) {
				t.Fatal("change bypassed pending cleanup")
			}
			if data, err := os.ReadFile(path + ".pending"); err != nil || !strings.Contains(string(data), old.KeyID) {
				t.Fatal("lost the pending credential reference")
			}
			runKeyring = mock
			if err := change(); err != nil {
				t.Fatal(err)
			}
			if _, err := keyring.Get(service, old.account(path)); !errors.Is(err, keyring.ErrNotFound) {
				t.Fatal("orphaned pending credential")
			}
			if _, err := os.Stat(path + ".pending"); !os.IsNotExist(err) {
				t.Fatal("cleanup did not finish")
			}
			cfg, found, err := store.Load(ctx, "codex")
			if err != nil || found != (action != "delete") || (found && (cfg.APIKey != in.APIKey || cfg.KeyStorage != action)) {
				t.Fatal("unexpected settings after repair")
			}
		})
	}
}
