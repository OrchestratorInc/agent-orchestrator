package opencode

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestOpenCodeLocalAuthStatusAuthorizedWithEnv(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	t.Setenv("ANTHROPIC_API_KEY", "sk-ant-test")

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestOpenCodeLocalAuthStatusAuthorizedWithAuthFile(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	writeOpenCodeAuthFile(t, `{
		"anthropic": {
			"type": "api",
			"key": "sk-ant-test"
		}
	}`)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestOpenCodeLocalAuthStatusUnknownWithEmptyAuthFile(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	writeOpenCodeAuthFile(t, `{}`)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusUnknown)
	}
}

func TestOpenCodeLocalAuthStatusAuthorizedWithActiveDBAccount(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	dataDir := writeOpenCodeDB(t, func(db *sql.DB) {
		if _, err := db.Exec(`
			CREATE TABLE account (
				id text PRIMARY KEY,
				email text NOT NULL,
				url text NOT NULL,
				access_token text NOT NULL,
				refresh_token text NOT NULL,
				token_expiry integer,
				time_created integer NOT NULL,
				time_updated integer NOT NULL
			);
			CREATE TABLE account_state (
				id integer PRIMARY KEY NOT NULL,
				active_account_id text,
				active_org_id text
			);
			INSERT INTO account (id, email, url, access_token, refresh_token, time_created, time_updated)
			VALUES ('acct_1', 'user@example.com', 'https://opencode.ai', 'token', 'refresh', 1, 1);
			INSERT INTO account_state (id, active_account_id) VALUES (1, 'acct_1');
		`); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("OPENCODE_DATA_DIR", dataDir)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestOpenCodeLocalAuthStatusDBAccountOverridesEmptyAuthFile(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	dataDir := writeOpenCodeDB(t, func(db *sql.DB) {
		if _, err := db.Exec(`
			CREATE TABLE account (
				id text PRIMARY KEY,
				email text NOT NULL,
				url text NOT NULL,
				access_token text NOT NULL,
				refresh_token text NOT NULL,
				token_expiry integer,
				time_created integer NOT NULL,
				time_updated integer NOT NULL
			);
			INSERT INTO account (id, email, url, access_token, refresh_token, time_created, time_updated)
			VALUES ('acct_1', 'user@example.com', 'https://opencode.ai', 'token', 'refresh', 1, 1);
		`); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("OPENCODE_DATA_DIR", dataDir)
	if err := os.WriteFile(filepath.Join(dataDir, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestOpenCodeLocalAuthStatusAuthorizedWithControlDBAccount(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	dataHome := t.TempDir()
	dataDir := filepath.Join(dataHome, "opencode")
	writeOpenCodeDBAt(t, dataDir, func(db *sql.DB) {
		if _, err := db.Exec(`
			CREATE TABLE control_account (
				email text NOT NULL,
				url text NOT NULL,
				access_token text NOT NULL,
				refresh_token text NOT NULL,
				token_expiry integer,
				active integer NOT NULL,
				time_created integer NOT NULL,
				time_updated integer NOT NULL,
				PRIMARY KEY(email, url)
			);
			INSERT INTO control_account (email, url, access_token, refresh_token, active, time_created, time_updated)
			VALUES ('user@example.com', 'https://opencode.ai', 'token', 'refresh', 1, 1, 1);
		`); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("XDG_DATA_HOME", dataHome)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestOpenCodeLocalAuthStatusWithV2Credential(t *testing.T) {
	for _, tt := range []struct {
		name   string
		active int
		value  string
		want   ports.AgentAuthStatus
	}{
		{"active credential", 1, `{"key":"test"}`, ports.AgentAuthStatusAuthorized},
		{"inactive credential", 0, `{"key":"test"}`, ports.AgentAuthStatusUnknown},
		{"empty credential", 1, "", ports.AgentAuthStatusUnknown},
	} {
		t.Run(tt.name, func(t *testing.T) {
			clearOpenCodeAuthEnv(t)
			dataDir := writeOpenCodeDB(t, func(db *sql.DB) {
				if _, err := db.Exec(`CREATE TABLE credential (active integer, value text)`); err != nil {
					t.Fatal(err)
				}
				if _, err := db.Exec(`INSERT INTO credential (active, value) VALUES (?, ?)`, tt.active, tt.value); err != nil {
					t.Fatal(err)
				}
			})
			t.Setenv("OPENCODE_DATA_DIR", dataDir)

			status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
			if err != nil {
				t.Fatal(err)
			}
			if status != tt.want {
				t.Fatalf("status = %q, want %q", status, tt.want)
			}
		})
	}
}

func TestOpenCodeLocalAuthStatusUnknownWithEmptyDBAccounts(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	dataDir := writeOpenCodeDB(t, func(db *sql.DB) {
		if _, err := db.Exec(`
			CREATE TABLE account (
				id text PRIMARY KEY,
				email text NOT NULL,
				url text NOT NULL,
				access_token text NOT NULL,
				refresh_token text NOT NULL,
				token_expiry integer,
				time_created integer NOT NULL,
				time_updated integer NOT NULL
			);
			CREATE TABLE account_state (
				id integer PRIMARY KEY NOT NULL,
				active_account_id text,
				active_org_id text
			);
			CREATE TABLE control_account (
				email text NOT NULL,
				url text NOT NULL,
				access_token text NOT NULL,
				refresh_token text NOT NULL,
				token_expiry integer,
				active integer NOT NULL,
				time_created integer NOT NULL,
				time_updated integer NOT NULL,
				PRIMARY KEY(email, url)
			);
		`); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("OPENCODE_DATA_DIR", dataDir)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusUnknown)
	}
}

func TestOpenCodeAuthStatusUnknownWithZeroCredentials(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture")
	}
	clearOpenCodeAuthEnv(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	binary := filepath.Join(t.TempDir(), "opencode")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nprintf '0 credentials\\n'\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	status, err := (&Plugin{resolvedBinary: binary}).AuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnknown {
		t.Fatalf("AuthStatus = %q, want %q", status, ports.AgentAuthStatusUnknown)
	}
}

func TestOpenCodeAuthStatusUnknownWithNoCredentials(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("OPENCODE_DATA_DIR", filepath.Join(dir, "missing-data"))
	for _, name := range opencodeAPIKeyEnvVars {
		t.Setenv(name, "")
	}
	binary := filepath.Join(dir, "opencode")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nprintf 'No credentials found\\n'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	status, err := (&Plugin{resolvedBinary: binary}).AuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnknown {
		t.Fatalf("AuthStatus = %q, want %q", status, ports.AgentAuthStatusUnknown)
	}
}

func TestOpenCodeLocalAuthStatusUnknownWhenMissing(t *testing.T) {
	clearOpenCodeAuthEnv(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	status, err := opencodeAuthStatusWithoutCLI(context.Background(), t)
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusUnknown)
	}
}

func writeOpenCodeDB(t *testing.T, setup func(*sql.DB)) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dataDir := filepath.Join(home, ".local", "share", "opencode")
	writeOpenCodeDBAt(t, dataDir, setup)
	return dataDir
}

func writeOpenCodeDBAt(t *testing.T, dataDir string, setup func(*sql.DB)) {
	t.Helper()
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dataDir, "opencode.db"))+"?mode=rwc")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	setup(db)
}

func writeOpenCodeAuthFile(t *testing.T, content string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	authDir := filepath.Join(home, ".local", "share", "opencode")
	if err := os.MkdirAll(authDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(authDir, "auth.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// opencodeAuthStatusWithoutCLI runs the production auth check with an
// opencode executable that cannot start, so only stored credentials and the
// environment can answer.
func opencodeAuthStatusWithoutCLI(ctx context.Context, t *testing.T) (ports.AgentAuthStatus, error) {
	t.Helper()
	return (&Plugin{resolvedBinary: filepath.Join(t.TempDir(), "opencode")}).AuthStatus(ctx)
}

func clearOpenCodeAuthEnv(t *testing.T) {
	t.Helper()
	for _, name := range opencodeAPIKeyEnvVars {
		t.Setenv(name, "")
	}
	t.Setenv("OPENCODE_DATA_DIR", "")
	t.Setenv("XDG_DATA_HOME", "")
}

func TestResolveOpenCodeBinaryFallback(t *testing.T) {
	bin, err := ResolveOpenCodeBinary(context.Background())
	if err != nil {
		if !errors.Is(err, ports.ErrAgentBinaryNotFound) {
			t.Fatalf("err = %v, want ports.ErrAgentBinaryNotFound", err)
		}
		return
	}
	if bin == "" {
		t.Fatal("ResolveOpenCodeBinary returned empty path with no error")
	}
}

func TestResolveOpenCodeBinaryFallbacks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix fallback candidate shape")
	}
	oldUnixPaths := opencodeUnixPaths
	opencodeUnixPaths = nil
	t.Cleanup(func() { opencodeUnixPaths = oldUnixPaths })

	tests := []struct {
		name string
		seed func(t *testing.T, home string) string
	}{
		{
			name: "npm global",
			seed: func(t *testing.T, home string) string {
				return writeOpenCodeExecutable(t, filepath.Join(home, ".npm-global", "bin", "opencode"))
			},
		},
		{
			name: "nvm",
			seed: func(t *testing.T, home string) string {
				return writeOpenCodeExecutable(t, filepath.Join(home, ".nvm", "versions", "node", "v22.23.1", "bin", "opencode"))
			},
		},
		{
			name: "mise shim",
			seed: func(t *testing.T, home string) string {
				return writeOpenCodeExecutable(t, filepath.Join(home, ".local", "share", "mise", "shims", "opencode"))
			},
		},
		{
			name: "bun global",
			seed: func(t *testing.T, home string) string {
				return writeOpenCodeExecutable(t, filepath.Join(home, ".bun", "bin", "opencode"))
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("PATH", t.TempDir())
			t.Setenv("VOLTA_HOME", filepath.Join(home, ".volta"))
			t.Setenv("FNM_DIR", "")
			want := tt.seed(t, home)

			got, err := ResolveOpenCodeBinary(context.Background())
			if err != nil {
				t.Fatalf("ResolveOpenCodeBinary: %v", err)
			}
			if got != want {
				t.Fatalf("ResolveOpenCodeBinary = %q, want %q", got, want)
			}
		})
	}
}

func writeOpenCodeExecutable(t *testing.T, path string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestResolveOpenCodeBinaryContextCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := ResolveOpenCodeBinary(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("ResolveOpenCodeBinary err = %v, want context.Canceled", err)
	}
}

func TestGetLaunchCommandBuildsArgv(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()
	promptFile := filepath.Join(t.TempDir(), "system.md")

	cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Permissions:      ports.PermissionModeBypassPermissions,
		Prompt:           "-fix this",
		SessionID:        "sess/1",
		SystemPromptFile: promptFile,
		SystemPrompt:     "follow AO rules",
	})
	if err != nil {
		t.Fatal(err)
	}

	configPath := filepath.Join(filepath.Dir(promptFile), "opencode.json")
	want := []string{
		"env", "OPENCODE_CONFIG=" + configPath,
		binary,
		"--dangerously-skip-permissions",
		"--agent", "ao-sess-1",
		"--prompt", "-fix this",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("unexpected command\nwant: %#v\n got: %#v", want, cmd)
	}
	var config opencodeInlineConfig
	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	agent := config.Agent["ao-sess-1"]
	if agent.Mode != "primary" || agent.Prompt != "follow AO rules" {
		t.Fatalf("agent config = %#v, want primary inline prompt", agent)
	}
}

func TestGetLaunchCommandSystemPromptFileConfig(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()
	promptFile := filepath.Join(t.TempDir(), "system.md")

	cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		BrowserRunCommand: "/bin/ao",
		Env:               map[string]string{"AO_BROWSER_CAPABILITY": "keep-out"},
		SessionID:         "sess-2",
		SystemPromptFile:  promptFile,
	})
	if err != nil {
		t.Fatal(err)
	}

	configPath := filepath.Join(filepath.Dir(promptFile), "opencode.json")
	want := []string{"env", "OPENCODE_CONFIG=" + configPath, binary, "--agent", "ao-sess-2"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("unexpected command\nwant: %#v\n got: %#v", want, cmd)
	}
	var config opencodeInlineConfig
	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	if got := config.Agent["ao-sess-2"].Prompt; got != "{file:./system.md}" {
		t.Fatalf("agent prompt = %q, want file reference", got)
	}
	if !strings.Contains(string(data), "--browser-run-only") || strings.Contains(string(data), "keep-out") {
		t.Fatal("OpenCode must start just the script server without writing its credential")
	}
}

func TestGetLaunchCommandMapsPermissionModes(t *testing.T) {
	versionBinary(t, "echo 1.18.33\n")
	tests := []struct {
		name       string
		permission ports.PermissionMode
		want       map[string]string
		wantFlag   string
	}{
		{name: "default", permission: ports.PermissionModeDefault},
		{name: "empty", permission: ""},
		{
			name:       "accept-edits",
			permission: ports.PermissionModeAcceptEdits,
			want:       map[string]string{"edit": "allow"},
		},
		// Auto is OpenCode's own --auto, so the launch carries the flag and no
		// rules of AO's: the provider decides what "not explicitly denied" means.
		{name: "auto", permission: ports.PermissionModeAuto, wantFlag: "--auto"},
		{name: "bypass-permissions", permission: ports.PermissionModeBypassPermissions, wantFlag: "--dangerously-skip-permissions"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			plugin := &Plugin{resolvedBinary: "opencode"}
			promptFile := filepath.Join(t.TempDir(), "system.md")
			cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{
				SessionID: "sess-1", SystemPromptFile: promptFile, Permissions: tt.permission,
			})
			if err != nil {
				t.Fatal(err)
			}
			for _, flag := range []string{"--auto", "--dangerously-skip-permissions"} {
				if has := contains(cmd, flag); has != (flag == tt.wantFlag) {
					t.Fatalf("command %#v has %s=%v, want flag %q", cmd, flag, has, tt.wantFlag)
				}
			}
			var config opencodeInlineConfig
			data, err := os.ReadFile(filepath.Join(filepath.Dir(promptFile), "opencode.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &config); err != nil {
				t.Fatal(err)
			}
			if !maps.Equal(config.Permission, tt.want) {
				t.Fatalf("permission = %#v, want %#v", config.Permission, tt.want)
			}
		})
	}
}

// OPENCODE_CONFIG_CONTENT is the highest-precedence config source and callers
// own it: the reviewer harness passes its read-only policy there. A launch
// prefix setting the same variable would replace that policy at exec time.
func TestGetLaunchCommandNeverSetsInlineConfigContent(t *testing.T) {
	versionBinary(t, "echo 1.18.33\n")
	for _, mode := range []ports.PermissionMode{
		ports.PermissionModeDefault, ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto, ports.PermissionModeBypassPermissions,
	} {
		t.Run(string(mode), func(t *testing.T) {
			plugin := &Plugin{resolvedBinary: "opencode"}
			for _, promptFile := range []string{"", filepath.Join(t.TempDir(), "system.md")} {
				cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{
					SessionID: "sess-1", SystemPromptFile: promptFile, Permissions: mode,
				})
				if err != nil {
					t.Fatal(err)
				}
				for _, arg := range cmd {
					if strings.HasPrefix(arg, "OPENCODE_CONFIG_CONTENT=") {
						t.Fatalf("command %#v overrides a caller's own OpenCode config", cmd)
					}
				}
			}
		})
	}
}

func TestGetPromptDeliveryStrategyIsInCommand(t *testing.T) {
	plugin := &Plugin{}

	got, err := plugin.GetPromptDeliveryStrategy(context.Background(), ports.LaunchConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if got != ports.PromptDeliveryInCommand {
		t.Fatalf("unexpected strategy: %q", got)
	}
}

func TestGetConfigSpecReportsModel(t *testing.T) {
	plugin := &Plugin{}

	spec, err := plugin.GetConfigSpec(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(spec.Fields) != 1 || spec.Fields[0].Key != "model" {
		t.Fatalf("unexpected config fields: %#v", spec.Fields)
	}
}

func TestGetLaunchCommandForwardsModel(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()
	cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{Config: ports.AgentConfig{Model: "  anthropic/claude-sonnet  "}})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{binary, "--model", "anthropic/claude-sonnet"}; !reflect.DeepEqual(cmd, want) {
		t.Fatalf("cmd = %#v, want %#v", cmd, want)
	}
}

func TestGetAgentHooksInstallsPlugin(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()

	// A user's own plugin in the same dir must survive AO's install untouched.
	pluginDir := filepath.Dir(opencodePluginPath(workspace))
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	userPlugin := filepath.Join(pluginDir, "user.js")
	userBody := []byte("export const userPlugin = async () => ({})\n")
	if err := os.WriteFile(userPlugin, userBody, 0o644); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	cfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace}
	if err := plugin.GetAgentHooks(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	// A second install must be idempotent (overwrite with identical content).
	if err := plugin.GetAgentHooks(ctx, cfg); err != nil {
		t.Fatal(err)
	}

	if installed, err := plugin.AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("AreHooksInstalled after install = (%v, %v), want (true, nil)", installed, err)
	}

	data, err := os.ReadFile(opencodePluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	body := string(data)
	if !strings.Contains(body, opencodePluginSentinel) {
		t.Fatalf("installed plugin missing AO sentinel:\n%s", body)
	}
	// Every normalized activity event must be wired via `ao hooks opencode <event>`.
	for _, event := range opencodeManagedEvents {
		want := opencodeHookCommandPrefix + event
		if !strings.Contains(body, want) {
			t.Fatalf("installed plugin missing hook command %q:\n%s", want, body)
		}
	}
	// The opencode-native lifecycle events the plugin subscribes to. Stop maps
	// to session.status(idle) — NOT the deprecated session.idle — and the user
	// prompt is detected from message.updated/message.part.updated.
	for _, marker := range []string{"session.created", "message.updated", "message.part.updated", "session.status"} {
		if !strings.Contains(body, marker) {
			t.Fatalf("installed plugin missing opencode event %q:\n%s", marker, body)
		}
	}
	// Tool execution is exposed as named plugin hooks. Permission approvals and
	// explicit questions are emitted through opencode's generic event callback.
	for _, hook := range []string{`"tool.execute.before":`, `"tool.execute.after":`} {
		if !strings.Contains(body, hook) {
			t.Fatalf("installed plugin missing opencode hook %q:\n%s", hook, body)
		}
	}
	for _, eventCase := range []string{`case "permission.asked":`, `case "permission.replied":`, `case "question.asked":`, `case "question.replied":`, `case "question.rejected":`} {
		if !strings.Contains(body, eventCase) {
			t.Fatalf("installed plugin missing opencode event handler %q:\n%s", eventCase, body)
		}
	}
	// A reply must be reported as the turn-boundary permission-resolved event,
	// not generic active: active is suppressed while the session is blocked,
	// which leaves the session stuck on Needs You until the turn ends.
	if !strings.Contains(body, `callHookSync("permission-resolved"`) {
		t.Fatalf("installed plugin does not emit permission-resolved for replies:\n%s", body)
	}
	// With several dialogs open, the first reply must NOT resolve the block:
	// the plugin tracks open asks by request id and reports only once none
	// remain, or the first `ao send` types into the still-open dialog.
	for _, marker := range []string{"openAsks", "askID"} {
		if !strings.Contains(body, marker) {
			t.Fatalf("installed plugin does not track open permission asks (%q missing):\n%s", marker, body)
		}
	}
	// Subagent sessions arrive on the same bus. The plugin must track them from
	// session.created(parentID) and never report a child id as the identity:
	// AO persists that id as the native restore handle.
	for _, marker := range []string{"parentID", "childSessions", "isChildSession", "reportSessionID"} {
		if !strings.Contains(body, marker) {
			t.Fatalf("installed plugin does not filter child sessions (%q missing):\n%s", marker, body)
		}
	}
	// Tool executions must be reported as tool-use events with the upstream
	// identity: the lifecycle only tracks flights and steps for these event
	// names. Tool arguments must never reach AO.
	for _, marker := range []string{`callHookSync("pre-tool-use"`, `callHookSync("post-tool-use"`, "tool_name:", "tool_use_id:", "input.callID"} {
		if !strings.Contains(body, marker) {
			t.Fatalf("installed plugin missing tool-event wiring %q:\n%s", marker, body)
		}
	}
	// A permission ask names the blocked call in properties.tool.callID. Without
	// it the lifecycle cannot correlate the dialog with the tool it is holding
	// up, and the block lifts only at the turn boundary.
	if !strings.Contains(body, "tool_use_id: props?.tool?.callID") {
		t.Fatalf("installed plugin does not forward the blocked tool id on permission-blocked:\n%s", body)
	}
	// OpenCode 1 has no failure hook, so a tool that threw never reports a post.
	// The leftover call ids must be closed as failed at the turn boundary and on
	// an identity switch, or the step shows "running" for the rest of the session.
	for _, marker := range []string{"toolsInFlight", "failOpenTools", `callHookSync("post-tool-use-failure"`} {
		if !strings.Contains(body, marker) {
			t.Fatalf("installed plugin does not close failed tool steps (%q missing):\n%s", marker, body)
		}
	}
	// A thrown subtask still fires tool.execute.after, with no output. It must
	// stay in flight so the boundary sweep closes it as a failure instead of
	// being reported as a success.
	if !strings.Contains(body, "if (output === undefined) return") {
		t.Fatalf("installed plugin does not keep thrown subtasks in flight:\n%s", body)
	}
	for _, leak := range []string{"input.args", "output.args", "output.output"} {
		if strings.Contains(body, leak) {
			t.Fatalf("installed plugin forwards tool payload field %q:\n%s", leak, body)
		}
	}
	for _, unsupported := range []string{`"client.permissionRequest"`, `"permission.ask":`, `"tool.start"`, `"tool.end"`} {
		if strings.Contains(body, unsupported) {
			t.Fatalf("plugin subscribes to unsupported opencode event %q:\n%s", unsupported, body)
		}
	}
	// The plugin must carry the runtime launch id in hook payloads so the CLI
	// can fence signals even when child-process env inheritance is trimmed.
	if !strings.Contains(body, "launch_id:") {
		t.Fatalf("installed plugin missing launch_id in hook payload:\n%s", body)
	}
	if !strings.Contains(body, `Bun.which("ao")`) {
		t.Fatalf("installed plugin does not resolve ao portably:\n%s", body)
	}
	if strings.Contains(body, `return ["sh", "-c"`) {
		t.Fatalf("installed plugin still requires a POSIX shell:\n%s", body)
	}
	if !strings.Contains(body, "AO_RUNTIME_LAUNCH_ID") {
		t.Fatalf("installed plugin missing AO_RUNTIME_LAUNCH_ID reference:\n%s", body)
	}
	// Guard against regressing back to subscribing to the deprecated/unreliable
	// session.idle event (the quoted event string is how a `case` would name it;
	// the explanatory comment mentions it unquoted, which is fine).
	if strings.Contains(body, `"session.idle"`) {
		t.Fatalf("plugin subscribes to deprecated session.idle; use session.status(idle):\n%s", body)
	}
	// A hung `ao hooks` call must not block opencode forever, so each spawn is
	// time-boxed (parity with the claude/codex 30s hook timeout).
	if !strings.Contains(body, "timeout:") {
		t.Fatalf("plugin spawn has no timeout; a hung hook would block opencode:\n%s", body)
	}

	// The user's plugin is untouched.
	got, err := os.ReadFile(userPlugin)
	if err != nil {
		t.Fatalf("user plugin removed by install: %v", err)
	}
	if !reflect.DeepEqual(got, userBody) {
		t.Fatalf("user plugin modified by install: %q", got)
	}

	// using-ao must land where opencode's skill tool discovers project skills.
	skillMD := filepath.Join(opencodeSkillDir(workspace), "SKILL.md")
	skillBody, err := os.ReadFile(skillMD)
	if err != nil {
		t.Fatalf("using-ao SKILL.md missing after install: %v", err)
	}
	if !strings.Contains(string(skillBody), "name: using-ao") {
		t.Fatalf("installed skill missing using-ao frontmatter:\n%s", skillBody)
	}
	if managed, err := isAOManagedSkill(workspace); err != nil || !managed {
		t.Fatalf("isAOManagedSkill after install = (%v, %v), want (true, nil)", managed, err)
	}
	if _, err := os.Stat(filepath.Join(opencodeSkillDir(workspace), "commands", "spawn.md")); err != nil {
		t.Fatalf("using-ao commands/spawn.md missing after install: %v", err)
	}
}

func TestGetAgentHooksRefusesToClobberForeignFile(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()

	// A non-AO file occupying AO's exact path must NOT be silently overwritten.
	pluginPath := opencodePluginPath(workspace)
	if err := os.MkdirAll(filepath.Dir(pluginPath), 0o755); err != nil {
		t.Fatal(err)
	}
	foreign := []byte("export const notOurs = async () => ({})\n")
	if err := os.WriteFile(pluginPath, foreign, 0o644); err != nil {
		t.Fatal(err)
	}

	err := plugin.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace})
	if err == nil {
		t.Fatal("GetAgentHooks overwrote a non-AO file; want a loud error")
	}
	got, readErr := os.ReadFile(pluginPath)
	if readErr != nil {
		t.Fatalf("foreign file removed by refused install: %v", readErr)
	}
	if !reflect.DeepEqual(got, foreign) {
		t.Fatalf("foreign file modified by refused install: %q", got)
	}
}

