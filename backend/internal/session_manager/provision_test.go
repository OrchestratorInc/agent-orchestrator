package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/freebuff"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

type fixedBrowserCapability string

func (f fixedBrowserCapability) Issue(_ domain.SessionID) (string, string, error) {
	return string(f), "verifier-1", nil
}

type browserCapabilityIssue struct {
	token    string
	verifier string
	err      error
}

type scriptedBrowserCapabilities struct {
	issues  []browserCapabilityIssue
	calls   int
	onIssue func(call int, id domain.SessionID)
}

func (s *scriptedBrowserCapabilities) Issue(id domain.SessionID) (string, string, error) {
	call := s.calls
	s.calls++
	if s.onIssue != nil {
		s.onIssue(call, id)
	}
	if call >= len(s.issues) {
		return "", "", errors.New("unexpected browser capability issuance")
	}
	issue := s.issues[call]
	return issue.token, issue.verifier, issue.err
}

func TestSpawnEnvProjectVarsCannotOverrideInternal(t *testing.T) {
	env := spawnEnv("mer-1", "mer", "issue-9", "/data", map[string]string{
		"FOO":        "bar",
		EnvSessionID: "hacked", // a project must not override AO-internal vars
		EnvProjectID: "hacked",
	})
	if env["FOO"] != "bar" {
		t.Fatalf("FOO = %q, want bar", env["FOO"])
	}
	if env[EnvSessionID] != "mer-1" {
		t.Fatalf("AO_SESSION_ID = %q, want mer-1 (internal wins)", env[EnvSessionID])
	}
	if env[EnvProjectID] != "mer" {
		t.Fatalf("AO_PROJECT_ID = %q, want mer (internal wins)", env[EnvProjectID])
	}
}

func TestSpawnEnvWindowsRemovesCaseVariantsOfProtectedVariables(t *testing.T) {
	env := spawnEnvForOS("mer-1", "mer", "issue-9", `C:\ao`, map[string]string{
		"ao_session_id": "hacked",
		"buildMode":     "production",
	}, true)
	if _, ok := env["ao_session_id"]; ok {
		t.Fatal("case variant of protected AO_SESSION_ID survived")
	}
	if env[EnvSessionID] != "mer-1" || env["buildMode"] != "production" {
		t.Fatalf("environment = %v, want protected ID and untouched project variable spelling", env)
	}
}

func TestRuntimeEnvIncludesSavedProviderKeysAndProjectOverride(t *testing.T) {
	dir := t.TempDir()
	if err := providerkeys.Save(t.Context(), dir, "OPENAI_API_KEY", "device-secret"); err != nil {
		t.Fatal(err)
	}
	manager := &Manager{
		dataDir:    dir,
		executable: func() (string, error) { return filepath.Join(dir, "ao"), nil },
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	base := manager.runtimeEnv("session", "project", "", nil)
	if base["OPENAI_API_KEY"] != "device-secret" {
		t.Fatal("saved device provider key was not passed to the harness")
	}
	project := manager.runtimeEnv("session", "project", "", map[string]string{"OPENAI_API_KEY": "project-secret"})
	if project["OPENAI_API_KEY"] != "project-secret" {
		t.Fatal("project-specific provider key did not override the device default")
	}
}

func TestRuntimeEnvKeepsAUserExportedKeyForAHarnessThatMustNotGetAOs(t *testing.T) {
	dir := t.TempDir()
	if err := providerkeys.Save(t.Context(), dir, "OPENAI_API_KEY", "ao-saved"); err != nil {
		t.Fatal(err)
	}
	// The user exported their own key before starting AO; the daemon then
	// exports AO's copy to itself for authentication probes.
	t.Setenv("OPENAI_API_KEY", "user-exported")
	t.Cleanup(func() { _ = providerkeys.RestoreInherited("OPENAI_API_KEY") })
	if err := providerkeys.ExportForProbes("OPENAI_API_KEY", "ao-saved"); err != nil {
		t.Fatal(err)
	}
	manager := &Manager{
		dataDir:    dir,
		executable: func() (string, error) { return filepath.Join(dir, "ao"), nil },
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	// Codex never claimed AO's key, so it gets the user's own value back.
	codex, err := manager.runtimeEnvChecked("session", "project", "", nil, "", "codex")
	if err != nil || codex["OPENAI_API_KEY"] != "user-exported" {
		t.Fatalf("codex OPENAI_API_KEY=%q err=%v", codex["OPENAI_API_KEY"], err)
	}
	// Other harnesses still receive AO's saved key.
	goose, err := manager.runtimeEnvChecked("session", "project", "", nil, "", "goose")
	if err != nil || goose["OPENAI_API_KEY"] != "ao-saved" {
		t.Fatalf("goose OPENAI_API_KEY=%q err=%v", goose["OPENAI_API_KEY"], err)
	}
}

func TestRuntimeEnvInjectsBrowserCapability(t *testing.T) {
	manager := &Manager{
		dataDir:             "/data",
		browserCapabilities: fixedBrowserCapability("capability-1"),
		executable:          func() (string, error) { return filepath.Join("/opt", "aod", "ao"), nil },
		logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env, verifier, err := manager.launchRuntimeEnv("mer-1", "mer", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if env[EnvBrowserCapability] != "capability-1" {
		t.Fatalf("%s = %q", EnvBrowserCapability, env[EnvBrowserCapability])
	}
	if verifier != "verifier-1" {
		t.Fatalf("verifier = %q", verifier)
	}
}

func TestRuntimeEnvClearsDaemonBrowserRuntimeSecrets(t *testing.T) {
	manager := &Manager{
		dataDir:    "/data",
		executable: func() (string, error) { return filepath.Join("/opt", "aod", "ao"), nil },
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env := manager.runtimeEnv("mer-1", "mer", "", map[string]string{
		EnvBrowserRuntimeToken:      "runtime-secret",
		EnvBrowserRuntimeTokenStdin: "1",
	})
	if env[EnvBrowserRuntimeToken] != "" || env[EnvBrowserRuntimeTokenStdin] != "" {
		t.Fatalf("daemon browser runtime credentials leaked to worker: token=%q stdin=%q", env[EnvBrowserRuntimeToken], env[EnvBrowserRuntimeTokenStdin])
	}
}

func TestRuntimeEnvWindowsRemovesCaseVariantsOfProtectedVariables(t *testing.T) {
	daemonRunFile := filepath.Join(t.TempDir(), "daemon-running.json")
	previous := envKeysCaseInsensitive
	envKeysCaseInsensitive = true
	t.Cleanup(func() { envKeysCaseInsensitive = previous })

	manager := &Manager{
		dataDir:     `C:\ao`,
		runFilePath: daemonRunFile,
		executable:  func() (string, error) { return filepath.Join(t.TempDir(), "ao"), nil },
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env := manager.runtimeEnv("mer-1", "mer", "issue-9", map[string]string{
		"Path":                           `C:\project\bin`,
		"ao_session_id":                  "hacked",
		"Ao_Project_Id":                  "hacked",
		"aO_Issue_ID":                    "hacked",
		"Ao_Data_Dir":                    "hacked",
		"ao_run_file":                    "hacked",
		"ao_browser_runtime_token":       "runtime-secret",
		"ao_browser_runtime_token_stdin": "1",
		"buildMode":                      "production",
	})

	for _, key := range []string{
		"Path",
		"ao_session_id",
		"Ao_Project_Id",
		"aO_Issue_ID",
		"Ao_Data_Dir",
		"ao_run_file",
		"ao_browser_runtime_token",
		"ao_browser_runtime_token_stdin",
	} {
		if _, ok := env[key]; ok {
			t.Fatalf("case variant %s survived in runtime env: %v", key, env)
		}
	}
	if env["PATH"] == "" {
		t.Fatalf("PATH was not pinned: %v", env)
	}
	if env[EnvSessionID] != "mer-1" || env[EnvProjectID] != "mer" || env[EnvIssueID] != "issue-9" || env[EnvDataDir] != `C:\ao` {
		t.Fatalf("protected AO env = %v", env)
	}
	if env[EnvRunFile] != daemonRunFile || env[EnvBrowserRuntimeToken] != "" || env[EnvBrowserRuntimeTokenStdin] != "" {
		t.Fatalf("runtime protected env = %v", env)
	}
	if env["buildMode"] != "production" {
		t.Fatalf("project env spelling was not preserved: %v", env)
	}
}

func TestRuntimeEnvPinsHooksToDaemonRunFile(t *testing.T) {
	daemonRunFile := filepath.Join(t.TempDir(), "daemon-running.json")
	t.Setenv("AO_RUN_FILE", filepath.Join(t.TempDir(), "inherited-wrong-daemon.json"))
	manager := &Manager{
		dataDir:     "/data",
		runFilePath: daemonRunFile,
		executable:  func() (string, error) { return filepath.Join("/opt", "aod", "ao"), nil },
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env := manager.runtimeEnv("mer-1", "mer", "", map[string]string{
		"AO_RUN_FILE": "/project/cannot-redirect-hooks.json",
	})
	if got, want := env["AO_RUN_FILE"], daemonRunFile; got != want {
		t.Fatalf("AO_RUN_FILE = %q, want daemon run-file %q", got, want)
	}
}

func TestHookPATH(t *testing.T) {
	sep := string(os.PathListSeparator)
	daemonExe := filepath.Join("/opt", "aod", "ao")
	daemonDir := filepath.Dir(daemonExe)
	exeOK := func() (string, error) { return daemonExe, nil }

	cases := []struct {
		name       string
		executable func() (string, error)
		daemonPATH string
		projectEnv map[string]string
		want       string
		wantErr    bool
	}{
		{
			name:       "prepends daemon dir to inherited PATH",
			executable: exeOK,
			daemonPATH: "/usr/bin" + sep + "/bin",
			want:       daemonDir + sep + "/usr/bin" + sep + "/bin",
		},
		{
			name:       "project PATH override is the base",
			executable: exeOK,
			daemonPATH: "/usr/bin",
			projectEnv: map[string]string{"PATH": "/proj/bin"},
			want:       daemonDir + sep + "/proj/bin",
		},
		{
			name:       "empty base PATH yields the daemon dir alone",
			executable: exeOK,
			want:       daemonDir,
		},
		{
			name:       "unresolvable executable fails",
			executable: func() (string, error) { return "", errors.New("no exe") },
			daemonPATH: "/usr/bin",
			wantErr:    true,
		},
		{
			// A daemon binary not named "ao" cannot anchor `ao` resolution by
			// having its directory prepended, so the pin must be refused.
			name:       "executable not named ao fails",
			executable: func() (string, error) { return filepath.Join("/opt", "aod", "ao-daemon"), nil },
			daemonPATH: "/usr/bin",
			wantErr:    true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			getenv := func(key string) string {
				if key == "PATH" {
					return tc.daemonPATH
				}
				return ""
			}
			got, err := HookPATH(tc.executable, getenv, tc.projectEnv, "/data")
			if tc.wantErr {
				if err == nil {
					t.Fatalf("HookPATH = %q, want error", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("HookPATH: %v", err)
			}
			if got != tc.want {
				t.Fatalf("HookPATH = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestEffectiveHarnessAndAgentConfig(t *testing.T) {
	cfg := domain.ProjectConfig{
		AgentConfig:  domain.AgentConfig{Model: "base", Effort: "medium", Mode: "low", Permissions: domain.PermissionModeAuto},
		Worker:       domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Model: "worker", Effort: "high", Mode: "high"}},
		Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode},
	}

	// Explicit harness always wins.
	if h := effectiveHarness(domain.HarnessAider, domain.KindWorker, cfg); h != domain.HarnessAider {
		t.Fatalf("explicit harness = %q, want aider", h)
	}
	// Empty harness falls back to the role override per kind.
	if h := effectiveHarness("", domain.KindWorker, cfg); h != domain.HarnessCodex {
		t.Fatalf("worker harness = %q, want codex", h)
	}
	if h := effectiveHarness("", domain.KindOrchestrator, cfg); h != domain.HarnessClaudeCode {
		t.Fatalf("orchestrator harness = %q, want claude-code", h)
	}

	// Role override merges over the base agent config (set fields win; unset keep base).
	got := effectiveAgentConfig(domain.HarnessCodex, domain.KindWorker, cfg)
	if got.Model != "worker" || got.Effort != "high" || got.Mode != "high" || got.Permissions != domain.PermissionModeAuto {
		t.Fatalf("merged worker config = %#v, want model=worker mode=high permissions=auto", got)
	}
	// Orchestrator has no agent-config override, so the base config is used as-is.
	if got := effectiveAgentConfig(domain.HarnessClaudeCode, domain.KindOrchestrator, cfg); got.Model != "base" {
		t.Fatalf("orchestrator config = %#v, want base", got)
	}
	// A launch harness that differs from the role's configured harness drops the
	// role's model/mode — they were tuned for the other agent — but keeps the
	// harness-neutral permissions.
	if got := effectiveAgentConfig(domain.HarnessAider, domain.KindWorker, cfg); got.Model != "base" || got.Mode != "low" || got.Permissions != domain.PermissionModeAuto {
		t.Fatalf("mismatched-harness worker config = %#v, want model=base mode=low permissions=auto", got)
	}
	// A role override with no harness pinned is deliberately treated as
	// "applies to any harness", so its model/mode are inherited whichever
	// harness the session launches with. This is a behavior decision, not a
	// side effect: assert it across two unrelated harnesses so it cannot
	// silently flip back to the old drop-on-every-switch behavior.
	unpinned := domain.ProjectConfig{
		AgentConfig: domain.AgentConfig{Model: "base", Mode: "low"},
		Worker:      domain.RoleOverride{AgentConfig: domain.AgentConfig{Model: "worker", Mode: "high"}},
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessAider, domain.HarnessCodex} {
		got := effectiveAgentConfig(harness, domain.KindWorker, unpinned)
		if got.Model != "worker" || got.Mode != "high" {
			t.Fatalf("unpinned worker config for %q = %#v, want model=worker mode=high", harness, got)
		}
	}
}

type tuningCatalog struct {
	catalog ports.AgentModelCatalog
	err     error
	calls   *int
}

// Models counts only the spawn's own saved-catalog reads: a background
// refresh runs on another goroutine after the spawn has moved on.
func (c tuningCatalog) Models(_ context.Context, _, _ string, refresh bool) (ports.AgentModelCatalog, error) {
	if c.calls != nil && !refresh {
		*c.calls++
	}
	return c.catalog, c.err
}

func TestResolveChatAgentConfigValidatesAndResetsDependentTuning(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "old", Efforts: []string{"high"}},
		{ID: "new", Efforts: []string{"low"}},
	}}}}
	project := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Model: "old", Effort: "high"}}}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "new"},
	}, project)
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Model != "new" || resolved.Effort != "" {
		t.Fatalf("resolved = %#v, want new model with provider defaults", resolved)
	}
	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "old"}, EffortOverride: true,
	}, project)
	if err != nil || resolved.Effort != "" {
		t.Fatalf("explicit provider defaults did not clear role tuning: %#v, %v", resolved, err)
	}

	_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "new", Effort: "high"},
	}, project)
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("error = %v, want ErrUnsupportedEffort", err)
	}

	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "custom"},
	}, project)
	if err != nil || resolved.Model != "custom" || resolved.Effort != "" {
		t.Fatalf("custom model with provider defaults = %#v, %v", resolved, err)
	}

	m.modelCatalog = tuningCatalog{err: errors.New("discovery failed")}
	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "new"},
	}, domain.ProjectConfig{})
	if err != nil || resolved.Model != "new" {
		t.Fatalf("provider defaults should survive discovery failure: %#v, %v", resolved, err)
	}
	// An unreadable catalog leaves the pair to the CLI rather than failing.
	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Model: "new", Effort: "high"},
	}, domain.ProjectConfig{})
	if err != nil || resolved.Model != "new" || resolved.Effort != "high" {
		t.Fatalf("unreadable catalog = %#v, %v; want the launch left to the CLI", resolved, err)
	}
}

