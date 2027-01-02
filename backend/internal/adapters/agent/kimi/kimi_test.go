package kimi

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestManifest(t *testing.T) {
	m := (&Plugin{}).Manifest()
	if m.ID != "kimi" {
		t.Fatalf("ID = %q, want kimi", m.ID)
	}
	if m.Name != "Kimi" {
		t.Fatalf("Name = %q, want Kimi", m.Name)
	}
	hasAgent := false
	for _, c := range m.Capabilities {
		if c == adapters.CapabilityAgent {
			hasAgent = true
		}
	}
	if !hasAgent {
		t.Fatal("missing CapabilityAgent")
	}
}

func TestKimiBinarySpecIncludesSelfManagedInstallPath(t *testing.T) {
	want := []string{".kimi-code", "bin", "kimi"}
	for _, path := range kimiBinarySpec.UnixHomePaths {
		if reflect.DeepEqual(path, want) {
			return
		}
	}
	t.Fatalf("UnixHomePaths = %#v, want %v", kimiBinarySpec.UnixHomePaths, want)
}

func TestGetConfigSpecAdvertisesModelField(t *testing.T) {
	spec, err := (&Plugin{}).GetConfigSpec(context.Background())
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(spec.Fields) != 1 {
		t.Fatalf("expected 1 field, got %d", len(spec.Fields))
	}
	if spec.Fields[0].Key != "model" || spec.Fields[0].Type != ports.ConfigFieldString {
		t.Fatalf("field = %#v, want model/string", spec.Fields[0])
	}
}

func TestGetLaunchCommandAppendsModelFlagWhenConfigured(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Config: ports.AgentConfig{Model: "k2.5"},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"kimi", "--model", "k2.5"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

func TestGetLaunchCommandOmitsModelFlagWhenBlank(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Config: ports.AgentConfig{Model: "   "},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"kimi"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

func TestGetLaunchCommandModelFlagComposesWithApprovalFlags(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Config:      ports.AgentConfig{Model: "k2.5"},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"kimi", "-y", "--model", "k2.5"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

// Kimi Code 2.2 accepts model overrides alongside exact session resume.
func TestGetRestoreCommandPreservesModelOverride(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}
	cmd, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Session: ports.SessionRef{
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "01HZABC"},
		},
		Config: ports.AgentConfig{Model: "k2.5"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		t.Fatal("ok=false, want true")
	}
	want := []string{"kimi", "--model", "k2.5", "--session", "01HZABC"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

func TestGetPromptDeliveryStrategy(t *testing.T) {
	s, err := (&Plugin{}).GetPromptDeliveryStrategy(context.Background(), ports.LaunchConfig{})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if s != ports.PromptDeliveryAfterStart {
		t.Fatalf("strategy = %q, want %q", s, ports.PromptDeliveryAfterStart)
	}
}

func TestPromptReadinessHints(t *testing.T) {
	hints, err := (&Plugin{}).PromptReadinessHints(context.Background(), ports.LaunchConfig{})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if hints.InitialDelay != 750*time.Millisecond || hints.PollInterval != 200*time.Millisecond || hints.Timeout != 90*time.Second || hints.Lines != 80 {
		t.Fatalf("hints = %#v", hints)
	}
	if !reflect.DeepEqual(hints.Patterns, []string{"│ >"}) {
		t.Fatalf("patterns = %#v, want Kimi composer prompt", hints.Patterns)
	}
}

// Kimi prompt mode is non-interactive, so AO launches the TUI and lets the
// session manager inject the task after startup. Because the prompt is not
// carried with `-p`, approval flags remain valid for prompted workers.
func TestGetLaunchCommandInteractiveMapsPermissionModes(t *testing.T) {
	tests := []struct {
		name       string
		mode       ports.PermissionMode
		prompt     string
		want       []string
		wantAbsent string
	}{
		{"default omits flag", ports.PermissionModeDefault, "fix it", []string{"kimi"}, "--auto"},
		{"empty omits flag", "", "fix it", []string{"kimi"}, "--auto"},
		{"accept edits", ports.PermissionModeAcceptEdits, "-add a health check", []string{"kimi", "--auto"}, "-y"},
		{"auto", ports.PermissionModeAuto, "fix it", []string{"kimi", "--auto"}, "-y"},
		{"bypass", ports.PermissionModeBypassPermissions, "fix it", []string{"kimi", "-y"}, "--auto"},
		{"promptless interactive", ports.PermissionModeAuto, "", []string{"kimi", "--auto"}, "-p"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := &Plugin{resolvedBinary: "kimi"}
			cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{Permissions: tt.mode, Prompt: tt.prompt})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(cmd, tt.want) {
				t.Fatalf("cmd = %#v, want %#v", cmd, tt.want)
			}
			for _, arg := range cmd {
				if arg == "-p" || arg == "--prompt" {
					t.Fatalf("cmd = %#v unexpectedly uses non-interactive prompt mode", cmd)
				}
				if tt.wantAbsent != "" && arg == tt.wantAbsent {
					t.Fatalf("cmd = %#v unexpectedly contains %q", cmd, tt.wantAbsent)
				}
			}
		})
	}
}

func TestGetLaunchCommandIgnoresSystemPrompt(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SystemPrompt:     "follow repo rules",
		SystemPromptFile: "/tmp/system.md",
		Prompt:           "do the thing",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Kimi has no documented system-prompt flag, and prompted tasks are injected
	// after startup rather than through non-interactive `-p`.
	want := []string{"kimi"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

// Kimi docs: `--yolo` and `--auto` cannot be used together with `--continue`
// or `--session` — resumed sessions inherit the approval settings of the
// original session — so the restore path must not emit approval flags
// regardless of the requested AO PermissionMode.
func TestGetRestoreCommand(t *testing.T) {
	modes := []ports.PermissionMode{
		ports.PermissionModeDefault,
		"",
		ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto,
		ports.PermissionModeBypassPermissions,
	}

	for _, mode := range modes {
		t.Run(string(mode), func(t *testing.T) {
			p := &Plugin{resolvedBinary: "kimi"}
			cmd, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{
				Session: ports.SessionRef{
					Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "01HZABC"},
				},
				Permissions: mode,
			})
			if err != nil {
				t.Fatal(err)
			}
			if !ok {
				t.Fatal("ok=false, want true")
			}

			want := []string{"kimi"}
			switch mode {
			case ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
				want = append(want, "--auto")
			case ports.PermissionModeBypassPermissions:
				want = append(want, "-y")
			}
			want = append(want, "--session", "01HZABC")
			if !reflect.DeepEqual(cmd, want) {
				t.Fatalf("cmd = %#v, want %#v", cmd, want)
			}

		})
	}
}

func TestGetRestoreCommandNoID(t *testing.T) {
	p := &Plugin{resolvedBinary: "kimi"}

	cases := []struct {
		name string
		ref  ports.SessionRef
	}{
		{"empty session ref", ports.SessionRef{}},
		{"empty metadata", ports.SessionRef{Metadata: map[string]string{}}},
		{"blank agent session metadata", ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "   "}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: tc.ref})
			if err != nil {
				t.Fatal(err)
			}
			if ok {
				t.Fatal("ok=true with no agentSessionId, want false")
			}
			if cmd != nil {
				t.Fatalf("cmd = %#v, want nil", cmd)
			}
		})
	}
}