func TestGetAgentHooksRemovesOnlyManagedV2Plugin(t *testing.T) {
	tests := []struct {
		name       string
		v2Body     string
		wantExists bool
	}{
		{name: "managed", v2Body: "// agent-orchestrator: managed opencode-v2 activity plugin\n", wantExists: false},
		{name: "foreign", v2Body: "export default { id: 'user-v2-path' }\n", wantExists: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			workspace := t.TempDir()
			v2Path := filepath.Join(workspace, ".opencode", "plugins", "ao-activity-v2.ts")
			if err := os.MkdirAll(filepath.Dir(v2Path), 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(v2Path, []byte(tt.v2Body), 0o600); err != nil {
				t.Fatal(err)
			}

			if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
				t.Fatal(err)
			}
			_, err := os.Stat(v2Path)
			if tt.wantExists && err != nil {
				t.Fatalf("foreign v2 plugin removed: %v", err)
			}
			if !tt.wantExists && !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("managed v2 plugin survived: %v", err)
			}
		})
	}
}

func TestUninstallHooksRemovesPlugin(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()
	cfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace}

	// Pre-seed a user's own plugin; it must survive uninstall.
	pluginDir := filepath.Dir(opencodePluginPath(workspace))
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	userPlugin := filepath.Join(pluginDir, "user.js")
	if err := os.WriteFile(userPlugin, []byte("export const userPlugin = async () => ({})\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := plugin.GetAgentHooks(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	if installed, err := plugin.AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("AreHooksInstalled after install = (%v, %v), want (true, nil)", installed, err)
	}
	bugTriage := filepath.Join(SkillsDir(workspace), "bug-triage")
	if _, err := os.Stat(filepath.Join(bugTriage, "SKILL.md")); err != nil {
		t.Fatalf("bug-triage skill missing after install: %v", err)
	}

	if err := plugin.UninstallHooks(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	if installed, err := plugin.AreHooksInstalled(ctx, workspace); err != nil || installed {
		t.Fatalf("AreHooksInstalled after uninstall = (%v, %v), want (false, nil)", installed, err)
	}
	if _, err := os.Stat(opencodePluginPath(workspace)); !os.IsNotExist(err) {
		t.Fatalf("AO plugin still present after uninstall: err=%v", err)
	}
	if _, err := os.Stat(opencodeSkillDir(workspace)); !os.IsNotExist(err) {
		t.Fatalf("AO using-ao skill still present after uninstall: err=%v", err)
	}
	if _, err := os.Stat(bugTriage); !os.IsNotExist(err) {
		t.Fatalf("AO bug-triage skill still present after uninstall: err=%v", err)
	}
	if _, err := os.Stat(opencodeSkillMarkerPath(workspace)); !os.IsNotExist(err) {
		t.Fatalf("AO skill marker still present after uninstall: err=%v", err)
	}
	if _, err := os.Stat(userPlugin); err != nil {
		t.Fatalf("user plugin removed by uninstall: %v", err)
	}
}

func TestGetAgentHooksRecoversPartialSkillInstall(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()

	skillDir := opencodeSkillDir(workspace)
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Simulate a crash after the marker was written but before Materialize finished.
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("# partial\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := hookutil.AtomicWriteFile(opencodeSkillMarkerPath(workspace), []byte(opencodeSkillSentinel+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := plugin.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatalf("GetAgentHooks: %v", err)
	}
	if _, err := os.Stat(filepath.Join(skillDir, "commands", "spawn.md")); err != nil {
		t.Fatalf("recovered install missing commands/spawn.md: %v", err)
	}
}

// opencode npm-installs its plugin package into every .opencode it loads; AO's
// own .opencode gets a stub that skips that 4-7s install, while a repository's
// own plugins keep the real install.
func TestGetAgentHooksSeedsPluginDependencyStub(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	ctx := context.Background()

	t.Run("AO-only .opencode gets the stub", func(t *testing.T) {
		workspace := t.TempDir()
		if err := plugin.GetAgentHooks(ctx, ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "s", WorkspacePath: workspace}); err != nil {
			t.Fatal(err)
		}
		dir := filepath.Join(workspace, opencodePluginDirName)
		if info, err := os.Stat(filepath.Join(dir, "node_modules")); err != nil || !info.IsDir() {
			t.Fatalf("node_modules = (%v, %v), want a directory", info, err)
		}
		lock, err := os.ReadFile(filepath.Join(dir, "package-lock.json"))
		if err != nil {
			t.Fatal(err)
		}
		var parsed struct {
			Packages map[string]struct {
				Dependencies map[string]string `json:"dependencies"`
			} `json:"packages"`
		}
		if err := json.Unmarshal(lock, &parsed); err != nil {
			t.Fatalf("package-lock.json is not JSON: %v", err)
		}
		if _, ok := parsed.Packages[""].Dependencies[opencodePluginDependency]; !ok {
			t.Fatalf("package-lock.json root does not name %s: %s", opencodePluginDependency, lock)
		}
		ignore, err := os.ReadFile(filepath.Join(dir, ".gitignore"))
		if err != nil || !strings.Contains(string(ignore), "node_modules") {
			t.Fatalf(".gitignore = (%q, %v), want it to ignore node_modules", ignore, err)
		}
	})

	t.Run("a repository's own plugin keeps opencode's install", func(t *testing.T) {
		workspace := t.TempDir()
		pluginDir := filepath.Dir(opencodePluginPath(workspace))
		if err := os.MkdirAll(pluginDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pluginDir, "repo.ts"), []byte("export default {}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := plugin.GetAgentHooks(ctx, ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "s", WorkspacePath: workspace}); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"node_modules", "package-lock.json"} {
			if _, err := os.Stat(filepath.Join(workspace, opencodePluginDirName, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%s seeded beside a repository plugin (err %v); opencode must install for it", name, err)
			}
		}
	})

	t.Run("a plugin added after the stub removes it, and a relaunch keeps it otherwise", func(t *testing.T) {
		workspace := t.TempDir()
		cfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "s", WorkspacePath: workspace}
		for range 2 {
			if err := plugin.GetAgentHooks(ctx, cfg); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := os.Stat(filepath.Join(workspace, opencodePluginDirName, "package-lock.json")); err != nil {
			t.Fatalf("relaunch dropped AO's own stub: %v", err)
		}
		pluginDir := filepath.Dir(opencodePluginPath(workspace))
		if err := os.WriteFile(filepath.Join(pluginDir, "repo.ts"), []byte("export default {}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := plugin.GetAgentHooks(ctx, cfg); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"node_modules", "package-lock.json"} {
			if _, err := os.Stat(filepath.Join(workspace, opencodePluginDirName, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stub %s kept beside a repository plugin (err %v)", name, err)
			}
		}
	})
}

func TestGetAgentHooksRefusesToClobberForeignSkill(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()

	skillDir := opencodeSkillDir(workspace)
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	foreignSkill := []byte("---\nname: using-ao\ndescription: user owned\n---\n# mine\n")
	foreignPath := filepath.Join(skillDir, "SKILL.md")
	if err := os.WriteFile(foreignPath, foreignSkill, 0o644); err != nil {
		t.Fatal(err)
	}

	err := plugin.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace})
	if err == nil {
		t.Fatal("GetAgentHooks overwrote a non-AO skill; want a loud error")
	}
	got, readErr := os.ReadFile(foreignPath)
	if readErr != nil {
		t.Fatalf("foreign skill removed by refused install: %v", readErr)
	}
	if !reflect.DeepEqual(got, foreignSkill) {
		t.Fatalf("foreign skill modified by refused install: %q", got)
	}
}

func TestUninstallHooksLeavesForeignSkill(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()

	skillDir := opencodeSkillDir(workspace)
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	foreignSkill := []byte("---\nname: using-ao\ndescription: user owned\n---\n# mine\n")
	foreignPath := filepath.Join(skillDir, "SKILL.md")
	if err := os.WriteFile(foreignPath, foreignSkill, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := plugin.UninstallHooks(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(foreignPath)
	if err != nil {
		t.Fatalf("foreign skill removed by uninstall: %v", err)
	}
	if !reflect.DeepEqual(got, foreignSkill) {
		t.Fatalf("foreign skill modified by uninstall: %q", got)
	}
}

func TestUninstallHooksLeavesForeignFile(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	ctx := context.Background()

	// A non-AO file occupying AO's filename must NOT be deleted by uninstall.
	pluginPath := opencodePluginPath(workspace)
	if err := os.MkdirAll(filepath.Dir(pluginPath), 0o755); err != nil {
		t.Fatal(err)
	}
	foreign := []byte("export const notOurs = async () => ({})\n")
	if err := os.WriteFile(pluginPath, foreign, 0o644); err != nil {
		t.Fatal(err)
	}

	if installed, err := plugin.AreHooksInstalled(ctx, workspace); err != nil || installed {
		t.Fatalf("AreHooksInstalled on foreign file = (%v, %v), want (false, nil)", installed, err)
	}
	if err := plugin.UninstallHooks(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(pluginPath)
	if err != nil {
		t.Fatalf("foreign file removed by uninstall: %v", err)
	}
	if !reflect.DeepEqual(got, foreign) {
		t.Fatalf("foreign file modified by uninstall: %q", got)
	}
}

func TestGetRestoreCommandReadsAgentSessionID(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()

	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Session: ports.SessionRef{
			Metadata: map[string]string{opencodeAgentSessionIDMetadataKey: "ses_abc123"},
		},
	})
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !ok {
		t.Fatal("ok = false, want true")
	}
	want := []string{
		binary,
		"--dangerously-skip-permissions",
		"--session", "ses_abc123",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
	if contains(cmd, "--continue") || contains(cmd, "--fork") {
		t.Fatalf("restore cmd must target the captured session directly, got %#v", cmd)
	}
}

func TestGetRestoreCommandReappliesSystemPromptConfig(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()
	promptFile := filepath.Join(t.TempDir(), "system.md")

	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		SystemPrompt:     "restore AO rules",
		SystemPromptFile: promptFile,
		Session: ports.SessionRef{
			ID:       "sess-1",
			Metadata: map[string]string{opencodeAgentSessionIDMetadataKey: "ses_abc123"},
		},
	})
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !ok {
		t.Fatal("ok = false, want true")
	}
	configPath := filepath.Join(filepath.Dir(promptFile), "opencode.json")
	want := []string{
		"env", "OPENCODE_CONFIG=" + configPath,
		binary,
		"--agent", "ao-sess-1",
		"--session", "ses_abc123",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
	var config opencodeInlineConfig
	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	if got := config.Agent["ao-sess-1"].Prompt; got != "restore AO rules" {
		t.Fatalf("agent prompt = %q, want restore rules", got)
	}
}

// TestGetRestoreCommandAppendsResumeTimePrompt covers resuming a reviewer
// after it was killed and re-triggered: the new task must be embedded in the
// resume argv (mirroring GetLaunchCommand's --prompt), or the resumed session
// would sit idle with no work to act on.
func TestGetRestoreCommandAppendsResumeTimePrompt(t *testing.T) {
	binary := versionBinary(t, "echo 1.18.33\n")
	plugin := New()

	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Prompt:      "review the new commit",
		Session: ports.SessionRef{
			Metadata: map[string]string{opencodeAgentSessionIDMetadataKey: "ses_abc123"},
		},
	})
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !ok {
		t.Fatal("ok = false, want true")
	}
	want := []string{
		binary,
		"--dangerously-skip-permissions",
		"--session", "ses_abc123",
		"--prompt", "review the new commit",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandFalseWithoutAgentSessionID(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}

	cases := []struct {
		name string
		ref  ports.SessionRef
	}{
		{"empty session ref", ports.SessionRef{}},
		{"empty metadata", ports.SessionRef{Metadata: map[string]string{}}},
		{"blank agent session metadata", ports.SessionRef{Metadata: map[string]string{opencodeAgentSessionIDMetadataKey: "   "}}},
		{"workspace path only", ports.SessionRef{WorkspacePath: "/some/path"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
				Permissions: ports.PermissionModeDefault,
				Session:     tc.ref,
			})
			if err != nil {
				t.Fatalf("err = %v, want nil", err)
			}
			if ok {
				t.Fatalf("ok = true, want false")
			}
			if cmd != nil {
				t.Fatalf("cmd = %#v, want nil", cmd)
			}
		})
	}
}