func TestResolveAgentConfigMapsFoldedModelEffortToVariant(t *testing.T) {
	catalog := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{SelectionMode: ports.ModelSelectionCatalog, Models: []ports.AgentModelInfo{
		{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)", IsDefault: true},
		{ID: "gemini-4-neon-low", Label: "Gemini 4 Neon (Low)"},
		{ID: "claude-4.6-opus-high-thinking", Label: "Claude Opus 4.6 High Thinking"},
		{ID: "claude-4.6-opus-max-thinking", Label: "Claude Opus 4.6 Max Thinking"},
		{ID: "gpt-5.5", Label: "GPT-5.5"},
		{ID: "gpt-5.5-extra-high", Label: "GPT-5.5 Extra High"},
	}})
	m := &Manager{modelCatalog: tuningCatalog{catalog: catalog}}
	cases := []struct {
		harness       domain.AgentHarness
		model, effort string
		want          string
	}{
		{domain.HarnessAgy, "gemini-4-neon", "low", "gemini-4-neon-low"},
		{domain.HarnessAgy, "gemini-4-neon", "", "gemini-4-neon-high"},
		{domain.HarnessAgy, "", "low", "gemini-4-neon-low"},
		{domain.HarnessAgy, "gemini-4-neon-high", "", "gemini-4-neon-high"},
		{domain.HarnessCursor, "claude-4.6-opus-thinking", "max", "claude-4.6-opus-max-thinking"},
		{domain.HarnessCursor, "claude-4.6-opus-thinking-high", "", "claude-4.6-opus-high-thinking"},
		{domain.HarnessCursor, "gpt-5.5", "xhigh", "gpt-5.5-extra-high"},
		{domain.HarnessCursor, "gpt-5.5-xhigh", "", "gpt-5.5-extra-high"},
		{domain.HarnessCursor, "gpt-5.5", "medium", "gpt-5.5"},
		{domain.HarnessCursor, "custom-model", "", "custom-model"},
	}
	for _, tc := range cases {
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: tc.harness,
			AgentConfig: ports.AgentConfig{Model: tc.model, Effort: tc.effort}, EffortOverride: tc.effort != "",
		}, domain.ProjectConfig{})
		if err != nil || resolved.Model != tc.want {
			t.Errorf("%s %q at %q = %#v, %v; want model %q", tc.harness, tc.model, tc.effort, resolved, err, tc.want)
		}
	}
	_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor,
		AgentConfig: ports.AgentConfig{Model: "gpt-5.5-xhigh", Effort: "low"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("an effort the id's model lacks = %v; want ErrUnsupportedEffort", err)
	}
	chat, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy, RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Model: "gemini-4-neon"},
	}, domain.ProjectConfig{})
	if err != nil || chat.Model != "gemini-4-neon-high" || chat.Effort != "high" {
		t.Fatalf("agy chat spawn = %#v, %v; want the listed id its ACP server takes", chat, err)
	}
	chat, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor, RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Model: "claude-4.6-opus-thinking"},
	}, domain.ProjectConfig{})
	if err != nil || chat.Model != "claude-4.6-opus-thinking-high" || chat.Effort != "high" {
		t.Fatalf("Cursor chat spawn = %#v, %v; want its id at the default effort", chat, err)
	}
	chat, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor, RequestedMode: domain.SessionModeChat,
	}, domain.ProjectConfig{})
	if err != nil || chat.Model != "gemini-4-neon-high" || chat.Effort != "high" {
		t.Fatalf("Cursor chat spawn on the default model = %#v, %v; want it named at its default effort", chat, err)
	}
	chat, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor, RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Effort: "low"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if err != nil || chat.Model != "gemini-4-neon-low" || chat.Effort != "low" {
		t.Fatalf("Cursor chat spawn with only an effort = %#v, %v; want the default model at it", chat, err)
	}
	_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy,
		AgentConfig: ports.AgentConfig{Model: "gemini-4-neon", Effort: "xhigh"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("unsupported effort error = %v", err)
	}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy,
		AgentConfig: ports.AgentConfig{Model: "gemini-4-neon"},
	}, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "max"}})
	if err != nil || resolved.Model != "gemini-4-neon-high" || resolved.Effort != "high" {
		t.Fatalf("inherited unsupported effort = %#v, %v; want the default effort instead", resolved, err)
	}
}

// TestResolveAgentConfigWithoutCatalogNeverGuessesAnEffortsID asserts agy or
// Cursor without a catalog refuses a chosen effort rather than guess its id
// (Cursor lists "gpt-5.5" at xhigh as "gpt-5.5-extra-high"), and leaves an id
// alone when no effort is chosen or the id names it.
func TestResolveAgentConfigWithoutCatalogNeverGuessesAnEffortsID(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{err: errors.New("catalog read failed")}}
	resolve := func(model, effort string) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor,
			AgentConfig: ports.AgentConfig{Model: model, Effort: effort}, EffortOverride: effort != "",
		}, domain.ProjectConfig{})
	}
	if _, err := resolve("gpt-5.5", "xhigh"); !errors.Is(err, ports.ErrModelCapabilitiesUnavailable) {
		t.Fatalf("a chosen effort without a catalog = %v; want ErrModelCapabilitiesUnavailable", err)
	}
	for _, tc := range [][2]string{{"gpt-5.5", ""}, {"gpt-5.5-extra-high", ""}, {"gemini-4-neon-low", "low"}} {
		resolved, err := resolve(tc[0], tc[1])
		if err != nil || resolved.Model != tc[0] {
			t.Errorf("%q at %q = %#v, %v; want the id unchanged", tc[0], tc[1], resolved, err)
		}
	}
	if _, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor, RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Effort: "max"}, EffortOverride: true,
	}, domain.ProjectConfig{}); !errors.Is(err, ports.ErrModelCapabilitiesUnavailable) {
		t.Fatalf("a Cursor chat effort with no model to put it on = %v; want ErrModelCapabilitiesUnavailable", err)
	}
	saved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCursor, RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Model: "gpt-5.5-low", Effort: "high"}, ModelFromSettings: true, EffortFromSettings: true,
	}, domain.ProjectConfig{})
	if err != nil || saved.Model != "gpt-5.5-low" || saved.Effort != "low" {
		t.Fatalf("Settings effort over a per-effort id = %#v, %v; want the id's own effort", saved, err)
	}
	placeholder := tuningCatalog{catalog: ports.AgentModelCatalog{RefreshState: "refreshing"}}
	for name, catalog := range map[string]tuningCatalog{"unreadable": {err: errors.New("catalog read failed")}, "still discovering": placeholder} {
		m.modelCatalog = catalog
		for _, model := range []string{"gpt-5.5", ""} {
			if _, err := resolve(model, "low"); !errors.Is(err, ports.ErrModelCapabilitiesUnavailable) {
				t.Errorf("%s: chosen effort on %q = %v; want ErrModelCapabilitiesUnavailable", name, model, err)
			}
		}
		unattended, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy, ParentSessionID: "orch-1",
			AgentConfig: ports.AgentConfig{Model: "gemini-4-neon", Effort: "high"}, EffortOverride: true,
		}, domain.ProjectConfig{})
		if err != nil || unattended.Model != "gemini-4-neon" || unattended.Effort != "" {
			t.Errorf("%s: unattended spawn = %#v, %v; want a start without the effort", name, unattended, err)
		}
		inherited, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy, RequestedMode: domain.SessionModeTUI,
		}, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "gemini-4-neon", Effort: "low"}})
		if err != nil || inherited.Effort != "" {
			t.Errorf("%s: inherited effort = %#v, %v; want none recorded, as none reaches the CLI", name, inherited, err)
		}
	}
}