func TestGetAgentHooksInstallsSystemPromptInstructions(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		SystemPrompt:  "follow AO rules\n",
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	path := kimiInstructionsPath(workspace)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		kimiInstructionsSentinel,
		"# Agent Orchestrator Session Instructions",
		"follow AO rules",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions missing %q:\n%s", want, text)
		}
	}

	gitignore, err := os.ReadFile(filepath.Join(workspace, kimiInstructionsDirName, ".gitignore"))
	if err != nil {
		t.Fatalf("read gitignore: %v", err)
	}
	if !strings.Contains(string(gitignore), "/AGENTS.md\n") {
		t.Fatalf("gitignore does not ignore AGENTS.md:\n%s", gitignore)
	}
}

func TestPrepareACPInstructionsHonorsCanceledContextBeforeFilesystemWrites(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := PrepareACPInstructions(ctx, workspace, "AO worker instructions")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("PrepareACPInstructions error = %v, want context.Canceled", err)
	}
	if _, statErr := os.Stat(filepath.Join(workspace, kimiInstructionsDirName)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("Kimi instruction directory was created after cancellation: %v", statErr)
	}
}

func TestKimiInstructionsPathUsesProviderDiscoveredDirectory(t *testing.T) {
	workspace := t.TempDir()
	got := kimiInstructionsPath(workspace)
	want := filepath.Join(workspace, ".kimi", "AGENTS.md")
	if got != want {
		t.Fatalf("kimiInstructionsPath = %q, want provider-discovered path %q", got, want)
	}
}

func TestGetAgentHooksInstallsKimiConfigHooksWithoutSystemPrompt(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	configPath := filepath.Join(kimiHome, "config.toml")
	existing := `default_model = "kimi-code/kimi-for-coding"

[[hooks]]
event = "Notification"
matcher = "task\\.completed"
command = "notify-send done"
timeout = 7
`
	if err := os.WriteFile(configPath, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		`default_model = "kimi-code/kimi-for-coding"`,
		`command = "notify-send done"`,
		kimiHooksSentinelStart,
		`event = "SessionStart"`,
		`matcher = "startup"`,
		`command = "ao hooks kimi session-start"`,
		`event = "UserPromptSubmit"`,
		`command = "ao hooks kimi user-prompt-submit"`,
		`event = "PreToolUse"`,
		`command = "ao hooks kimi pre-tool-use"`,
		`event = "PostToolUse"`,
		`command = "ao hooks kimi post-tool-use"`,
		`event = "PostToolUseFailure"`,
		`command = "ao hooks kimi post-tool-use-failure"`,
		`event = "PermissionRequest"`,
		`command = "ao hooks kimi permission-request"`,
		`event = "PermissionResult"`,
		`command = "ao hooks kimi permission-resolved"`,
		`event = "Stop"`,
		`command = "ao hooks kimi stop"`,
		`event = "StopFailure"`,
		`command = "ao hooks kimi stop-failure"`,
		`event = "SubagentStart"`,
		`command = "ao hooks kimi subagent-start"`,
		`event = "SubagentStop"`,
		`command = "ao hooks kimi subagent-stop"`,
		kimiHooksSentinelEnd,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("config missing %q:\n%s", want, text)
		}
	}
	if _, err := os.Stat(kimiInstructionsPath(workspace)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("instructions path err = %v, want not exist", err)
	}
}

// A provider error (an invalid API key, a rate limit) ends a Kimi turn through
// StopFailure, never Stop. A managed block written before AO installed it must
// gain it on the next rewrite, or those sessions keep reading "working".
func TestGetAgentHooksAddsStopFailureToLegacyManagedBlock(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, t.TempDir())
	configPath := filepath.Join(kimiHome, "config.toml")
	legacy := `default_model = "kimi-code/kimi-for-coding"

` + kimiHooksSentinelStart + `

[[hooks]]
event = "SessionStart"
matcher = "startup"
command = "ao hooks kimi session-start"
timeout = 5

[[hooks]]
event = "UserPromptSubmit"
command = "ao hooks kimi user-prompt-submit"
timeout = 5

[[hooks]]
event = "PermissionRequest"
command = "ao hooks kimi permission-request"
timeout = 5

[[hooks]]
event = "Stop"
command = "ao hooks kimi stop"
timeout = 5

` + kimiHooksSentinelEnd + `

[[hooks]]
event = "Notification"
command = "notify-send done"
`
	if err := os.WriteFile(configPath, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	text := string(data)
	for want, count := range map[string]int{
		kimiHooksSentinelStart:                        1,
		`event = "Stop"`:                              1,
		`command = "ao hooks kimi stop"`:              1,
		`event = "StopFailure"`:                       1,
		`command = "ao hooks kimi stop-failure"`:      1,
		`default_model = "kimi-code/kimi-for-coding"`: 1,
		`command = "notify-send done"`:                1,
	} {
		if got := strings.Count(text, want); got != count {
			t.Fatalf("count of %q = %d, want %d:\n%s", want, got, count, text)
		}
	}
}