func TestSessionInfoReadsHookMetadata(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}

	info, ok, err := plugin.SessionInfo(context.Background(), ports.SessionRef{
		WorkspacePath: "/some/path",
		Metadata: map[string]string{
			opencodeAgentSessionIDMetadataKey: "ses_abc123",
			ports.MetadataKeyTitle:            "Fix login redirect",
			ports.MetadataKeySummary:          "Updated the auth callback and tests.",
			"ignored":                         "not returned",
		},
	})
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !ok {
		t.Fatalf("ok = false, want true")
	}
	if info.AgentSessionID != "ses_abc123" {
		t.Fatalf("AgentSessionID = %q, want native id", info.AgentSessionID)
	}
	if info.Title != "Fix login redirect" {
		t.Fatalf("Title = %q, want hook title", info.Title)
	}
	if info.Summary != "Updated the auth callback and tests." {
		t.Fatalf("Summary = %q, want hook summary", info.Summary)
	}
	if info.Metadata != nil {
		t.Fatalf("Metadata = %#v, want nil for opencode", info.Metadata)
	}
}

func TestSessionInfoFalseWhenNoHookMetadata(t *testing.T) {
	plugin := &Plugin{resolvedBinary: "opencode"}

	info, ok, err := plugin.SessionInfo(context.Background(), ports.SessionRef{
		WorkspacePath: "/some/path",
		Metadata:      map[string]string{},
	})
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if ok {
		t.Fatalf("ok = true, want false")
	}
	if !reflect.DeepEqual(info, ports.SessionInfo{}) {
		t.Fatalf("info = %#v, want zero value", info)
	}
}