// TestResolveAgentConfigReadsPerEffortIDsFromTheFoldedCatalog asserts an id the
// pickers save ("gemini-4-neon-high") is found in the folded catalog, so a spawn
// starts no rediscovery, and keeps its own effort over an inherited one.
func TestResolveAgentConfigReadsPerEffortIDsFromTheFoldedCatalog(t *testing.T) {
	catalog := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{SelectionMode: ports.ModelSelectionCatalog, Models: []ports.AgentModelInfo{
		{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)", IsDefault: true},
		{ID: "gemini-4-neon-low", Label: "Gemini 4 Neon (Low)"},
	}})
	if !savedCatalogCovers(catalog, "gemini-4-neon-high", "high") {
		t.Fatal("a per-effort id is not covered by the folded catalog")
	}
	m := &Manager{modelCatalog: tuningCatalog{catalog: catalog}}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAgy, RequestedMode: domain.SessionModeTUI,
		AgentConfig: ports.AgentConfig{Model: "gemini-4-neon-high"},
	}, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "low"}})
	if err != nil || resolved.Model != "gemini-4-neon-high" || resolved.Effort != "high" {
		t.Fatalf("per-effort id over an inherited effort = %#v, %v; want the id's own effort", resolved, err)
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessAgy, domain.HarnessCursor} {
		for _, mode := range []domain.SessionMode{domain.SessionModeTUI, domain.SessionModeChat} {
			resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID: "p", Kind: domain.KindWorker, Harness: harness, RequestedMode: mode,
			}, domain.ProjectConfig{
				AgentConfig: domain.AgentConfig{Effort: "high"},
				Worker:      domain.RoleOverride{Harness: harness, AgentConfig: domain.AgentConfig{Model: "gemini-4-neon-low"}},
			})
			if err != nil || resolved.Model != "gemini-4-neon-low" || resolved.Effort == "high" {
				t.Errorf("%s %s: saved per-effort id with a project effort = %#v, %v; want the id's own effort", harness, mode, resolved, err)
			}
			model, effort, err := m.resolveRestoreSettings(context.Background(), domain.SessionRecord{
				Harness: harness, Mode: mode, Metadata: domain.SessionMetadata{Model: "gemini-4-neon-high", Effort: "high"},
			}, RestoreSettings{Model: "gemini-4-neon-low"})
			if err != nil || model != "gemini-4-neon-low" || effort == "high" {
				t.Errorf("%s %s: restore on a picked per-effort id = %q at %q, %v; want the id's own effort", harness, mode, model, effort, err)
			}
		}
	}
}

// refreshRecordingCatalog serves a saved catalog and a rediscovered one. It
// records the spawn's own (saved) reads in refreshes; a rediscovery runs in
// the background and is reported on refreshed, when set, after release (when
// set) lets it finish.
type refreshRecordingCatalog struct {
	saved, fresh ports.AgentModelCatalog
	refreshes    *[]bool
	refreshed    chan struct{}
	release      chan struct{}
}

func (c refreshRecordingCatalog) Models(_ context.Context, _, _ string, refresh bool) (ports.AgentModelCatalog, error) {
	if refresh {
		if c.release != nil {
			<-c.release
		}
		if c.refreshed != nil {
			c.refreshed <- struct{}{}
		}
		return c.fresh, nil
	}
	*c.refreshes = append(*c.refreshes, refresh)
	return c.saved, nil
}

func waitForBackgroundRefresh(t *testing.T, refreshed chan struct{}) {
	t.Helper()
	select {
	case <-refreshed:
	case <-time.After(2 * time.Second):
		t.Fatal("the saved catalog could not answer, but no background refresh started")
	}
}

func TestResolveAgentConfigValidatesAgainstSavedCatalogFirst(t *testing.T) {
	spawn := ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		AgentConfig: ports.AgentConfig{Model: "sonnet", Effort: "high"}, EffortOverride: true,
	}
	var refreshes []bool
	m := &Manager{modelCatalog: refreshRecordingCatalog{refreshes: &refreshes, saved: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "sonnet", Efforts: []string{"high"}},
	}}}}
	if _, err := m.resolveAgentConfig(context.Background(), spawn, domain.ProjectConfig{}); err != nil {
		t.Fatal(err)
	}
	if len(refreshes) != 1 || refreshes[0] {
		t.Fatalf("catalog reads = %v, want one saved read and no rediscovery", refreshes)
	}

	// A model the saved catalog does not list yet launches at once, left to
	// the CLI, while the catalog refreshes in the background. The rediscovery
	// is held open here: the spawn must not wait on it.
	refreshes = nil
	refreshed, release := make(chan struct{}, 1), make(chan struct{})
	m = &Manager{backgroundContext: context.Background(), modelCatalog: refreshRecordingCatalog{refreshes: &refreshes, refreshed: refreshed, release: release,
		saved: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "opus", Efforts: []string{"high"}}}},
		fresh: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "sonnet", Efforts: []string{"high"}}}},
	}}
	t.Cleanup(func() { close(release); waitForBackgroundRefresh(t, refreshed) })
	type result struct {
		config ports.AgentConfig
		err    error
	}
	returned := make(chan result, 1)
	go func() {
		resolved, err := m.resolveAgentConfig(t.Context(), spawn, domain.ProjectConfig{})
		returned <- result{resolved, err}
	}()
	select {
	case got := <-returned:
		if got.err != nil {
			t.Fatal(got.err)
		}
		if got.config.Model != "sonnet" || got.config.Effort != "high" || len(refreshes) != 1 || refreshes[0] {
			t.Fatalf("resolved=%#v reads=%v, want a launch from one saved read", got.config, refreshes)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("model resolution waited for background rediscovery")
	}

}

func TestResolveAgentConfigRefreshesUnusableSavedCatalogInBackground(t *testing.T) {
	for _, state := range []string{"queued", "refreshing", "error"} {
		t.Run(state, func(t *testing.T) {
			var refreshes []bool
			refreshed := make(chan struct{}, 1)
			m := &Manager{backgroundContext: context.Background(), modelCatalog: refreshRecordingCatalog{refreshes: &refreshes, refreshed: refreshed,
				saved: ports.AgentModelCatalog{RefreshState: state, Models: []ports.AgentModelInfo{{ID: "sonnet"}}},
				fresh: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "bedrock-sonnet"}}},
			}}
			resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				Harness: domain.HarnessClaudeCode, AgentConfig: ports.AgentConfig{Model: "sonnet"},
			}, domain.ProjectConfig{})
			if err != nil || resolved.Model != "sonnet" {
				t.Fatalf("resolved = %#v, %v; want the launch left to the CLI", resolved, err)
			}
			if len(refreshes) != 1 || refreshes[0] {
				t.Fatalf("catalog reads = %v, want only the saved read", refreshes)
			}
			waitForBackgroundRefresh(t, refreshed)
		})
	}
	// The saved catalog lists the model and says it lacks this effort: that is
	// certain enough to refuse, and the refresh still runs for next time.
	for _, model := range []string{"sonnet", ""} {
		t.Run("unsupported effort/model="+model, func(t *testing.T) {
			var refreshes []bool
			refreshed := make(chan struct{}, 1)
			m := &Manager{backgroundContext: context.Background(), modelCatalog: refreshRecordingCatalog{refreshes: &refreshes, refreshed: refreshed,
				saved: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "sonnet", IsDefault: true, Efforts: []string{"high"}}}},
				fresh: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "sonnet", IsDefault: true, Efforts: []string{"high", "max"}}}},
			}}
			_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				Harness: domain.HarnessClaudeCode, AgentConfig: ports.AgentConfig{Model: model, Effort: "max"}, EffortOverride: true,
			}, domain.ProjectConfig{})
			if !errors.Is(err, ports.ErrUnsupportedEffort) {
				t.Fatalf("error = %v, want ErrUnsupportedEffort from the saved catalog", err)
			}
			if len(refreshes) != 1 || refreshes[0] {
				t.Fatalf("catalog reads = %v, want only the saved read", refreshes)
			}
			waitForBackgroundRefresh(t, refreshed)
		})
	}
}

// A model the saved catalog marks as needing a newer Claude Code is refused
// before the spawn: the first turn would fail with the provider's rejection.
func TestResolveAgentConfigRejectsModelNeedingNewerClaudeCode(t *testing.T) {
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "claude-fable-5-1", RequiresVersion: "3.0.0", UnavailableReason: "Requires Claude Code 3.0.0 or newer"},
	}}}}
	_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		Harness: domain.HarnessClaudeCode, AgentConfig: ports.AgentConfig{Model: "claude-fable-5-1"},
	}, domain.ProjectConfig{})
	if !errors.Is(err, ErrUnsupportedModel) {
		t.Fatalf("error = %v, want ErrUnsupportedModel", err)
	}
}

func TestResolveChatAgentConfigValidatesClaudeEffort(t *testing.T) {
	catalogCalls := 0
	m := &Manager{modelCatalog: tuningCatalog{calls: &catalogCalls, catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "sonnet", IsDefault: true, Efforts: []string{"high"}},
	}}}}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		AgentConfig: ports.AgentConfig{Model: "sonnet", Effort: "high"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Effort != "high" {
		t.Fatalf("Claude Code effort = %q, want high", resolved.Effort)
	}
	if catalogCalls != 1 {
		t.Fatalf("Claude Code model catalog calls = %d, want 1", catalogCalls)
	}

	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		AgentConfig: ports.AgentConfig{Model: "sonnet"}, EffortOverride: true,
	}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "high"}}})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("explicit Claude provider default did not clear role tuning: %#v, %v", resolved, err)
	}
	if catalogCalls != 2 {
		t.Fatalf("provider default did not validate the selected model: %d catalog calls", catalogCalls)
	}
}

// TestResolveAgentConfigUnattendedEffortFallsBack covers a start no person is
// waiting on (an agent's spawn or a schedule): an effort the harness or model
// does not offer starts on the default level instead of failing every retry,
// while the same request from a person is still refused.
func TestResolveAgentConfigUnattendedEffortFallsBack(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "openai/gpt-6.1-sol", IsDefault: true, Efforts: []string{"low", "medium", "high"}},
	}}}}
	runID := domain.AutomationRunID("run-1")
	unattended := []ports.SpawnConfig{
		{ParentSessionID: "orch-1"},
		{AutomationRunID: &runID},
		{CreatedBy: domain.SessionCreatedByAutomation},
	}
	for _, base := range unattended {
		// The model does not advertise the level.
		cfg := base
		cfg.ProjectID, cfg.Kind, cfg.Harness = "p", domain.KindWorker, domain.HarnessPi
		cfg.AgentConfig = ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "max"}
		cfg.EffortOverride = true
		resolved, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{})
		if err != nil || resolved.Effort != "" || resolved.Model != "openai/gpt-6.1-sol" {
			t.Fatalf("%+v: unsupported model level = %#v, %v; want the model with its default level", base, resolved, err)
		}

		// The harness takes no effort at all.
		cfg.Harness = domain.HarnessAider
		cfg.AgentConfig = ports.AgentConfig{Effort: "high"}
		resolved, err = m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{})
		if err != nil || resolved.Effort != "" {
			t.Fatalf("%+v: effort for a harness without levels = %#v, %v; want a start without effort", base, resolved, err)
		}

		// The fallback starts on the model's default, not on the project's or
		// role's level (supported or not) in place of the refused one.
		cfg.Harness = domain.HarnessPi
		for _, projectEffort := range []string{"max", "high"} {
			cfg.AgentConfig = ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "max"}
			project := domain.ProjectConfig{
				AgentConfig: domain.AgentConfig{Effort: projectEffort},
				Worker:      domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: projectEffort}},
			}
			resolved, err = m.resolveAgentConfig(context.Background(), cfg, project)
			if err != nil || resolved.Effort != "" {
				t.Fatalf("%+v: fallback with project effort %q = %#v, %v; want the model's default level", base, projectEffort, resolved, err)
			}
		}
	}

	// An unattended start that sends no effort but inherits one the model
	// does not offer (tracker intake on a project tuned for another model)
	// also starts on the default; the same project still refuses a person.
	claude := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "claude-opus-5", IsDefault: true, Efforts: []string{"low", "medium", "high"}},
	}}}}
	// The role names the same model, so this is not a model switch (which
	// clears inherited effort on its own) and reaches the fallback.
	inherits := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Model: "claude-opus-5", Effort: "max"}}}
	intake := ports.SpawnConfig{CreatedBy: domain.SessionCreatedByAutomation}
	for _, cfg := range []ports.SpawnConfig{intake, {}} {
		cfg.ProjectID, cfg.Kind, cfg.Harness = "p", domain.KindWorker, domain.HarnessClaudeCode
		cfg.AgentConfig = ports.AgentConfig{Model: "claude-opus-5"}
		resolved, err := claude.resolveAgentConfig(context.Background(), cfg, inherits)
		if cfg.CreatedBy == domain.SessionCreatedByAutomation {
			if err != nil || resolved.Effort != "" || resolved.Model != "claude-opus-5" {
				t.Fatalf("intake with inherited unsupported effort = %#v, %v; want the model with its default level", resolved, err)
			}
		} else if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("person with inherited unsupported effort: error = %v, want ErrUnsupportedEffort", err)
		}
	}

	// A person (and an automation's Run now) still gets the refusal.
	runNow := ports.SpawnConfig{AutomationRunID: &runID, ManualStart: true}
	for _, cfg := range []ports.SpawnConfig{{}, runNow} {
		cfg.ProjectID, cfg.Kind, cfg.Harness = "p", domain.KindWorker, domain.HarnessPi
		cfg.AgentConfig = ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "max"}
		cfg.EffortOverride = true
		if _, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{}); !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("%+v: error = %v, want ErrUnsupportedEffort", cfg, err)
		}
	}
}