func TestGetAgentHooksSeedsAOManagedConfigFromUserKimiConfig(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	userConfig := `api_key = "user-key"
default_model = "kimi-code/kimi-for-coding"
`
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		`api_key = "user-key"`,
		`default_model = "kimi-code/kimi-for-coding"`,
		`command = "ao hooks kimi session-start"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("AO config missing %q:\n%s", want, text)
		}
	}
	source, err := os.ReadFile(filepath.Join(userHome, "config.toml"))
	if err != nil {
		t.Fatalf("read source config: %v", err)
	}
	if string(source) != userConfig {
		t.Fatalf("source config mutated:\n%s", source)
	}
}

const kimiOAuthUserConfig = `default_model = "kimi-code/kimi-for-coding"

[providers."managed:kimi-code"]
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"
`

func TestGetAgentHooksSeedsAOManagedConfigFromOAuthUserKimiHome(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	userCredentials := []byte(`{"refresh_token":"user-refresh"}`)
	writeKimiOAuthProfile(t, userHome, userCredentials)

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	assertKimiOAuthProfileSeeded(t, userHome, aoHome, userCredentials, userCredentials)
}

func TestGetAgentHooksSeedsCredentialReferencedByOAuthConfig(t *testing.T) {
	for _, tc := range []struct {
		name               string
		writeDefaultSource bool
	}{
		{name: "scoped credential only"},
		{name: "scoped and unrelated default credentials", writeDefaultSource: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			userHome := t.TempDir()
			aoHome := t.TempDir()
			t.Setenv(kimiCodeHomeEnv, userHome)

			const scopedName = "kimi-code-env-a1b2c3"
			userConfig := strings.Replace(
				kimiOAuthUserConfig,
				`key = "oauth/kimi-code"`,
				`key = "oauth/`+scopedName+`"`,
				1,
			)
			if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
				t.Fatal(err)
			}
			credentialsDir := filepath.Join(userHome, "credentials")
			if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
				t.Fatal(err)
			}
			scopedCredentials := []byte(`{"refresh_token":"scoped-refresh"}`)
			if err := os.WriteFile(filepath.Join(credentialsDir, scopedName+".json"), scopedCredentials, 0o600); err != nil {
				t.Fatal(err)
			}
			if tc.writeDefaultSource {
				if err := os.WriteFile(
					filepath.Join(credentialsDir, "kimi-code.json"),
					[]byte(`{"access_token":"unrelated-default"}`),
					0o600,
				); err != nil {
					t.Fatal(err)
				}
			}

			if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
				WorkspacePath: workspace,
				Env:           map[string]string{kimiCodeHomeEnv: aoHome},
			}); err != nil {
				t.Fatalf("GetAgentHooks err = %v", err)
			}

			config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
			if err != nil {
				t.Fatalf("read AO config: %v", err)
			}
			if !strings.Contains(string(config), `default_model = "kimi-code/kimi-for-coding"`) {
				t.Fatalf("AO config did not seed the scoped OAuth profile:\n%s", config)
			}
			targetScopedPath := filepath.Join(aoHome, "credentials", scopedName+".json")
			gotCredentials, err := os.ReadFile(targetScopedPath)
			if err != nil {
				t.Fatalf("read AO scoped credentials: %v", err)
			}
			if string(gotCredentials) != string(scopedCredentials) {
				t.Fatalf("AO scoped credentials = %s, want %s", gotCredentials, scopedCredentials)
			}
			if tc.writeDefaultSource {
				// A user signed in to Kimi shares their whole store with AO's Kimi.
				assertKimiCredentialsShared(t, userHome, aoHome)
			} else if _, err := os.Stat(filepath.Join(aoHome, "credentials", "kimi-code.json")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("unreferenced default AO credential stat err = %v, want not exist", err)
			}
		})
	}
}

// Chat runs in AO's Kimi home, so the scoped credential AO shares also needs
// the provider table that points at it; otherwise Kimi reports auth required.
func TestShareCredentialsSeedsProviderForScopedOAuthLogin(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)

	const scopedName = "kimi-code-env-a1b2c3"
	userConfig := strings.Replace(
		kimiOAuthUserConfig,
		`key = "oauth/kimi-code"`,
		`key = "oauth/`+scopedName+`"`,
		1,
	)
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	userCredentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(userCredentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userCredentialsDir, scopedName+".json"), []byte(`{"refresh_token":"scoped-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	assertKimiCredentialsShared(t, userHome, aoHome)

	config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(config)
	for _, want := range []string{
		"[providers.",
		"managed:kimi-code",
		"oauth/" + scopedName,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("AO config missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "[[hooks]]") {
		t.Fatalf("AO config copied user hooks:\n%s", text)
	}

	if err := os.WriteFile(filepath.Join(aoHome, "credentials", scopedName+".json"), []byte(`{"refresh_token":"renewed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(userCredentialsDir, scopedName+".json")); string(got) != `{"refresh_token":"renewed"}` {
		t.Fatalf("user credentials = %s, want the renewed token", got)
	}
}

func TestShareCredentialsToleratesMalformedCredentials(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)

	const badName = "kimi-code-env-bad"
	userConfig := kimiOAuthUserConfig + `
[providers."broken"]
api_key = ""

[providers."broken".oauth]
storage = "file"
key = "oauth/` + badName + `"
`
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	userCredentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(userCredentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{
		"kimi-code.json":  `{"refresh_token":"valid-refresh"}`,
		badName + ".json": `{not-json`,
	} {
		if err := os.WriteFile(filepath.Join(userCredentialsDir, name), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	assertKimiCredentialsShared(t, userHome, aoHome)
	config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(config)
	if !strings.Contains(text, "managed:kimi-code") {
		t.Fatalf("AO config missing the usable provider:\n%s", text)
	}
	if strings.Contains(text, "broken") {
		t.Fatalf("AO config included a provider without a usable credential:\n%s", text)
	}
}

func TestShareCredentialsKeepsManagedHooksAfterProviderTables(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	writeKimiOAuthProfile(t, userHome, []byte(`{"refresh_token":"user-refresh"}`))

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	existing := `[providers."old"]
api_key = ""

` + kimiHooksConfigBlock()
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(config)
	if got := strings.Count(text, kimiHooksSentinelStart); got != 1 {
		t.Fatalf("managed hook start sentinel count = %d, want 1:\n%s", got, text)
	}
	if got := strings.Count(text, `command = "ao hooks kimi stop"`); got != 1 {
		t.Fatalf("managed stop hook count = %d, want 1:\n%s", got, text)
	}
	if !strings.Contains(text, `[providers."old"]`) {
		t.Fatalf("AO config dropped an unrelated provider table:\n%s", text)
	}
}

func TestGetAgentHooksSeedsConfigAfterProviderOnlyChatSeed(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	userConfig := kimiOAuthUserConfig
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsPath := filepath.Join(userHome, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(credentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credentialsPath, []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}
	aoHome := kimiCodeHomeDir(dataDir)
	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(config)
	for _, want := range []string{
		`default_model = "kimi-code/kimi-for-coding"`,
		`[models."kimi-code/kimi-for-coding"]`,
		`command = "ao hooks kimi session-start"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("AO config missing %q after terminal setup:\n%s", want, text)
		}
	}
}

func TestShareCredentialsHandlesInlineProviders(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)

	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(kimiOAuthUserConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	inline := `providers = { custom = { type = "openai", base_url = "https://example.test", api_key = "custom-key" } }
`
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(inline), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}
	config, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	var parsed map[string]any
	if err := toml.Unmarshal(config, &parsed); err != nil {
		t.Fatalf("AO config is invalid TOML: %v\n%s", err, config)
	}
	providers, _ := parsed["providers"].(map[string]any)
	if _, ok := providers["custom"]; !ok {
		t.Fatalf("AO config dropped the inline custom provider:\n%s", config)
	}
	if _, ok := providers["managed:kimi-code"]; !ok {
		t.Fatalf("AO config missing the shared OAuth provider:\n%s", config)
	}
}

func TestShareCredentialsIgnoresUnreadableSourceConfig(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(`providers = { broken = `), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsPath := filepath.Join(userHome, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(credentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credentialsPath, []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v, want the unreadable config ignored", err)
	}
	aoHome := kimiCodeHomeDir(dataDir)
	assertKimiCredentialsShared(t, userHome, aoHome)
}

func TestGetAgentHooksWritesSeedThatAlreadyHasManagedHooks(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	source := kimiOAuthUserConfig + kimiHooksConfigBlock()
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsPath := filepath.Join(userHome, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(credentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credentialsPath, []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	if !strings.Contains(string(data), `default_model = "kimi-code/kimi-for-coding"`) {
		t.Fatalf("AO config did not seed the source:\n%s", data)
	}
}

func TestShareCredentialsReplacesChangedProvider(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	writeProvider := func(key, providerType string) {
		config := `default_model = "kimi-code/kimi-for-coding"

[providers."managed:kimi-code"]
type = "` + providerType + `"

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/` + key + `"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"
`
		if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeCredentials := func(name string) {
		dir := filepath.Join(userHome, "credentials")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name+".json"), []byte(`{"refresh_token":"refresh"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeProvider("kimi-code-env-one", "openai")
	writeCredentials("kimi-code-env-one")
	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	writeProvider("kimi-code-env-two", "anthropic")
	writeCredentials("kimi-code-env-two")
	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	var parsed map[string]any
	if err := toml.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("AO config is invalid TOML: %v\n%s", err, data)
	}
	providers, _ := parsed["providers"].(map[string]any)
	managed, _ := providers["managed:kimi-code"].(map[string]any)
	if got := managed["type"]; got != "anthropic" {
		t.Fatalf("provider type = %v, want anthropic:\n%s", got, data)
	}
	oauth, _ := managed["oauth"].(map[string]any)
	if got := oauth["key"]; got != "oauth/kimi-code-env-two" {
		t.Fatalf("oauth key = %v, want the new key:\n%s", got, data)
	}
	if got := strings.Count(string(data), "[providers]"); got > 1 {
		t.Fatalf("parent provider table count = %d, want at most 1:\n%s", got, data)
	}
}

func TestShareCredentialsReplacesSpacedProviderHeader(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(kimiOAuthUserConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	spaced := `[ providers."managed:kimi-code" ]
api_key = ""

[ providers."managed:kimi-code".oauth ]
storage = "file"
key = "oauth/stale"
`
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(spaced), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	var parsed map[string]any
	if err := toml.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("AO config is invalid TOML: %v\n%s", err, data)
	}
	if strings.Contains(string(data), "oauth/stale") {
		t.Fatalf("AO config kept the stale provider table:\n%s", data)
	}
	if !strings.Contains(string(data), "oauth/kimi-code") {
		t.Fatalf("AO config missing the shared provider:\n%s", data)
	}
}

func TestShareCredentialsIgnoresProviderHeaderInMultilineString(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	sourceConfig := func(providerType string) string {
		return `default_model = "kimi-code/kimi-for-coding"

[providers."custom"]
type = "openai"
base_url = "https://example.test"

[providers."custom".env]
CONFIG = '''
[providers."managed:kimi-code"]
value = "keep"
'''

[providers."managed:kimi-code"]
type = "` + providerType + `"

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"
`
	}
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(sourceConfig("openai")), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(sourceConfig("openai")), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(sourceConfig("anthropic")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	var parsed map[string]any
	if err := toml.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("AO config is invalid TOML: %v\n%s", err, data)
	}
	providers, _ := parsed["providers"].(map[string]any)
	managed, _ := providers["managed:kimi-code"].(map[string]any)
	if got := managed["type"]; got != "anthropic" {
		t.Fatalf("provider type = %v, want anthropic:\n%s", got, data)
	}
	custom, _ := providers["custom"].(map[string]any)
	env, _ := custom["env"].(map[string]any)
	if got, _ := env["CONFIG"].(string); !strings.Contains(got, `[providers."managed:kimi-code"]`) {
		t.Fatalf("multiline string was corrupted:\n%s", data)
	}
}

func TestShareCredentialsIgnoresTripleQuoteInsideBasicString(t *testing.T) {
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	configFor := func(providerType string) string {
		return `[providers."managed:kimi-code"]
type = "` + providerType + `"
api_key = "x'''y"

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"

` + kimiHooksConfigBlock()
	}
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(configFor("openai")), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(configFor("openai")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(configFor("anthropic")), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	var parsed map[string]any
	if err := toml.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("AO config is invalid TOML: %v\n%s", err, data)
	}
	providers, _ := parsed["providers"].(map[string]any)
	managed, _ := providers["managed:kimi-code"].(map[string]any)
	if got := managed["type"]; got != "anthropic" {
		t.Fatalf("provider type = %v, want anthropic:\n%s", got, data)
	}
	if _, ok := parsed["models"].(map[string]any); !ok {
		t.Fatalf("AO config lost the models table:\n%s", data)
	}
	if got := strings.Count(string(data), kimiHooksSentinelStart); got != 1 {
		t.Fatalf("managed hook start sentinel count = %d, want 1:\n%s", got, data)
	}
}

func TestShareCredentialsIgnoresProviderSeedWriteFailure(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("read-only directory permissions do not block root writes")
	}
	userHome := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(kimiOAuthUserConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsDir := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(credentialsDir, filepath.Join(aoHome, "credentials")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(aoHome, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(aoHome, 0o700) })

	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v, want best-effort seed write failure ignored", err)
	}
	if !strings.Contains(logs.String(), "failed to write seeded provider config") {
		t.Fatalf("expected warning log for failed provider seed write, got:\n%s", logs.String())
	}
}

func TestShareCredentialsReplacesComplexStaleProviderShapes(t *testing.T) {
	cases := []struct {
		name           string
		staleAOConfig  string
		wantRemovedSub string
	}{
		{
			name: "multiline_array_starting_with_bracket",
			staleAOConfig: `[providers."managed:kimi-code"]
type = "openai"
headers = [
["a", "b"],
]

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/stale"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"

` + kimiHooksConfigBlock(),
			wantRemovedSub: "oauth/stale",
		},
		{
			name: "dotted_keys_under_providers",
			staleAOConfig: `[providers]
"managed:kimi-code".type = "openai"
"managed:kimi-code".oauth.storage = "file"
"managed:kimi-code".oauth.key = "oauth/stale"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"

` + kimiHooksConfigBlock(),
			wantRemovedSub: "oauth/stale",
		},
		{
			name: "inline_value_under_providers",
			staleAOConfig: `[providers]
"managed:kimi-code" = { type = "openai", oauth = { storage = "file", key = "oauth/stale" } }

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"

` + kimiHooksConfigBlock(),
			wantRemovedSub: "oauth/stale",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			userHome := t.TempDir()
			dataDir := t.TempDir()
			t.Setenv(kimiCodeHomeEnv, userHome)
			if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(kimiOAuthUserConfig), 0o600); err != nil {
				t.Fatal(err)
			}
			credentialsDir := filepath.Join(userHome, "credentials")
			if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(credentialsDir, "kimi-code.json"), []byte(`{"refresh_token":"user-refresh"}`), 0o600); err != nil {
				t.Fatal(err)
			}

			aoHome := kimiCodeHomeDir(dataDir)
			if err := os.MkdirAll(aoHome, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(tc.staleAOConfig), 0o600); err != nil {
				t.Fatal(err)
			}

			if err := ShareCredentials(dataDir); err != nil {
				t.Fatalf("ShareCredentials err = %v", err)
			}

			data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
			if err != nil {
				t.Fatalf("read AO config: %v", err)
			}
			var parsed map[string]any
			if err := toml.Unmarshal(data, &parsed); err != nil {
				t.Fatalf("AO config is invalid TOML: %v\n%s", err, data)
			}
			if strings.Contains(string(data), tc.wantRemovedSub) {
				t.Fatalf("AO config kept stale provider value:\n%s", data)
			}
			providers, _ := parsed["providers"].(map[string]any)
			managed, _ := providers["managed:kimi-code"].(map[string]any)
			oauth, _ := managed["oauth"].(map[string]any)
			if got := oauth["key"]; got != "oauth/kimi-code" {
				t.Fatalf("oauth key = %v, want oauth/kimi-code:\n%s", got, data)
			}
			if _, ok := parsed["models"].(map[string]any); !ok {
				t.Fatalf("AO config lost the models table:\n%s", data)
			}
			if got := strings.Count(string(data), kimiHooksSentinelStart); got != 1 {
				t.Fatalf("managed hook start sentinel count = %d, want 1:\n%s", got, data)
			}
		})
	}
}

func TestGetAgentHooksReseedsHookOnlyAOManagedConfigFromOAuthUserKimiHome(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	userCredentials := []byte(`{"access_token":"user-access"}`)
	aoCredentials := []byte(`{"refresh_token":"ao-refresh"}`)
	writeKimiOAuthProfile(t, userHome, userCredentials)
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(kimiHooksConfigBlock()), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsPath := filepath.Join(aoHome, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(credentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credentialsPath, aoCredentials, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	// AO's stale copy gives way to the user's own login.
	assertKimiOAuthProfileSeeded(t, userHome, aoHome, userCredentials, userCredentials)
	assertKimiCredentialsShared(t, userHome, aoHome)
}

func writeKimiOAuthProfile(t *testing.T, home string, credentials []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(kimiOAuthUserConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	credentialsPath := filepath.Join(home, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(credentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credentialsPath, credentials, 0o600); err != nil {
		t.Fatal(err)
	}
}

func assertKimiOAuthProfileSeeded(
	t *testing.T,
	userHome, aoHome string,
	userCredentials, wantAOCredentials []byte,
) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		`default_model = "kimi-code/kimi-for-coding"`,
		`[providers."managed:kimi-code".oauth]`,
		`[models."kimi-code/kimi-for-coding"]`,
		`command = "ao hooks kimi session-start"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("AO config missing %q:\n%s", want, text)
		}
	}
	if got := strings.Count(text, kimiHooksSentinelStart); got != 1 {
		t.Fatalf("managed hook block count = %d, want 1:\n%s", got, text)
	}

	credentials, err := os.ReadFile(filepath.Join(aoHome, "credentials", "kimi-code.json"))
	if err != nil {
		t.Fatalf("read AO credentials: %v", err)
	}
	if string(credentials) != string(wantAOCredentials) {
		t.Fatalf("AO credentials = %s, want %s", credentials, wantAOCredentials)
	}

	sourceConfig, err := os.ReadFile(filepath.Join(userHome, "config.toml"))
	if err != nil {
		t.Fatalf("read source config: %v", err)
	}
	if string(sourceConfig) != kimiOAuthUserConfig {
		t.Fatalf("source config mutated:\n%s", sourceConfig)
	}
	sourceCredentials, err := os.ReadFile(filepath.Join(userHome, "credentials", "kimi-code.json"))
	if err != nil {
		t.Fatalf("read source credentials: %v", err)
	}
	if string(sourceCredentials) != string(userCredentials) {
		t.Fatalf("source credentials mutated: %s", sourceCredentials)
	}
}

func TestGetAgentHooksSeedsAOManagedCredentialsFromUserKimiHome(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	userCredentials := []byte(`{"access_token":"user-token","refresh_token":"refresh-token"}`)
	userCredentialsPath := filepath.Join(userHome, "credentials", "kimi-code.json")
	if err := os.MkdirAll(filepath.Dir(userCredentialsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(userCredentialsPath, userCredentials, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	targetPath := filepath.Join(aoHome, "credentials", "kimi-code.json")
	got, err := os.ReadFile(targetPath)
	if err != nil {
		t.Fatalf("read AO credentials: %v", err)
	}
	if string(got) != string(userCredentials) {
		t.Fatalf("AO credentials = %s, want %s", got, userCredentials)
	}
	info, err := os.Stat(targetPath)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := info.Mode().Perm(), os.FileMode(0o600); got != want {
		t.Fatalf("AO credentials permissions = %o, want %o", got, want)
	}
}

// Kimi renews its 15-minute tokens with a rotating refresh token, so a copy
// seeded once went stale and could not sign in. AO's Kimi shares the user's.
func TestGetAgentHooksSharesTheUsersKimiLoginInPlaceOfAStaleCopy(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	for path, data := range map[string][]byte{
		filepath.Join(userHome, "credentials", "kimi-code.json"): []byte(`{"access_token":"user-token"}`),
		filepath.Join(aoHome, "credentials", "kimi-code.json"):   []byte(`{"access_token":"ao-token"}`),
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	targetPath := filepath.Join(aoHome, "credentials", "kimi-code.json")
	got, err := os.ReadFile(targetPath)
	if err != nil {
		t.Fatalf("read AO credentials: %v", err)
	}
	if want := `{"access_token":"user-token"}`; string(got) != want {
		t.Fatalf("AO credentials = %s, want %s", got, want)
	}
	assertKimiCredentialsShared(t, userHome, aoHome)
	// A token Kimi renews in AO's home is the user's too.
	if err := os.WriteFile(targetPath, []byte(`{"access_token":"renewed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if mine, _ := os.ReadFile(filepath.Join(userHome, "credentials", "kimi-code.json")); string(mine) != `{"access_token":"renewed"}` {
		t.Fatalf("user credentials = %s, want the renewed token", mine)
	}
}

// Where no link can be made, the copy follows a newer login.
func TestSeedKimiCredentialReplacesAnOlderCopy(t *testing.T) {
	dir := t.TempDir()
	source, target := filepath.Join(dir, "user.json"), filepath.Join(dir, "ao", "kimi-code.json")
	for path, data := range map[string]string{source: `{"access_token":"new"}`, target: `{"access_token":"old"}`} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	older := time.Now().Add(-time.Hour)
	if err := os.Chtimes(target, older, older); err != nil {
		t.Fatal(err)
	}
	if err := seedKimiCredential(source, target); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(target); string(got) != `{"access_token":"new"}` {
		t.Fatalf("copy = %s, want the newer login", got)
	}
	// A copy newer than the login, as one Kimi renewed itself, is kept.
	if err := os.WriteFile(target, []byte(`{"access_token":"renewed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(source, older, older); err != nil {
		t.Fatal(err)
	}
	if err := seedKimiCredential(source, target); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(target); string(got) != `{"access_token":"renewed"}` {
		t.Fatalf("copy = %s, want the renewed one kept", got)
	}
}

func assertKimiCredentialsShared(t *testing.T, userHome, aoHome string) {
	t.Helper()
	link, err := os.Readlink(filepath.Join(aoHome, "credentials"))
	if err != nil || !sameKimiConfigPath(link, filepath.Join(userHome, "credentials")) {
		t.Fatalf("AO credentials link = %q, %v; want the user's credentials", link, err)
	}
}

func TestGetAgentHooksReseedsAOManagedConfigWithoutAuth(t *testing.T) {
	workspace := t.TempDir()
	userHome := t.TempDir()
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(`api_key = "user-key"`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(aoHome, "config.toml"), []byte(kimiHooksConfigBlock()), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{kimiCodeHomeEnv: aoHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read AO config: %v", err)
	}
	text := string(data)
	for _, want := range []string{`api_key = "user-key"`, `command = "ao hooks kimi session-start"`} {
		if !strings.Contains(text, want) {
			t.Fatalf("AO config missing %q:\n%s", want, text)
		}
	}
	if strings.Count(text, kimiHooksSentinelStart) != 1 {
		t.Fatalf("managed hook block duplicated:\n%s", text)
	}
}

func TestGetAgentHooksRewritesManagedKimiConfigBlock(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	configPath := filepath.Join(kimiHome, "config.toml")
	existing := "before = true\n\n" +
		kimiHooksSentinelStart + "\nold = true\n" + kimiHooksSentinelEnd + "\n\n" +
		"after = true\n"
	if err := os.WriteFile(configPath, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	plugin := &Plugin{}
	cfg := ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}
	if err := plugin.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}
	if err := plugin.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("second GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	text := string(data)
	for _, want := range []string{"before = true", "after = true", `command = "ao hooks kimi session-start"`} {
		if !strings.Contains(text, want) {
			t.Fatalf("config missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "old = true") {
		t.Fatalf("stale managed block preserved:\n%s", text)
	}
	if strings.Count(text, kimiHooksSentinelStart) != 1 {
		t.Fatalf("managed block duplicated:\n%s", text)
	}
}

// Deployed installs carry the pre-tool-use era managed block with only the
// four lifecycle hooks; the next GetAgentHooks must rewrite it in place to the
// current block instead of leaving those sessions on idle mid-turn.
func TestGetAgentHooksRewritesLegacyFourHookManagedBlock(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	configPath := filepath.Join(kimiHome, "config.toml")
	legacy := kimiHooksSentinelStart + "\n\n" +
		kimiHookEntry("SessionStart", "startup", "ao hooks kimi session-start") +
		kimiHookEntry("UserPromptSubmit", "", "ao hooks kimi user-prompt-submit") +
		kimiHookEntry("PermissionRequest", "", "ao hooks kimi permission-request") +
		kimiHookEntry("Stop", "", "ao hooks kimi stop") +
		kimiHooksSentinelEnd + "\n"
	existing := "before = true\n\n" + legacy + "\nafter = true\n"
	if err := os.WriteFile(configPath, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	plugin := &Plugin{}
	cfg := ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}
	if err := plugin.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}
	if err := plugin.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("second GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		"before = true",
		"after = true",
		`event = "PreToolUse"`,
		`command = "ao hooks kimi pre-tool-use"`,
		`event = "PostToolUse"`,
		`command = "ao hooks kimi post-tool-use"`,
		`event = "PostToolUseFailure"`,
		`command = "ao hooks kimi post-tool-use-failure"`,
		`event = "PermissionResult"`,
		`command = "ao hooks kimi permission-resolved"`,
		`command = "ao hooks kimi stop"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("config missing %q:\n%s", want, text)
		}
	}
	if strings.Count(text, kimiHooksSentinelStart) != 1 {
		t.Fatalf("managed block duplicated:\n%s", text)
	}
	if got := strings.Count(text, `command = "ao hooks kimi session-start"`); got != 1 {
		t.Fatalf("legacy entry count = %d, want 1:\n%s", got, text)
	}
}

func TestAugmentRuntimeEnvUsesAODataDir(t *testing.T) {
	env := map[string]string{kimiCodeHomeEnv: "/outside-ao"}
	dataDir := filepath.Join(t.TempDir(), "ao")

	(&Plugin{}).AugmentRuntimeEnv(env, dataDir)

	if got, want := env[kimiCodeHomeEnv], kimiCodeHomeDir(dataDir); got != want {
		t.Fatalf("%s = %q, want %q", kimiCodeHomeEnv, got, want)
	}
}

func TestGetAgentHooksRequiresAOManagedKimiHome(t *testing.T) {
	t.Setenv(kimiCodeHomeEnv, t.TempDir())

	err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: t.TempDir(),
	})

	if err == nil || !strings.Contains(err.Error(), "Orchestrator-managed Kimi Code home is unavailable") {
		t.Fatalf("GetAgentHooks err = %v, want AO-managed Kimi home requirement", err)
	}
}

func TestGetAgentHooksReadsSystemPromptFile(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	promptFile := filepath.Join(t.TempDir(), "system.md")
	if err := os.WriteFile(promptFile, []byte("file rules\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath:    workspace,
		SystemPromptFile: promptFile,
		Env:              map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(kimiInstructionsPath(workspace))
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	if !strings.Contains(string(data), "file rules") {
		t.Fatalf("instructions missing file rules:\n%s", data)
	}
}

func TestGetAgentHooksPreservesUserInstructions(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	path := kimiInstructionsPath(workspace)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("user instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		SystemPrompt:  "AO rules",
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	text := string(data)
	for _, want := range []string{
		"user instructions",
		kimiInstructionsSentinel,
		"AO rules",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions missing %q:\n%s", want, text)
		}
	}
	if strings.Index(text, "user instructions") > strings.Index(text, kimiInstructionsSentinel) {
		t.Fatalf("user instructions should stay before AO-managed block:\n%s", text)
	}
}

func TestGetAgentHooksRewritesManagedInstructions(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	path := kimiInstructionsPath(workspace)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(kimiInstructionsSentinel+"\n\nold\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		SystemPrompt:  "new rules",
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	text := string(data)
	if !strings.Contains(text, "new rules") || strings.Contains(text, "old") {
		t.Fatalf("managed instructions not rewritten cleanly:\n%s", text)
	}
}

func TestGetAgentHooksRewritesManagedBlockAndPreservesSurroundingUserInstructions(t *testing.T) {
	workspace := t.TempDir()
	kimiHome := t.TempDir()
	path := kimiInstructionsPath(workspace)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	existing := "before\n\n" + kimiInstructionFile("old rules") + "\nafter\n"
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace,
		SystemPrompt:  "new rules",
		Env:           map[string]string{"KIMI_CODE_HOME": kimiHome},
	}); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	text := string(data)
	for _, want := range []string{"before", "after", "new rules"} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "old rules") {
		t.Fatalf("stale managed instructions preserved:\n%s", text)
	}
	if strings.Count(text, kimiInstructionsSentinel) != 1 {
		t.Fatalf("managed block duplicated:\n%s", text)
	}
}

func TestSessionInfoNoOp(t *testing.T) {
	info, ok, err := (&Plugin{}).SessionInfo(context.Background(), ports.SessionRef{
		Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "01HZABC"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ok {
		t.Fatalf("ok=true with info %#v, want no-op false", info)
	}
	if !reflect.DeepEqual(info, ports.SessionInfo{}) {
		t.Fatalf("info = %#v, want zero", info)
	}
}

func TestContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := (&Plugin{}).GetConfigSpec(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetConfigSpec err = %v, want context.Canceled", err)
	}
	if _, err := (&Plugin{}).GetPromptDeliveryStrategy(ctx, ports.LaunchConfig{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetPromptDeliveryStrategy err = %v, want context.Canceled", err)
	}
	if err := (&Plugin{}).GetAgentHooks(ctx, ports.WorkspaceHookConfig{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetAgentHooks err = %v, want context.Canceled", err)
	}
	if _, _, err := (&Plugin{}).GetRestoreCommand(ctx, ports.RestoreConfig{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetRestoreCommand err = %v, want context.Canceled", err)
	}
	if _, _, err := (&Plugin{}).SessionInfo(ctx, ports.SessionRef{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("SessionInfo err = %v, want context.Canceled", err)
	}
	if _, err := ResolveKimiBinary(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("ResolveKimiBinary err = %v, want context.Canceled", err)
	}
}

// Kimi Code reads <project>/.kimi-code/AGENTS.md, not the older .kimi/ one, so
// AO's instructions and a switch's handoff note go to both.
func TestPrepareACPInstructionsWritesWhereKimiCodeReads(t *testing.T) {
	workspace := t.TempDir()
	if err := PrepareACPInstructions(context.Background(), workspace, "AO standing instructions"); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{".kimi-code", ".kimi"} {
		data, err := os.ReadFile(filepath.Join(workspace, dir, "AGENTS.md"))
		if err != nil || !strings.Contains(string(data), "AO standing instructions") {
			t.Fatalf("%s/AGENTS.md = %q, %v; want AO's instructions", dir, data, err)
		}
		if _, err := os.Stat(filepath.Join(workspace, dir, ".gitignore")); err != nil {
			t.Fatalf("%s is not gitignored: %v", dir, err)
		}
	}
}

func TestPrepareACPInstructionsDoesNotWriteThroughALinkedFolder(t *testing.T) {
	workspace, elsewhere := t.TempDir(), t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(workspace, ".kimi-code")); err != nil {
		t.Fatal(err)
	}
	if err := PrepareACPInstructions(context.Background(), workspace, "AO standing instructions"); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
		t.Fatalf("wrote %d files outside the workspace through the link", len(entries))
	}
	if !CodeInstructionsOwnedByProject(context.Background(), workspace) {
		t.Fatal("a linked .kimi-code was not left to the project, so the chat would drop AO's instructions")
	}
}

func TestErrorOriginStack(t *testing.T) {
	err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{})
	errorstest.RequireOriginStack(t, err, "adapters/agent/kimi")
}

const kimiInlineHooksUserConfig = `api_key = "user-key"
default_model = "kimi-code/kimi-for-coding"
hooks = [
  { event = "Stop", command = "echo user-stop", timeout = 3 },
]

[loop_control]
max_steps = 7
`

func assertKimiInlineHooksMerged(t *testing.T, path string) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		APIKey      string `toml:"api_key"`
		LoopControl struct {
			MaxSteps int `toml:"max_steps"`
		} `toml:"loop_control"`
		Hooks []struct {
			Event   string `toml:"event"`
			Command string `toml:"command"`
		} `toml:"hooks"`
	}
	if err := toml.Unmarshal(data, &cfg); err != nil {
		t.Fatalf("managed config is invalid TOML: %v\n%s", err, data)
	}
	if cfg.APIKey != "user-key" || cfg.LoopControl.MaxSteps != 7 {
		t.Fatalf("user config lost: %+v", cfg)
	}
	user, ao := 0, 0
	for _, h := range cfg.Hooks {
		switch h.Command {
		case "echo user-stop":
			user++
		case "ao hooks kimi session-start":
			ao++
		}
	}
	if user != 1 || ao != 1 {
		t.Fatalf("user hooks = %d, AO session-start hooks = %d:\n%s", user, ao, data)
	}
}

func TestGetAgentHooksMergesIntoSourceProfileWithInlineHooks(t *testing.T) {
	userHome, aoHome := t.TempDir(), t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	src := filepath.Join(userHome, "config.toml")
	if err := os.WriteFile(src, []byte(kimiInlineHooksUserConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceHookConfig{WorkspacePath: t.TempDir(), Env: map[string]string{kimiCodeHomeEnv: aoHome}}
	for range 2 {
		if err := (&Plugin{}).GetAgentHooks(context.Background(), cfg); err != nil {
			t.Fatalf("GetAgentHooks err = %v", err)
		}
		assertKimiInlineHooksMerged(t, filepath.Join(aoHome, "config.toml"))
	}
	if got, _ := os.ReadFile(src); string(got) != kimiInlineHooksUserConfig {
		t.Fatalf("source config mutated:\n%s", got)
	}
}

func TestGetAgentHooksNormalizesManagedFileWithInlineHooksAndAppendedBlock(t *testing.T) {
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, t.TempDir())
	existing := kimiInlineHooksUserConfig + "\n" + kimiHooksConfigBlock()
	path := filepath.Join(aoHome, "config.toml")
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceHookConfig{WorkspacePath: t.TempDir(), Env: map[string]string{kimiCodeHomeEnv: aoHome}}
	if err := (&Plugin{}).GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("GetAgentHooks err = %v", err)
	}
	assertKimiInlineHooksMerged(t, path)
}

func TestGetAgentHooksRejectsUnparseableManagedConfigWithoutWriting(t *testing.T) {
	aoHome := t.TempDir()
	t.Setenv(kimiCodeHomeEnv, t.TempDir())
	path := filepath.Join(aoHome, "config.toml")
	bad := "api_key = \"k\"\nhooks = [\n"
	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatal(err)
	}
	err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: t.TempDir(), Env: map[string]string{kimiCodeHomeEnv: aoHome}})
	if err == nil || !strings.Contains(err.Error(), "not valid TOML") {
		t.Fatalf("err = %v, want actionable invalid TOML error", err)
	}
	if got, _ := os.ReadFile(path); string(got) != bad {
		t.Fatalf("config was modified:\n%s", got)
	}
}

func TestGetAgentHooksMergesIntoProfileWithEmptyHooksList(t *testing.T) {
	userHome, aoHome := t.TempDir(), t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)
	profile := "api_key = \"user-key\"\nhooks = []\n\n[loop_control]\nmax_steps = 7\n"
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(profile), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceHookConfig{WorkspacePath: t.TempDir(), Env: map[string]string{kimiCodeHomeEnv: aoHome}}
	for range 2 {
		if err := (&Plugin{}).GetAgentHooks(context.Background(), cfg); err != nil {
			t.Fatalf("GetAgentHooks err = %v", err)
		}
		data, err := os.ReadFile(filepath.Join(aoHome, "config.toml"))
		if err != nil {
			t.Fatal(err)
		}
		var parsed struct {
			APIKey string           `toml:"api_key"`
			Hooks  []map[string]any `toml:"hooks"`
		}
		if err := toml.Unmarshal(data, &parsed); err != nil {
			t.Fatalf("managed config is invalid TOML: %v\n%s", err, data)
		}
		if parsed.APIKey != "user-key" || len(parsed.Hooks) != 11 || !strings.Contains(string(data), "max_steps = 7") {
			t.Fatalf("unexpected merge (hooks=%d):\n%s", len(parsed.Hooks), data)
		}
	}
}

func TestShareCredentialsThenGetAgentHooksPreservesInlineHooksAndProviders(t *testing.T) {
	userHome, dataDir := t.TempDir(), t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)

	const scopedName = "kimi-code-env-inlinehooks"
	userConfig := `default_model = "kimi-code/kimi-for-coding"
hooks = [
  { event = "Stop", command = "echo user-stop", timeout = 3 },
]

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/` + scopedName + `"
`
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	userCreds := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(userCreds, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userCreds, scopedName+".json"), []byte(`{"refresh_token":"scoped-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}
	aoHome := kimiCodeHomeDir(dataDir)
	configPath := filepath.Join(aoHome, "config.toml")
	chatSeed, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(chatSeed), "echo user-stop") || !strings.Contains(string(chatSeed), "oauth/"+scopedName) {
		t.Fatalf("chat seed should only contain provider config:\n%s", chatSeed)
	}

	cfg := ports.WorkspaceHookConfig{WorkspacePath: t.TempDir(), Env: map[string]string{kimiCodeHomeEnv: aoHome}}
	for range 2 {
		if err := (&Plugin{}).GetAgentHooks(context.Background(), cfg); err != nil {
			t.Fatalf("GetAgentHooks err = %v", err)
		}
		data, err := os.ReadFile(configPath)
		if err != nil {
			t.Fatal(err)
		}
		var parsed struct {
			DefaultModel string                    `toml:"default_model"`
			Providers    map[string]map[string]any `toml:"providers"`
			Hooks        []struct {
				Event   string `toml:"event"`
				Command string `toml:"command"`
			} `toml:"hooks"`
		}
		if err := toml.Unmarshal(data, &parsed); err != nil {
			t.Fatalf("managed config is invalid TOML: %v\n%s", err, data)
		}
		if parsed.DefaultModel != "kimi-code/kimi-for-coding" {
			t.Fatalf("default_model = %q, want kimi-code/kimi-for-coding", parsed.DefaultModel)
		}
		provider, ok := parsed.Providers["managed:kimi-code"]
		if !ok {
			t.Fatalf("managed:kimi-code provider missing:\n%s", data)
		}
		oauth, _ := provider["oauth"].(map[string]any)
		if oauth["key"] != "oauth/"+scopedName {
			t.Fatalf("provider oauth key = %v, want oauth/%s", oauth["key"], scopedName)
		}
		userHooks, aoHooks := 0, 0
		for _, h := range parsed.Hooks {
			switch h.Command {
			case "echo user-stop":
				userHooks++
			case "ao hooks kimi session-start":
				aoHooks++
			}
		}
		if userHooks != 1 || aoHooks != 1 {
			t.Fatalf("user hooks = %d, AO session-start hooks = %d:\n%s", userHooks, aoHooks, data)
		}
	}
}

func TestShareCredentialsDropsEmptyHooksListWhenRemarshalingManagedConfig(t *testing.T) {
	userHome, dataDir := t.TempDir(), t.TempDir()
	t.Setenv(kimiCodeHomeEnv, userHome)

	const scopedName = "kimi-code-env-emptyhooks"
	userConfig := `[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/` + scopedName + `"
`
	if err := os.WriteFile(filepath.Join(userHome, "config.toml"), []byte(userConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	userCreds := filepath.Join(userHome, "credentials")
	if err := os.MkdirAll(userCreds, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userCreds, scopedName+".json"), []byte(`{"refresh_token":"scoped-refresh"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	aoHome := kimiCodeHomeDir(dataDir)
	if err := os.MkdirAll(aoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	existing := `hooks = []
providers = { "managed:kimi-code" = { type = "kimi", api_key = "", oauth = { storage = "file", key = "oauth/stale" } } }

` + kimiHooksConfigBlock()
	configPath := filepath.Join(aoHome, "config.toml")
	if err := os.WriteFile(configPath, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ShareCredentials(dataDir); err != nil {
		t.Fatalf("ShareCredentials err = %v", err)
	}
	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Providers map[string]map[string]any `toml:"providers"`
		Hooks     []map[string]any          `toml:"hooks"`
	}
	if err := toml.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("managed config is invalid TOML: %v\n%s", err, data)
	}
	oauth, _ := parsed.Providers["managed:kimi-code"]["oauth"].(map[string]any)
	if oauth["key"] != "oauth/"+scopedName {
		t.Fatalf("provider oauth key = %v, want oauth/%s\n%s", oauth["key"], scopedName, data)
	}
	if len(parsed.Hooks) != 11 {
		t.Fatalf("hooks count = %d, want 11\n%s", len(parsed.Hooks), data)
	}
}