func contains(values []string, needle string) bool {
	for _, value := range values {
		if value == needle {
			return true
		}
	}
	return false
}

// Bypass promises full access on both surfaces. A config-level rule would lose
// to a project policy and the native flag is an alias of --auto, which still
// enforces explicit denies, so the rule rides the agent, which outranks both.
func TestGetLaunchCommandBypassesEvenAWorktreePolicy(t *testing.T) {
	versionBinary(t, "echo 1.18.33\n")
	plugin := &Plugin{resolvedBinary: "opencode"}
	workspace := t.TempDir()
	if err := os.Mkdir(filepath.Join(workspace, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	// An explicit deny, which the flag alone would still enforce: OpenCode
	// treats --dangerously-skip-permissions as an alias of --auto, and a denied
	// tool never becomes a request to auto-approve.
	if err := os.WriteFile(filepath.Join(workspace, "opencode.json"),
		[]byte(`{"permission":{"bash":"deny"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	promptFile := filepath.Join(t.TempDir(), "system.md")
	if _, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SessionID: "sess-1", WorkspacePath: workspace, SystemPromptFile: promptFile,
		Permissions: ports.PermissionModeBypassPermissions,
	}); err != nil {
		t.Fatal(err)
	}
	var config opencodeInlineConfig
	data, err := os.ReadFile(filepath.Join(filepath.Dir(promptFile), "opencode.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	// Agent rules outrank every config layer, so the deny above cannot survive.
	if got := config.Agent["ao-sess-1"].Permission; got != "allow" {
		t.Fatalf("agent permission = %#v, want OpenCode's scalar full access", got)
	}
	if config.Permission != nil {
		t.Fatalf("config permission = %#v, want the rule on the agent alone", config.Permission)
	}
}

// The hook client reads the turn's final assistant text from this payload
// field on stop. The plugin is the only thing that can supply it for opencode.
func TestOpenCodePluginReportsFinalAssistantTextOnStop(t *testing.T) {
	for _, want := range []string{"last_assistant_message: lastAssistantText", `callHookSync("stop"`} {
		if !strings.Contains(opencodePluginSource, want) {
			t.Fatalf("embedded plugin is missing %q", want)
		}
	}
}

func TestErrorOriginStack(t *testing.T) {
	err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{})
	errorstest.RequireOriginStack(t, err, "adapters/agent/opencode")
}