// TestResolveAgentConfigValidatesPiEffort covers effort resolution for the Pi,
// Prime Agent, and OMP harnesses: a level the model advertises starts, no effort
// needs no catalog, an explicitly requested unsupported level is rejected, and an
// inherited level that is unsupported or has no resolvable model is cleared
// rather than failing the launch.
func TestResolveAgentConfigValidatesPiEffort(t *testing.T) {
	// Pi, Prime Agent, and OMP advertise per-model thinking levels as efforts and
	// consume them at launch via `--thinking`, so a level the model offers must
	// select and start, while a level it does not offer is still rejected.
	for _, harness := range []domain.AgentHarness{domain.HarnessPi, domain.HarnessPrimeAgent, domain.HarnessOMP} {
		m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
			{ID: "openai/gpt-6.1-sol", IsDefault: true, Efforts: []string{"minimal", "low", "medium", "high", "xhigh"}},
		}}}}
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "high"}, EffortOverride: true,
		}, domain.ProjectConfig{})
		if err != nil {
			t.Fatalf("harness %q supported effort error = %v, want nil", harness, err)
		}
		if resolved.Effort != "high" {
			t.Fatalf("harness %q effort = %q, want high", harness, resolved.Effort)
		}

		// A launch without an effort starts unchanged.
		resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "openai/gpt-6.1-sol"},
		}, domain.ProjectConfig{})
		if err != nil || resolved.Effort != "" {
			t.Fatalf("harness %q no-effort launch = %#v, %v", harness, resolved, err)
		}

		// An explicitly requested level the model does not offer is still rejected.
		_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "max"}, EffortOverride: true,
		}, domain.ProjectConfig{})
		if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("harness %q unsupported effort error = %v, want ErrUnsupportedEffort", harness, err)
		}

		// A level the request carries itself is explicit even without the override
		// flag, so an unsupported choice is rejected rather than silently cleared.
		_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "openai/gpt-6.1-sol", Effort: "max"},
		}, domain.ProjectConfig{})
		if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("harness %q request-supplied unsupported effort error = %v, want ErrUnsupportedEffort", harness, err)
		}

		// An inherited (not explicitly requested) level the model does not offer is
		// cleared silently rather than failing the launch: these harnesses only
		// began honoring effort now, so stale role/project config must not break.
		resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "openai/gpt-6.1-sol"},
		}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "max"}}})
		if err != nil || resolved.Effort != "" {
			t.Fatalf("harness %q inherited unsupported effort = %#v, %v, want cleared", harness, resolved, err)
		}
	}

	// With no model or catalog default, a terminal leaves inherited effort to
	// the CLI's default model, as it did before catalog validation.
	for _, harness := range []domain.AgentHarness{domain.HarnessPi, domain.HarnessPrimeAgent, domain.HarnessOMP} {
		m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
			{ID: "openai/gpt-6.1-sol", Efforts: []string{"low", "high"}},
		}}}}
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			RequestedMode: domain.SessionModeTUI,
		}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "high"}}})
		if err != nil || resolved.Effort != "high" {
			t.Fatalf("harness %q inherited effort without a resolvable model = %#v, %v, want high", harness, resolved, err)
		}
	}
}

func TestResolveTUIAgentConfigResetsPiEffortOnModelChangeWithoutCatalog(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessPi, domain.HarnessPrimeAgent, domain.HarnessOMP} {
		t.Run(string(harness), func(t *testing.T) {
			m := &Manager{}
			project := domain.ProjectConfig{Worker: domain.RoleOverride{
				Harness: harness, AgentConfig: domain.AgentConfig{Model: "fixture/old", Effort: "high"},
			}}
			resolved, err := m.resolveTUIAgentConfig(t.Context(), ports.SpawnConfig{
				Kind: domain.KindWorker, Harness: harness,
				AgentConfig: ports.AgentConfig{Model: "fixture/new"},
			}, project, ports.AgentConfig{Model: "fixture/new", Effort: "high"})
			if err != nil || resolved.Model != "fixture/new" || resolved.Effort != "" {
				t.Fatalf("model switch = %#v, %v; want new model with effort reset", resolved, err)
			}
		})
	}
}

func TestResolveClaudeTUIAgentConfigRejectsUnsupportedEffort(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "sonnet", IsDefault: true, Efforts: []string{"low", "high"}},
	}}}}

	_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		RequestedMode:  domain.SessionModeTUI,
		AgentConfig:    ports.AgentConfig{Model: "sonnet", Effort: "max"},
		EffortOverride: true,
	}, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("error = %v, want ErrUnsupportedEffort", err)
	}
}

// Open Interpreter applies effort natively (model_reasoning_effort) and its
// catalog lists each model's supported levels, so effort is validated like
// Codex instead of being cleared or refused as unsupported.
func TestResolveOpenInterpreterEffortUsesNativeCatalog(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "gpt-6-sol", IsDefault: true, Efforts: []string{"low", "high"}},
	}}}}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenInterpreter,
		AgentConfig: ports.AgentConfig{Model: "gpt-6-sol", Effort: "high"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if err != nil || resolved.Effort != "high" {
		t.Fatalf("Open Interpreter config = %#v, %v; want effort high", resolved, err)
	}
	_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenInterpreter,
		AgentConfig: ports.AgentConfig{Model: "gpt-6-sol", Effort: "max"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("unlisted effort error = %v, want ErrUnsupportedEffort", err)
	}
}

func TestResolveFreebuffTUIAgentConfigValidatesModelEffort(t *testing.T) {
	for _, tt := range []struct {
		name      string
		model     string
		effort    string
		wantModel string
		wantErr   error
	}{
		{name: "selected model supports effort", model: "z-ai/glm-5.3-flash", effort: "high", wantModel: "z-ai/glm-5.3-flash"},
		{name: "default model supports effort", effort: "low", wantModel: "z-ai/glm-5.3-flash"},
		{name: "selected model rejects rung", model: "z-ai/glm-5.3-flash", effort: "max", wantErr: ports.ErrUnsupportedEffort},
		{name: "selected model has no effort", model: "mimo/mimo-v2.5", effort: "high", wantErr: ports.ErrUnsupportedEffort},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
				{ID: "z-ai/glm-5.3-flash", IsDefault: true, Efforts: []string{"low", "high"}},
				{ID: "mimo/mimo-v2.5"},
			}}}}
			resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff,
				RequestedMode: domain.SessionModeTUI,
				AgentConfig:   ports.AgentConfig{Model: tt.model, Effort: tt.effort}, EffortOverride: true,
			}, domain.ProjectConfig{})
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("error = %v, want %v", err, tt.wantErr)
			}
			if err == nil && (resolved.Model != tt.wantModel || resolved.Effort != tt.effort) {
				t.Fatalf("resolved = %#v, want model %q, effort %q", resolved, tt.wantModel, tt.effort)
			}
		})
	}
}

func TestResolveFreebuffTUIAgentConfigPreservesAndResetsInheritedEffort(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "z-ai/glm-5.3-flash", Efforts: []string{"low", "high"}},
		{ID: "mimo/mimo-v2.5"},
	}}}}
	project := domain.ProjectConfig{Worker: domain.RoleOverride{Harness: domain.HarnessFreebuff, AgentConfig: domain.AgentConfig{
		Model: "z-ai/glm-5.3-flash", Effort: "high",
	}}}
	for _, model := range []string{"", "mimo/mimo-v2.5"} {
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff,
			AgentConfig: ports.AgentConfig{Model: model},
		}, project)
		if err != nil {
			t.Fatal(err)
		}
		wantEffort := "high"
		if model != "" {
			wantEffort = ""
		}
		if resolved.Effort != wantEffort {
			t.Fatalf("model override %q: effort = %q, want %q", model, resolved.Effort, wantEffort)
		}
	}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff,
		EffortOverride: true,
	}, project)
	if err != nil || resolved.Effort != "" {
		t.Fatalf("explicit reset = %#v, %v; want cleared inherited effort", resolved, err)
	}
}

func TestResolveFreebuffTUIAgentConfigClearsUnsupportedInheritedEffort(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "z-ai/glm-5.3-flash", IsDefault: true, Efforts: []string{"low", "high"}},
	}}}}
	for _, tt := range []struct {
		inherited, want string
	}{{inherited: "max", want: ""}, {inherited: "high", want: "high"}} {
		project := domain.ProjectConfig{Worker: domain.RoleOverride{Harness: domain.HarnessFreebuff, AgentConfig: domain.AgentConfig{
			Model: "z-ai/glm-5.3-flash", Effort: tt.inherited,
		}}}
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, RequestedMode: domain.SessionModeTUI,
		}, project)
		if err != nil || resolved.Effort != tt.want {
			t.Fatalf("inherited %q: resolved = %#v, %v; want effort %q", tt.inherited, resolved, err, tt.want)
		}
	}
	resolved, err := (&Manager{}).resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, RequestedMode: domain.SessionModeTUI,
	}, domain.ProjectConfig{Worker: domain.RoleOverride{Harness: domain.HarnessFreebuff, AgentConfig: domain.AgentConfig{
		Model: "z-ai/glm-5.3-flash", Effort: "high",
	}}})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("inherited effort without a catalog: resolved = %#v, %v; want effort cleared", resolved, err)
	}
	resolved, err = (&Manager{modelCatalog: tuningCatalog{err: errors.New("discovery failed")}}).resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, RequestedMode: domain.SessionModeTUI,
		AgentConfig: ports.AgentConfig{Model: "z-ai/glm-5.3-flash", Effort: "high"}, EffortFromSettings: true,
	}, domain.ProjectConfig{})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("Settings effort with an unreadable catalog: resolved = %#v, %v; want effort cleared", resolved, err)
	}
	_, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, RequestedMode: domain.SessionModeTUI,
		AgentConfig: ports.AgentConfig{Model: "z-ai/glm-5.3-flash", Effort: "max"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("explicit unsupported effort: error = %v, want ErrUnsupportedEffort", err)
	}
}

func TestResolveFreebuffTUIAgentConfigRequiresCapabilitiesForEffort(t *testing.T) {
	for _, tt := range []struct {
		name    string
		catalog *tuningCatalog
	}{
		{name: "unavailable"},
		{name: "discovery error", catalog: &tuningCatalog{err: errors.New("discovery failed")}},
		{name: "missing model", catalog: &tuningCatalog{}},
		{name: "stale", catalog: &tuningCatalog{catalog: ports.AgentModelCatalog{Stale: true, Models: []ports.AgentModelInfo{
			{ID: "z-ai/glm-5.3-flash", Efforts: []string{"high"}},
		}}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m := &Manager{}
			if tt.catalog != nil {
				m.modelCatalog = *tt.catalog
			}
			_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff,
				AgentConfig: ports.AgentConfig{Model: "z-ai/glm-5.3-flash", Effort: "high"}, EffortOverride: true,
			}, domain.ProjectConfig{})
			if !errors.Is(err, ports.ErrModelCapabilitiesUnavailable) {
				t.Fatalf("error = %v, want ErrModelCapabilitiesUnavailable", err)
			}
		})
	}
}

func TestSpawnFreebuffIsRefusedBeforeSetupRuns(t *testing.T) {
	m, st, _, ws := newManager()
	m.agents = singleAgent{agent: freebuff.New()}
	sideEffect := filepath.Join(t.TempDir(), "setup-ran")
	project := st.projects["mer"]
	project.Config.PostCreate = []string{"touch '" + sideEffect + "'"}
	st.projects["mer"] = project
	before := len(st.sessions)
	_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, RequestedMode: domain.SessionModeTUI,
	})
	if !errors.Is(err, ports.ErrStandingInstructionsUnsupported) {
		t.Fatalf("spawn err = %v, want the standing-instructions refusal", err)
	}
	if _, statErr := os.Stat(sideEffect); !os.IsNotExist(statErr) {
		t.Fatalf("project setup ran for a refused session: %v", statErr)
	}
	if len(st.sessions) != before || ws.createCount != 0 {
		t.Fatalf("refused session left a row or worktree: %d sessions, %d worktrees", len(st.sessions), ws.createCount)
	}
}

func TestSpawnFreebuffTUIResolvesInheritedEffort(t *testing.T) {
	for _, tt := range []struct {
		name       string
		model      string
		reset      bool
		wantEffort string
	}{
		{name: "preserves supported inherited effort", wantEffort: "high"},
		{name: "clears inherited effort for new model", model: "mimo/mimo-v2.5"},
		{name: "explicit reset clears inherited effort", reset: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m, st, _, _ := newManager()
			agent := &recordingAgent{}
			m.agents = singleAgent{agent: agent}
			m.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
				{ID: "z-ai/glm-5.3-flash", Efforts: []string{"low", "high"}},
				{ID: "mimo/mimo-v2.5"},
			}}})
			project := st.projects["mer"]
			project.Config.Worker = domain.RoleOverride{Harness: domain.HarnessFreebuff, AgentConfig: domain.AgentConfig{
				Model: "z-ai/glm-5.3-flash", Effort: "high",
			}}
			st.projects["mer"] = project
			rec, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
				ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff,
				RequestedMode: domain.SessionModeTUI,
				AgentConfig:   ports.AgentConfig{Model: tt.model}, EffortOverride: tt.reset,
			})
			if err != nil {
				t.Fatal(err)
			}
			if agent.lastConfig.Effort != tt.wantEffort || rec.Metadata.Effort != tt.wantEffort {
				t.Fatalf("launch/persisted effort = %q/%q, want %q", agent.lastConfig.Effort, rec.Metadata.Effort, tt.wantEffort)
			}
		})
	}
}

func TestResolveGrokEffortIsAvailableOnlyInChat(t *testing.T) {
	m := &Manager{}
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		t.Run(string(mode), func(t *testing.T) {
			resolved, err := m.resolveAgentConfig(t.Context(), ports.SpawnConfig{
				Harness: domain.HarnessGrok, Kind: domain.KindWorker, RequestedMode: mode,
				AgentConfig: ports.AgentConfig{Model: "grok-4.7", Effort: "xhigh"}, EffortOverride: true,
			}, domain.ProjectConfig{})
			if mode == domain.SessionModeTUI {
				if !errors.Is(err, ports.ErrUnsupportedEffort) {
					t.Fatalf("TUI effort error = %v, want unsupported", err)
				}
				return
			}
			if err != nil || resolved.Model != "grok-4.7" || resolved.Effort != "xhigh" {
				t.Fatalf("Chat config = %#v, %v; want effort forwarded to ACP", resolved, err)
			}
		})
	}
}

func TestResolveAgentConfigRejectsExplicitEffortForUnsupportedHarness(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "gemini-2.5-pro", IsDefault: true, Efforts: []string{"low", "high"}},
	}}}}
	for _, harness := range []domain.AgentHarness{domain.HarnessDroid, domain.HarnessAider, domain.HarnessAmp} {
		// A flagged explicit effort override must fail loudly instead of being
		// silently discarded: the caller asked for something the harness cannot
		// honor.
		_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "gemini-2.5-pro", Effort: "high"}, EffortOverride: true,
		}, domain.ProjectConfig{})
		if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("harness %q override error = %v, want ErrUnsupportedEffort", harness, err)
		}
		if !strings.Contains(err.Error(), "only supported for codex, claude-code, command-code, hermes, kiro, pi, prime-agent, omp, open-interpreter, perplexity, agy, cursor, and freebuff agents") {
			t.Fatalf("harness %q error = %v, want support hint", harness, err)
		}
		// Unflagged request-carried effort still clears silently, matching the
		// long-standing contract for harnesses without effort support.
		resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: harness,
			AgentConfig: ports.AgentConfig{Model: "gemini-2.5-pro", Effort: "high"},
		}, domain.ProjectConfig{})
		if err != nil {
			t.Fatalf("harness %q unflagged error = %v, want silent clear", harness, err)
		}
		if resolved.Effort != "" {
			t.Fatalf("harness %q unflagged effort = %q, want cleared", harness, resolved.Effort)
		}
	}

	// Inherited project/role effort still clears silently: nothing explicit was
	// requested, so there is nothing to reject.
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessDroid,
		AgentConfig: ports.AgentConfig{Model: "gemini-2.5-pro"},
	}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "high"}}})
	if err != nil {
		t.Fatalf("inherited effort error = %v, want silent clear", err)
	}
	if resolved.Effort != "" {
		t.Fatalf("inherited effort = %q, want provider default", resolved.Effort)
	}
}

func TestResolveClaudeModelLeavesUnreadableCatalogToTheCLI(t *testing.T) {
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{err: errors.New("gateway does not list models")}}

	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		AgentConfig: ports.AgentConfig{Model: "provider/model-vNext"},
	}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{
		Model: "sonnet", Effort: "high",
	}}})
	// The role's effort belonged to its own model, so it does not follow the
	// new one onto a launch nothing could validate.
	if err != nil || resolved.Model != "provider/model-vNext" || resolved.Effort != "" {
		t.Fatalf("resolved = %#v, %v; want the model left to the CLI without the role's effort", resolved, err)
	}
}

func TestResolveClaudeModelWithoutEffortLeavesUnknownAndStaleCatalogsToTheCLI(t *testing.T) {
	cfg := ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		RequestedMode: domain.SessionModeTUI, AgentConfig: ports.AgentConfig{Model: "provider/old"},
	}
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{
		CustomModelEntry: ports.CustomModelEntryDirect,
		Models:           []ports.AgentModelInfo{{ID: "provider/current"}},
	}}}
	if _, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{}); err != nil {
		t.Fatalf("unknown model error = %v, want the launch left to the CLI", err)
	}

	m.modelCatalog = tuningCatalog{catalog: ports.AgentModelCatalog{
		CustomModelEntry: ports.CustomModelEntryDirect,
		Models:           []ports.AgentModelInfo{{ID: "provider/old"}},
		Stale:            true,
	}}
	if _, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{}); err != nil {
		t.Fatalf("stale catalog error = %v, want the launch left to the CLI", err)
	}
}

func TestResolveClaudeModelAllowsCatalogStaleFromExpiredLogin(t *testing.T) {
	// Claude Code renews an expired stored login when it starts, so a catalog
	// stale only for that reason must not block the launch that renews it.
	expired := ports.AgentModelCatalog{
		Models:      []ports.AgentModelInfo{{ID: "claude-sonnet-5-5", Efforts: []string{"low", "medium"}}},
		Stale:       true,
		WarningCode: ports.ModelCatalogWarningAuthExpired,
	}
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{catalog: expired}}
	spawn := func(model, effort string) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
			AgentConfig: ports.AgentConfig{Model: model, Effort: effort}, EffortOverride: true,
		}, domain.ProjectConfig{})
	}

	resolved, err := spawn("claude-sonnet-5-5", "medium")
	if err != nil || resolved.Model != "claude-sonnet-5-5" || resolved.Effort != "medium" {
		t.Fatalf("listed model = %#v, %v; want launch with medium effort", resolved, err)
	}
	if _, err := spawn("claude-sonnet-5-5", "max"); !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("unsupported effort error = %v, want ErrUnsupportedEffort", err)
	}
	resolved, err = spawn("claude-opus-5-5", "high")
	if err != nil || resolved.Model != "claude-opus-5-5" || resolved.Effort != "high" {
		t.Fatalf("unlisted model = %#v, %v; want launch left to the CLI", resolved, err)
	}
	if _, err := spawn("claude-opus-5-5", "ultra"); !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("unknown effort on unlisted model error = %v, want ErrUnsupportedEffort", err)
	}
	resolved, err = spawn("claude-opus-5-5", "")
	if err != nil || resolved.Model != "claude-opus-5-5" || resolved.Effort != "" {
		t.Fatalf("unlisted model without effort = %#v, %v; want launch left to the CLI", resolved, err)
	}

	// An unlisted ID is left to the CLI against the account's own list too:
	// the desktop picker disables unlisted models before the spawn, and the
	// spawn no longer refuses what the saved catalog cannot prove.
	succeeded := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	accountScoped := expired
	accountScoped.LastSuccessAt = &succeeded
	m.modelCatalog = tuningCatalog{catalog: accountScoped}
	if _, err := spawn("claude-opus-5-5", "high"); err != nil {
		t.Fatalf("unlisted model on account-scoped catalog error = %v, want the launch left to the CLI", err)
	}
	if _, err := spawn("claude-opus-5-5", ""); err != nil {
		t.Fatalf("unlisted model without effort on account-scoped catalog error = %v, want the launch left to the CLI", err)
	}
	if resolved, err := spawn("claude-sonnet-5-5", "medium"); err != nil || resolved.Effort != "medium" {
		t.Fatalf("listed model on account-scoped catalog = %#v, %v; want launch", resolved, err)
	}

	expired.WarningCode = ports.ModelCatalogWarningAuthRequired
	m.modelCatalog = tuningCatalog{catalog: expired}
	if _, err := spawn("claude-sonnet-5-5", ""); err != nil {
		t.Fatalf("signed-out stale catalog error = %v, want the launch left to the CLI", err)
	}
}

func TestResolveCodexTUIAgentConfigFallsBackWhenCatalogCannotValidate(t *testing.T) {
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: domain.AgentConfig{Model: "gpt-custom", Effort: "xhigh"}}
	unvalidated := domain.AgentConfig{Model: "gpt-custom", Effort: "xhigh"}
	for name, catalog := range map[string]tuningCatalog{
		"lookup failed":   {err: errors.New("not logged in")},
		"stale":           {catalog: ports.AgentModelCatalog{Stale: true, Models: []ports.AgentModelInfo{{ID: "gpt-custom", Efforts: []string{"xhigh"}}}}},
		"custom model":    {catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "gpt-5", Efforts: []string{"low"}}}}},
		"unlisted effort": {catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "gpt-custom", Efforts: []string{"low"}}}}},
	} {
		t.Run(name, func(t *testing.T) {
			m := &Manager{backgroundContext: context.Background(), modelCatalog: catalog, logger: slog.New(slog.DiscardHandler)}
			got, err := m.resolveTUIAgentConfig(context.Background(), cfg, domain.ProjectConfig{}, unvalidated)
			if err != nil || got.Model != unvalidated.Model || got.Effort != unvalidated.Effort {
				t.Fatalf("got %+v, %v; want unvalidated launch", got, err)
			}
		})
	}
}

// Claude Code now gets what Codex already had: an unreadable catalog leaves
// the launch to the CLI instead of failing the spawn.
func TestResolveClaudeTUIAgentConfigLeavesUnreadableCatalogToTheCLI(t *testing.T) {
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{err: errors.New("not logged in")}, logger: slog.New(slog.DiscardHandler)}
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		AgentConfig: domain.AgentConfig{Model: "opus", Effort: "high"}, EffortOverride: true}
	got, err := m.resolveTUIAgentConfig(context.Background(), cfg, domain.ProjectConfig{}, cfg.AgentConfig)
	if err != nil || got.Model != "opus" || got.Effort != "high" {
		t.Fatalf("got %+v, %v; want the launch left to the CLI", got, err)
	}
}

func TestResolveCodexTUIAgentConfigFallsBackWhenCatalogLookupTimesOut(t *testing.T) {
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: domain.AgentConfig{Model: "gpt-custom", Effort: "xhigh"}}
	m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{err: fmt.Errorf("codex model/list: %w", context.DeadlineExceeded)}, logger: slog.New(slog.DiscardHandler)}
	got, err := m.resolveTUIAgentConfig(context.Background(), cfg, domain.ProjectConfig{}, cfg.AgentConfig)
	if err != nil || got.Model != cfg.AgentConfig.Model || got.Effort != cfg.AgentConfig.Effort {
		t.Fatalf("got %+v, %v; want unvalidated launch", got, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	m.modelCatalog = tuningCatalog{err: context.Canceled}
	if _, err := m.resolveTUIAgentConfig(ctx, cfg, domain.ProjectConfig{}, cfg.AgentConfig); err == nil {
		t.Fatal("cancelled spawn launched")
	}
}

func TestResolveHermesAgentConfigPassesReasoningThrough(t *testing.T) {
	// Hermes takes effort as native --reasoning for any model, including typed
	// IDs its configuration catalog does not list, so the level is forwarded.
	m := &Manager{modelCatalog: tuningCatalog{err: errors.New("discovery failed")}}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessHermes,
		AgentConfig: ports.AgentConfig{Model: "MiniMax-M2", Effort: "high"}, EffortOverride: true,
	}, domain.ProjectConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Model != "MiniMax-M2" || resolved.Effort != "high" {
		t.Fatalf("resolved = %#v, want model MiniMax-M2 effort high", resolved)
	}
}

func TestResolveKiroEffortChecksKiroLevels(t *testing.T) {
	// Kiro's catalog lists no levels and Kiro only warns about an unknown one,
	// so the manager checks the level without consulting the catalog.
	m := &Manager{logger: slog.New(slog.DiscardHandler), modelCatalog: tuningCatalog{err: errors.New("discovery failed")}}
	resolve := func(requested ports.AgentConfig, override bool, project domain.ProjectConfig) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessKiro,
			RequestedMode: domain.SessionModeTUI, AgentConfig: requested, EffortOverride: override,
		}, project)
	}

	// none is listed for the GPT-5.6 models on kiro.dev/docs/models/effort.
	for _, level := range []string{"none", "low", "medium", "high", "xhigh", "max"} {
		resolved, err := resolve(ports.AgentConfig{Model: "claude-sonnet-4.5", Effort: level}, true, domain.ProjectConfig{})
		if err != nil || resolved.Effort != level || resolved.Model != "claude-sonnet-4.5" {
			t.Fatalf("explicit %q = %#v, %v; want it kept", level, resolved, err)
		}
	}
	if resolved, err := resolve(ports.AgentConfig{Effort: " High "}, true, domain.ProjectConfig{}); err != nil || resolved.Effort != "high" {
		t.Fatalf("explicit High = %#v, %v; want normalized high", resolved, err)
	}

	for _, override := range []bool{true, false} {
		_, err := resolve(ports.AgentConfig{Effort: "hihg"}, override, domain.ProjectConfig{})
		if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("explicit hihg (override=%v) error = %v, want ErrUnsupportedEffort", override, err)
		}
		if !strings.Contains(err.Error(), "none, low, medium, high, xhigh, max") {
			t.Fatalf("explicit hihg error = %v, want the Kiro levels", err)
		}
	}

	// A project-wide level meant for another agent is dropped, not fatal.
	resolved, err := resolve(ports.AgentConfig{}, false, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "minimal"}})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("inherited minimal = %#v, %v; want dropped", resolved, err)
	}
	resolved, err = resolve(ports.AgentConfig{}, false, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "max"}}})
	if err != nil || resolved.Effort != "max" {
		t.Fatalf("inherited max = %#v, %v; want max", resolved, err)
	}
	resolved, err = resolve(ports.AgentConfig{}, false, domain.ProjectConfig{})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("no effort = %#v, %v; want the model default", resolved, err)
	}
}

func TestResolveKiroEffortOnCLIWithoutEffortFlag(t *testing.T) {
	// Kiro CLI added `chat --effort` in 2.6. On an older CLI a project-wide
	// level must not break every Kiro launch, while a requested one fails.
	probes := 0
	m := &Manager{logger: slog.New(slog.DiscardHandler), kiroEffortProbe: func(context.Context) (bool, bool, string) {
		probes++
		return false, true, "2.5.0"
	}}
	resolve := func(requested ports.AgentConfig, override bool, project domain.ProjectConfig) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessKiro,
			RequestedMode: domain.SessionModeTUI, AgentConfig: requested, EffortOverride: override,
		}, project)
	}

	_, err := resolve(ports.AgentConfig{Effort: "low"}, true, domain.ProjectConfig{})
	if !errors.Is(err, ports.ErrUnsupportedEffort) || !strings.Contains(err.Error(), "Kiro CLI 2.5.0 has no --effort; it needs 2.6.0 or newer") {
		t.Fatalf("explicit low on 2.5.0 error = %v, want the minimum version", err)
	}
	resolved, err := resolve(ports.AgentConfig{}, false, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "high"}})
	if err != nil || resolved.Effort != "" {
		t.Fatalf("inherited high on 2.5.0 = %#v, %v; want dropped", resolved, err)
	}
	probes = 0
	if resolved, err := resolve(ports.AgentConfig{}, false, domain.ProjectConfig{}); err != nil || resolved.Effort != "" || probes != 0 {
		t.Fatalf("no effort = %#v, %v, %d probes; want no version check", resolved, err, probes)
	}

	// An unreadable version leaves the level to the CLI.
	m.kiroEffortProbe = func(context.Context) (bool, bool, string) { return false, false, "" }
	if resolved, err := resolve(ports.AgentConfig{Effort: "high"}, true, domain.ProjectConfig{}); err != nil || resolved.Effort != "high" {
		t.Fatalf("unknown version = %#v, %v; want high passed on", resolved, err)
	}
	m.kiroEffortProbe = func(context.Context) (bool, bool, string) { return true, true, "2.37.1" }
	if resolved, err := resolve(ports.AgentConfig{}, false, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "high"}}); err != nil || resolved.Effort != "high" {
		t.Fatalf("inherited high on 2.37.1 = %#v, %v; want high", resolved, err)
	}
}

func TestResolveCommandCodeTUIAgentConfigPassesEffortThrough(t *testing.T) {
	// Command Code's catalog advertises no effort levels, so resolution must
	// forward the raw level without consulting the catalog at all — even a
	// discovery failure must not clear it or fail the spawn.
	m := &Manager{modelCatalog: tuningCatalog{err: errors.New("discovery failed")}}

	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCommandCode,
		RequestedMode: domain.SessionModeTUI,
		AgentConfig:   ports.AgentConfig{Model: "deepseek/deepseek-v4-flash", Effort: "high"},
	}, domain.ProjectConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Model != "deepseek/deepseek-v4-flash" || resolved.Effort != "high" {
		t.Fatalf("resolved = %#v, want model deepseek/deepseek-v4-flash effort high", resolved)
	}

	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCommandCode,
		RequestedMode: domain.SessionModeTUI,
	}, domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "medium"}}})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Effort != "medium" {
		t.Fatalf("project effort = %q, want medium", resolved.Effort)
	}

	resolved, err = m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessAider,
		RequestedMode: domain.SessionModeTUI,
		AgentConfig:   ports.AgentConfig{Effort: "high"},
	}, domain.ProjectConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.Effort != "" {
		t.Fatalf("non-effort harness effort = %q, want cleared", resolved.Effort)
	}
}

// OpenCode's ACP Chat driver applies effort after the model, so a level the
// selected model advertises starts, one it does not is still rejected, and the
// terminal launch refuses an explicit level it cannot apply.
func TestResolveAgentConfigValidatesOpenCodeEffort(t *testing.T) {
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "anthropic/claude-sonnet-4-6", IsDefault: true, Efforts: []string{"low", "high"}},
	}}}}
	resolve := func(mode domain.SessionMode, effort string) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenCodeV2, RequestedMode: mode,
			AgentConfig: ports.AgentConfig{Model: "anthropic/claude-sonnet-4-6", Effort: effort}, EffortOverride: true,
		}, domain.ProjectConfig{})
	}
	for _, tc := range []struct {
		name   string
		mode   domain.SessionMode
		effort string
		want   string
		err    bool
	}{
		{name: "chat advertised level", mode: domain.SessionModeChat, effort: "high", want: "high"},
		{name: "chat unadvertised level", mode: domain.SessionModeChat, effort: "max", err: true},
		{name: "terminal explicit level", mode: domain.SessionModeTUI, effort: "high", err: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resolved, err := resolve(tc.mode, tc.effort)
			if refused := errors.Is(err, ports.ErrUnsupportedEffort); refused != tc.err {
				t.Fatalf("err = %v, want ErrUnsupportedEffort = %t", err, tc.err)
			}
			if !tc.err && resolved.Effort != tc.want {
				t.Fatalf("effort = %q, want %q", resolved.Effort, tc.want)
			}
		})
	}
}

func TestApplySymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows symlink creation requires a host privilege outside this unit test")
	}
	project := t.TempDir()
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, ".env"), []byte("X=1"), 0o644); err != nil {
		t.Fatal(err)
	}

	// A present source is linked; a missing source is skipped, not an error.
	if err := applySymlinks(project, workspace, []string{".env", "missing.txt"}); err != nil {
		t.Fatalf("applySymlinks: %v", err)
	}
	target := filepath.Join(workspace, ".env")
	if data, err := os.ReadFile(target); err != nil || string(data) != "X=1" {
		t.Fatalf("symlinked .env = %q err=%v", data, err)
	}
	if _, err := os.Lstat(filepath.Join(workspace, "missing.txt")); !os.IsNotExist(err) {
		t.Fatal("missing source should not have been linked")
	}
}

func TestApplySymlinksRejectsParentTraversal(t *testing.T) {
	project := t.TempDir()
	workspace := t.TempDir()
	// A "..", "/" or "../" segment escapes the project tree and must be refused
	// before any stat/link runs, so a project config cannot link in arbitrary
	// host files.
	for _, bad := range []string{"../escape", "/etc/passwd", "a/../../b", ".."} {
		if err := applySymlinks(project, workspace, []string{bad}); err == nil {
			t.Fatalf("applySymlinks(%q) accepted an unsafe path", bad)
		}
	}
}

func TestRunPostCreate(t *testing.T) {
	workspace := t.TempDir()
	source := t.TempDir()
	command := `printf '%s|%s|%s' "$PROJECT_TOKEN" "$AO_SOURCE_TREE_PATH" "$AO_WORKTREE_PATH" > out.txt`
	if runtime.GOOS == "windows" {
		command = `echo %PROJECT_TOKEN%^|%AO_SOURCE_TREE_PATH%^|%AO_WORKTREE_PATH%> out.txt`
	}
	if err := runPostCreate(context.Background(), workspace, source, []string{command}, map[string]string{"PROJECT_TOKEN": "setup-value"}, nil); err != nil {
		t.Fatalf("runPostCreate: %v", err)
	}
	output, err := os.ReadFile(filepath.Join(workspace, "out.txt"))
	if err != nil {
		t.Fatalf("post-create command did not run in workspace: %v", err)
	}
	if !strings.Contains(string(output), "setup-value|"+source+"|"+workspace) {
		t.Fatalf("post-create environment = %q", output)
	}
	// A failing command surfaces an error.
	if err := runPostCreate(context.Background(), workspace, source, []string{"exit 3"}, nil, nil); err == nil {
		t.Fatal("expected error from failing post-create command")
	}
}

func TestRunPostCreateReceivesAndRedactsProjectEnv(t *testing.T) {
	command := `echo "$PROJECT_TOKEN" && exit 3`
	if runtime.GOOS == "windows" {
		command = `echo %PROJECT_TOKEN% && exit /b 3`
	}
	secret := "project-secret-123"
	err := runPostCreate(context.Background(), t.TempDir(), t.TempDir(), []string{command}, map[string]string{"PROJECT_TOKEN": secret}, nil)
	if err == nil || !strings.Contains(err.Error(), "[REDACTED]") || strings.Contains(err.Error(), secret) {
		t.Fatalf("postCreate error did not redact project value: %v", err)
	}
}

func TestSpawnPermissionPrecedence(t *testing.T) {
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		for _, tc := range []struct {
			name                    string
			base, role, spawn, want domain.PermissionMode
		}{
			{"unset", "", "", "", domain.PermissionModeAuto},
			{"project", domain.PermissionModeDefault, "", "", domain.PermissionModeDefault},
			{"role", domain.PermissionModeAuto, domain.PermissionModeAcceptEdits, "", domain.PermissionModeAcceptEdits},
			{"spawn", domain.PermissionModeAuto, domain.PermissionModeAcceptEdits, domain.PermissionModeDefault, domain.PermissionModeDefault},
		} {
			t.Run(string(kind)+"/"+tc.name, func(t *testing.T) {
				cfg := domain.ProjectConfig{AgentConfig: domain.AgentConfig{Permissions: tc.base}, Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Permissions: tc.role}}, Orchestrator: domain.RoleOverride{AgentConfig: domain.AgentConfig{Permissions: tc.role}}}
				got := applySpawnAgentConfig(effectiveAgentConfig(domain.HarnessCodex, kind, cfg), domain.AgentConfig{Permissions: tc.spawn})
				if got.Permissions != tc.want {
					t.Fatalf("got %q want %q", got.Permissions, tc.want)
				}
			})
		}
	}
	if got := effectiveAgentConfig(domain.HarnessCodex, domain.KindWorker, domain.ProjectConfig{}); got.Permissions != "" {
		t.Fatalf("non-spawn resolution changed: %q", got.Permissions)
	}
}

func TestSpawnTerminateOnPRMergePrecedence(t *testing.T) {
	boolPtr := func(b bool) *bool { return &b }
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		for _, tc := range []struct {
			name                    string
			base, role, spawn, want *bool
		}{
			{"unset", nil, nil, nil, nil},
			{"project", boolPtr(true), nil, nil, boolPtr(true)},
			{"role", boolPtr(false), boolPtr(true), nil, boolPtr(true)},
			{"spawn", boolPtr(false), boolPtr(true), boolPtr(false), boolPtr(false)},
		} {
			t.Run(string(kind)+"/"+tc.name, func(t *testing.T) {
				cfg := domain.ProjectConfig{
					AgentConfig:  domain.AgentConfig{TerminateOnPRMerge: tc.base},
					Worker:       domain.RoleOverride{AgentConfig: domain.AgentConfig{TerminateOnPRMerge: tc.role}},
					Orchestrator: domain.RoleOverride{AgentConfig: domain.AgentConfig{TerminateOnPRMerge: tc.role}},
				}
				got := applySpawnAgentConfig(effectiveAgentConfig(domain.HarnessCodex, kind, cfg), domain.AgentConfig{TerminateOnPRMerge: tc.spawn})
				if (got.TerminateOnPRMerge == nil && tc.want != nil) || (got.TerminateOnPRMerge != nil && tc.want == nil) || (got.TerminateOnPRMerge != nil && *got.TerminateOnPRMerge != *tc.want) {
					t.Fatalf("got %v want %v", got.TerminateOnPRMerge, tc.want)
				}
			})
		}
	}
}

func TestRunPostCreateFailureSaysWhatFailedAndWhereToFixIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("sh-only step")
	}
	err := runPostCreate(t.Context(), t.TempDir(), t.TempDir(), []string{"true", "echo could not reach registry; exit 3"}, nil, nil)
	want := "The project's Setup script failed at step 2 (exit status 3), so the agent did not start. " +
		"Fix the script in Project settings > Scripts, then try again. Output: could not reach registry"
	if err == nil || err.Error() != want {
		t.Fatalf("error = %v\nwant    %s", err, want)
	}
}

func TestRunPostCreateStopsLaterStepsAfterCancellation(t *testing.T) {
	workspace := t.TempDir()
	command := "while :; do :; done"
	if runtime.GOOS == "windows" {
		command = "for /L %i in (1,0,2) do @rem waiting"
	}
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	err := runPostCreate(ctx, workspace, t.TempDir(), []string{"", command, "echo unexpected > later.txt"}, nil, nil)
	var setupErr *SetupStepError
	if !errors.As(err, &setupErr) || setupErr.Step != 2 || setupErr.TimedOut {
		t.Fatalf("cancellation error = %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, "later.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("later setup step ran after cancellation: %v", err)
	}
}

// A configured family alias has no capabilities of its own; it must accept
// exactly the efforts of the family's newest concrete model.
func TestResolveClaudeFamilyAliasUsesNewestModelEfforts(t *testing.T) {
	models := []ports.AgentModelInfo{
		{ID: "opus", Label: "Opus", IsDefault: true},
		{ID: "sonnet", Label: "Sonnet"},
		{ID: "haiku", Label: "Haiku"},
		{ID: "fable", Label: "Fable"},
		{ID: "claude-opus-4-1", Label: "Claude Opus 4.1", Efforts: []string{"low", "medium"}},
		{ID: "claude-opus-5-5", Label: "Claude Opus 5.5", Efforts: []string{"low", "medium", "high", "xhigh", "max"}},
		{ID: "claude-sonnet-5-5", Label: "Claude Sonnet 5.5", Efforts: []string{"low", "medium", "high"}},
		{ID: "claude-haiku-4-5-20251001", Label: "Claude Haiku 4.5", Efforts: []string{"low"}},
		{ID: "claude-fable-5-1", Label: "Claude Fable 5.1", Efforts: []string{"medium", "high", "max"}},
	}
	m := &Manager{modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{Models: models}}}
	all := []string{"low", "medium", "high", "xhigh", "max"}
	cases := map[string][]string{
		"opus":             {"low", "medium", "high", "xhigh", "max"},
		"opus[1m]":         nil,
		"sonnet":           {"low", "medium", "high"},
		"haiku":            {"low"},
		"fable":            {"medium", "high", "max"},
		"claude-opus-5-5":  {"low", "medium", "high", "xhigh", "max"},
		"claude-opus-4-1":  {"low", "medium"},
		"claude-fable-5-1": {"medium", "high", "max"},
	}
	for model, allowed := range cases {
		for _, effort := range all {
			_, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				AgentConfig:    ports.AgentConfig{Model: model, Effort: effort},
				EffortOverride: true,
			}, domain.ProjectConfig{})
			want := containsString(allowed, effort)
			if model == "opus[1m]" {
				continue // not in catalog: rejected before effort is checked
			}
			if want && err != nil {
				t.Errorf("model %q effort %q: unexpected error %v", model, effort, err)
			}
			if !want && !errors.Is(err, ports.ErrUnsupportedEffort) {
				t.Errorf("model %q effort %q: error = %v, want ErrUnsupportedEffort", model, effort, err)
			}
		}
	}
}

func TestResolveAgentConfigAllowsUnreportedEffortsOnEndpointCatalog(t *testing.T) {
	for _, tc := range []struct {
		name           string
		harness        domain.AgentHarness
		source         string
		customEndpoint bool
		effort         string
		wantErr        bool
	}{
		{"codex configured", domain.HarnessCodex, "configured", true, "medium", false},
		{"codex provider endpoint", domain.HarnessCodex, "provider", true, "medium", false},
		{"claude configured valid", domain.HarnessClaudeCode, "configured", true, "medium", false},
		{"claude configured invalid", domain.HarnessClaudeCode, "configured", true, "turbo", true},
		{"non-endpoint provider empty efforts", domain.HarnessCodex, "provider", false, "medium", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &Manager{modelCatalog: tuningCatalog{
				catalog: ports.AgentModelCatalog{
					AgentID:        string(tc.harness),
					Source:         tc.source,
					CustomEndpoint: tc.customEndpoint,
					Models:         []ports.AgentModelInfo{{ID: "glm-5", Label: "glm-5", IsDefault: true}},
				},
			}}
			resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID:      "p",
				Kind:           domain.KindWorker,
				Harness:        tc.harness,
				AgentConfig:    ports.AgentConfig{Model: "glm-5", Effort: tc.effort},
				EffortOverride: true,
			}, domain.ProjectConfig{})
			if tc.wantErr {
				if !errors.Is(err, ports.ErrUnsupportedEffort) {
					t.Fatalf("err = %v, want ErrUnsupportedEffort", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if resolved.Effort != tc.effort {
				t.Fatalf("resolved.Effort = %q, want %q", resolved.Effort, tc.effort)
			}
		})
	}
}

// A Setup step runs with the time limit its first line sets, which never
// reaches the shell, and a step over it fails saying so.
func TestRunPostCreateUsesEachStepsTimeLimit(t *testing.T) {
	previous := scriptStepTimeoutUnit
	scriptStepTimeoutUnit = 100 * time.Millisecond
	t.Cleanup(func() { scriptStepTimeoutUnit = previous })
	workspace := t.TempDir()
	write := "echo ran > out.txt"
	slow := "sleep 2"
	if runtime.GOOS == "windows" {
		write = "echo ran> out.txt"
		slow = "ping -n 3 127.0.0.1 > NUL"
	}
	if err := runPostCreate(context.Background(), workspace, t.TempDir(), []string{"# ao-timeout: 30m\n" + write}, nil, nil); err != nil {
		t.Fatalf("a timed step failed: %v", err)
	}
	if output, err := os.ReadFile(filepath.Join(workspace, "out.txt")); err != nil || strings.TrimSpace(string(output)) != "ran" {
		t.Fatalf("the timed step did not run: %q %v", output, err)
	}
	// One "minute" is 100ms here: the step stops at its own limit.
	started := time.Now()
	err := runPostCreate(context.Background(), workspace, t.TempDir(), []string{"# ao-timeout: 1m\n" + slow}, nil, nil)
	if err == nil || !strings.Contains(err.Error(), "The project's Setup script stopped at step 1 after 1 minute, so the agent did not start.") || time.Since(started) > 1500*time.Millisecond {
		t.Fatalf("err = %v after %s, want the step stopped at its limit", err, time.Since(started))
	}
	// A long limit leaves the step running past the default one.
	if err := runPostCreate(context.Background(), workspace, t.TempDir(), []string{"# ao-timeout: 30m\n" + slow}, nil, nil); err != nil {
		t.Fatalf("a step under its own limit failed: %v", err)
	}
}

// A start that runs Setup also gets its steps' time limits.
func TestPostCreateBudgetCoversTheSetupSteps(t *testing.T) {
	if got := postCreateBudget(10*time.Minute, nil); got != 10*time.Minute {
		t.Fatalf("no setup = %s", got)
	}
	// A step without its own limit adds Setup's 30-minute default.
	if got := postCreateBudget(10*time.Minute, []string{"npm ci", " ", "# ao-timeout: 90m\nmake"}); got != 130*time.Minute {
		t.Fatalf("setup budget = %s", got)
	}
	// A typed limit, shorter than the default too, is the step's own.
	if got := postCreateBudget(10*time.Minute, []string{"# ao-timeout: 5m\nnpm ci", "make"}); got != 45*time.Minute {
		t.Fatalf("setup budget with a short step = %s", got)
	}
}

type deadlineProbeWorkspace struct {
	ports.Workspace
	budget time.Duration
}

func (w *deadlineProbeWorkspace) Create(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	if deadline, ok := ctx.Deadline(); ok {
		w.budget = time.Until(deadline)
	}
	return w.Workspace.Create(ctx, cfg)
}

// A REST spawn is not cut at the request's flat deadline: it runs under its
// budget plus its project's Setup step limits.
func TestRESTSpawnBudgetCoversItsSetupSteps(t *testing.T) {
	m, st, _, _ := newManager()
	probe := &deadlineProbeWorkspace{Workspace: m.workspace}
	m.workspace = probe
	project := st.projects["mer"]
	project.Config.PostCreate = []string{"# ao-timeout: 90m\nmake", "npm ci"}
	st.projects["mer"] = project
	var extended time.Duration
	ctx := ports.WithSpawnRequestBudget(context.Background(), time.Minute, func(total time.Duration) { extended = total })
	_, _, _, _ = m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if want := 121 * time.Minute; probe.budget < want-time.Minute || probe.budget > want {
		t.Fatalf("spawn budget = %s, want about %s (1m + 90m + 30m)", probe.budget, want)
	}
	if extended != 121*time.Minute+time.Second {
		t.Fatalf("request deadline extended to %s, want just past the spawn's own", extended)
	}
}

// A restore extends the request's budget by its Setup only when it recreates
// the worktree and so runs Setup; an ordinary restore that hangs keeps the
// request's ordinary budget.
func TestRESTRestoreExtendsItsBudgetOnlyWhenItRunsSetup(t *testing.T) {
	for _, tc := range []struct {
		name      string
		recreated bool
		want      time.Duration
	}{
		{"worktree kept", false, 0},
		{"worktree recreated", true, 91*time.Minute + time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _, _ := newManager()
			project := st.projects["mer"]
			project.Config.PostCreate = []string{"# ao-timeout: 90m\ntrue"}
			st.projects["mer"] = project
			workspace := t.TempDir()
			if tc.recreated {
				workspace = filepath.Join(workspace, "reclaimed")
			}
			seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: workspace, Branch: "ao/mer-1", AgentSessionID: "agent-x"})
			var extended time.Duration
			ctx := ports.WithSpawnRequestBudget(context.Background(), time.Minute, func(total time.Duration) { extended = total })
			_, _ = m.RestoreWithMode(ctx, "mer-1")
			if extended != tc.want {
				t.Fatalf("request budget extended to %s, want %s", extended, tc.want)
			}
		})
	}
}

func TestNativeHarnessSpawnPermissionDefault(t *testing.T) {
	for _, tc := range []struct {
		name                         string
		harness                      domain.AgentHarness
		project, role, request, want domain.PermissionMode
	}{
		{"native unset", domain.HarnessMastraCode, "", "", "", domain.PermissionModeDefault},
		{"explicit project auto", domain.HarnessMastraCode, domain.PermissionModeAuto, "", "", domain.PermissionModeAuto},
		{"explicit project bypass", domain.HarnessMastraCode, domain.PermissionModeBypassPermissions, "", "", domain.PermissionModeBypassPermissions},
		{"explicit role auto", domain.HarnessMastraCode, "", domain.PermissionModeAuto, "", domain.PermissionModeAuto},
		{"explicit role bypass", domain.HarnessMastraCode, "", domain.PermissionModeBypassPermissions, "", domain.PermissionModeBypassPermissions},
		{"explicit request auto", domain.HarnessMastraCode, "", "", domain.PermissionModeAuto, domain.PermissionModeAuto},
		{"explicit request bypass", domain.HarnessMastraCode, "", "", domain.PermissionModeBypassPermissions, domain.PermissionModeBypassPermissions},
		{"request native default wins", domain.HarnessMastraCode, domain.PermissionModeAuto, domain.PermissionModeBypassPermissions, domain.PermissionModeDefault, domain.PermissionModeDefault},
		{"codex unchanged", domain.HarnessCodex, "", "", "", domain.PermissionModeAuto},
		{"claude unchanged", domain.HarnessClaudeCode, "", "", "", domain.PermissionModeAuto},
	} {
		t.Run(tc.name, func(t *testing.T) {
			project := domain.ProjectConfig{
				AgentConfig: domain.AgentConfig{Permissions: tc.project},
				Worker:      domain.RoleOverride{AgentConfig: domain.AgentConfig{Permissions: tc.role}},
			}
			cfg := ports.SpawnConfig{
				Harness: tc.harness, Kind: domain.KindWorker,
				AgentConfig: ports.AgentConfig{Permissions: tc.request},
			}
			resolved := applySpawnAgentConfig(effectiveAgentConfig(cfg.Harness, cfg.Kind, project), cfg.AgentConfig)
			if resolved.Permissions != tc.want {
				t.Fatalf("resolved permissions = %q, want %q", resolved.Permissions, tc.want)
			}
			record := seedRecord(cfg, project, time.Unix(0, 0))
			if record.Metadata.Permissions != tc.want {
				t.Fatalf("persisted permissions = %q, want %q", record.Metadata.Permissions, tc.want)
			}
		})
	}
}

func TestRuntimeEnvInjectsAgentBrowserConfigOnRemoteHosts(t *testing.T) {
	manager := &Manager{
		dataDir:         "/data",
		agentBrowserURL: "http://127.0.0.1:8080",
		executable:      func() (string, error) { return filepath.Join("/opt", "aod", "ao"), nil },
		logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env := manager.runtimeEnv("mer-1", "mer", "", map[string]string{
		EnvAgentBrowserURL:   "http://hacked:1",
		EnvAgentBrowserToken: "project-secret",
	})
	if env[EnvAgentBrowserURL] != "http://127.0.0.1:8080" {
		t.Fatalf("agent browser url = %q, want daemon-configured service", env[EnvAgentBrowserURL])
	}
	// The token stays with the daemon: agents reach the browser only through
	// its approval gate.
	if value, ok := env[EnvAgentBrowserToken]; ok && value != "" {
		t.Fatalf("%s = %q reached the agent", EnvAgentBrowserToken, value)
	}
}

func TestRuntimeEnvOmitsAgentBrowserConfigOnDesktopHosts(t *testing.T) {
	manager := &Manager{
		dataDir:    "/data",
		executable: func() (string, error) { return filepath.Join("/opt", "aod", "ao"), nil },
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	env := manager.runtimeEnv("mer-1", "mer", "", map[string]string{
		EnvAgentBrowserURL:   "http://project-supplied:8080",
		EnvAgentBrowserToken: "project-secret",
	})
	if value, ok := env[EnvAgentBrowserURL]; ok && value != "" {
		t.Fatalf("%s = %q on a desktop host; project env must not select a remote browser", EnvAgentBrowserURL, value)
	}
	if value, ok := env[EnvAgentBrowserToken]; ok && value != "" {
		t.Fatalf("%s = %q on a desktop host", EnvAgentBrowserToken, value)
	}
}

// Telemetry permits only fixed family aliases; discovered and typed model
// IDs, including gateway IDs listed in a saved catalog, are bucketed.
func TestResolveAgentConfigRecordsOnlyCatalogModelsForTelemetry(t *testing.T) {
	listed := ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "claude-sonnet-5-5", Efforts: []string{"high"}}}}
	for _, tc := range []struct {
		name    string
		catalog tuningCatalog
		model   string
		want    string
	}{
		{"listed model", tuningCatalog{catalog: listed}, "claude-sonnet-5-5", "custom"},
		{"family alias", tuningCatalog{catalog: listed}, "opus", "opus"},
		{"typed model", tuningCatalog{catalog: listed}, "acme-internal/finetune-7", "custom"},
		{"unreadable catalog", tuningCatalog{err: errors.New("offline")}, "claude-sonnet-5-5", "custom"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &Manager{backgroundContext: context.Background(), modelCatalog: tc.catalog}
			ctx, trace := WithSpawnTrace(context.Background())
			if _, err := m.resolveAgentConfig(ctx, ports.SpawnConfig{
				Harness: domain.HarnessClaudeCode, AgentConfig: ports.AgentConfig{Model: tc.model},
			}, domain.ProjectConfig{}); err != nil {
				t.Fatal(err)
			}
			if got := trace.Facts().Model; got != tc.want {
				t.Fatalf("telemetry model = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestResolveAgentConfigBucketsDiscoveredGatewayModels(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex} {
		t.Run(string(harness), func(t *testing.T) {
			catalog := ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "acme-secret/finetune-7", Efforts: []string{"high"}}}}
			m := &Manager{backgroundContext: context.Background(), modelCatalog: tuningCatalog{catalog: catalog}}
			ctx, trace := WithSpawnTrace(t.Context())
			if _, err := m.resolveAgentConfig(ctx, ports.SpawnConfig{Harness: harness, AgentConfig: ports.AgentConfig{Model: "acme-secret/finetune-7", Effort: "high"}}, domain.ProjectConfig{}); err != nil {
				t.Fatal(err)
			}
			if got := trace.Facts().Model; got != "custom" {
				t.Fatalf("discovered gateway model = %q, want custom", got)
			}
		})
	}
}

func TestSpawnModelTelemetryUsesOnlyFixedAliases(t *testing.T) {
	for _, tc := range []struct{ model, want string }{
		{"opus", "opus"}, {" SONNET[1m] ", "sonnet[1m]"},
		{"haiku", "haiku"}, {"fable", "fable"},
		{"opus[internal-project]", "custom"}, {"claude-opus-5-5", "custom"},
		{"gpt-6-sol", "custom"}, {"/private/acme/model", "custom"},
	} {
		ctx, trace := WithSpawnTrace(t.Context())
		NoteSpawnModel(ctx, tc.model, true)
		if got := trace.Facts().Model; got != tc.want {
			t.Errorf("model %q = %q, want %q", tc.model, got, tc.want)
		}
	}
}

func TestOrchestratorProviderDefaultDoesNotInheritSharedModel(t *testing.T) {
	cfg := domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "shared-model"}}
	cfg.Orchestrator = domain.RoleOverride{Harness: domain.HarnessClaudeCode, AgentConfig: domain.AgentConfig{DefaultModel: true}}
	if got := effectiveAgentConfig(domain.HarnessClaudeCode, domain.KindOrchestrator, cfg); got.Model != "" {
		t.Fatalf("orchestrator inherited %q", got.Model)
	}
	if got := effectiveAgentConfig(domain.HarnessClaudeCode, domain.KindWorker, cfg); got.Model != "shared-model" {
		t.Fatalf("worker model changed to %q", got.Model)
	}
}
