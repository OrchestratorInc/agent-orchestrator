package agentruntime

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/google/uuid"
)

func TestBuildLaunchCommands(t *testing.T) {
	systemPrompt := filepath.Join(t.TempDir(), "system prompt.md")
	if err := writeTestFile(systemPrompt, "worker instructions"); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		cfg  LaunchConfig
		want []string
	}{
		{
			name: "claude",
			cfg: LaunchConfig{
				Harness:          HarnessClaudeCode,
				Binary:           "/usr/bin/claude",
				SessionID:        "session-1",
				Permission:       PermissionDefault,
				AllowedTools:     []string{"Read", "Bash(git diff:*)"},
				DisallowedTools:  []string{"Write"},
				Model:            " claude-sonnet ",
				SystemPromptFile: systemPrompt,
				Prompt:           "-fix auth",
			},
			want: []string{
				"/usr/bin/claude",
				"--session-id", ClaudeSessionID("session-1"),
				"--permission-mode", "manual", "--setting-sources", "user", "--strict-mcp-config",
				"--allowedTools", "Read,Bash(git diff:*)",
				"--disallowedTools", "Write",
				"--model", "claude-sonnet",
				"--append-system-prompt-file", systemPrompt,
				"--", "-fix auth",
			},
		},
		{
			name: "codex",
			cfg: LaunchConfig{
				Harness:       HarnessCodex,
				Binary:        "/usr/bin/codex",
				WorkspacePath: "/workspace",
				Permission:    PermissionDefault,
				ProviderArgs:  []string{"-c", "hooks.SessionStart=[]"},
				Model:         " gpt-5 ",
				SystemPrompt:  "act as worker",
				Prompt:        "fix auth",
			},
			want: []string{
				"/usr/bin/codex",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",

				"--ask-for-approval", "on-request", "--sandbox", "workspace-write", "-c", `approvals_reviewer="user"`, "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",

				"-c", "hooks.SessionStart=[]",

				"--model", "gpt-5",
				"-c", "developer_instructions='act as worker'",
				"--", "fix auth",
			},
		},
		{
			name: "cursor",
			cfg: LaunchConfig{
				Harness:    HarnessCursor,
				Binary:     "/usr/bin/cursor-agent",
				Permission: PermissionDefault,
				Model:      " claude-4 ",
				Prompt:     "-fix auth",
			},
			want: []string{
				"/usr/bin/cursor-agent",

				"--model", "claude-4",
				"--", "-fix auth",
			},
		},
		{
			// opencode v2 carries the model, agent, and system prompt in the
			// caller-written OPENCODE_CONFIG (v2 has no flags for them), so the argv
			// is just the approval flag plus the task prompt. Auto and bypass both
			// map to --auto.
			name: "opencode interactive",
			cfg: LaunchConfig{
				Harness:    HarnessOpenCode,
				Binary:     "/usr/bin/opencode",
				Permission: PermissionDefault,
				Model:      "anthropic/claude-opus-4-8",
				Prompt:     "fix auth",
			},
			want: []string{
				"/usr/bin/opencode",

				"--prompt", "fix auth",
			},
		},
		{
			// default carries no approval flag; the prompt still rides --prompt so a
			// leading "-" is never read as a flag.
			name: "opencode default no prompt flag",
			cfg: LaunchConfig{
				Harness:    HarnessOpenCode,
				Binary:     "opencode",
				Permission: PermissionDefault,
			},
			want: []string{"opencode"},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := BuildLaunchCommand(test.cfg)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("command\nwant: %#v\n got: %#v", test.want, got)
			}
		})
	}
}

func TestBuildRestoreCommands(t *testing.T) {
	tests := []struct {
		name string
		cfg  RestoreConfig
		want []string
	}{
		{
			name: "claude fallback identity",
			cfg: RestoreConfig{
				Harness:    HarnessClaudeCode,
				Binary:     "claude",
				SessionID:  "session-1",
				Permission: PermissionDefault,
				Prompt:     "continue",
			},
			want: []string{
				"claude",
				"--permission-mode", "manual", "--setting-sources", "user", "--strict-mcp-config",
				"--resume", ClaudeSessionID("session-1"),
				"--", "continue",
			},
		},
		{
			name: "claude forwards configured model and effort",
			cfg: RestoreConfig{
				Harness:    HarnessClaudeCode,
				Binary:     "claude",
				SessionID:  "session-1",
				Model:      "  claude-opus-4-5  ",
				Effort:     "  high  ",
				Permission: PermissionDefault,
			},
			want: []string{
				"claude",
				"--permission-mode", "manual", "--setting-sources", "user", "--strict-mcp-config",
				"--model", "claude-opus-4-5",
				"--effort", "high",
				"--resume", ClaudeSessionID("session-1"),
			},
		},
		{
			name: "codex metadata identity",
			cfg: RestoreConfig{
				Harness:    HarnessCodex,
				Binary:     "codex",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "thread-1"},
				Permission: PermissionDefault,
			},
			want: []string{
				"codex", "resume",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",

				"--ask-for-approval", "on-request", "--sandbox", "workspace-write", "-c", `approvals_reviewer="user"`, "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
				"thread-1",
			},
		},
		{
			name: "cursor metadata identity",
			cfg: RestoreConfig{
				Harness:    HarnessCursor,
				Binary:     "cursor-agent",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "chat-1"},
				Permission: PermissionDefault,
			},
			want: []string{"cursor-agent", "--resume", "chat-1"},
		},
		{
			// opencode resumes by its plugin-captured native id via --session; bypass
			// maps to --auto with the full-access rule riding the caller's config.
			name: "opencode metadata identity",
			cfg: RestoreConfig{
				Harness:    HarnessOpenCode,
				Binary:     "opencode",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "ses_abc"},
				Permission: PermissionDefault,
				Prompt:     "keep going",
			},
			want: []string{"opencode", "--session", "ses_abc", "--prompt", "keep going"},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, ok, err := BuildRestoreCommand(test.cfg)
			if err != nil || !ok {
				t.Fatalf("BuildRestoreCommand() = (%#v, %v, %v), want command", got, ok, err)
			}
			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("command\nwant: %#v\n got: %#v", test.want, got)
			}
		})
	}
}

// TestBuildRestoreCommandAppliesModel proves every harness restore command
// carries the model chosen in ChatUI (#4893): rebuilding TUI must pass the
// session's model through Codex, Claude Code, and Cursor resume commands rather
// than silently reverting to a different default.
func TestBuildRestoreCommandAppliesModel(t *testing.T) {
	tests := []struct {
		name string
		cfg  RestoreConfig
		want []string
	}{
		{
			name: "claude",
			cfg: RestoreConfig{
				Harness:    HarnessClaudeCode,
				Binary:     "claude",
				SessionID:  "session-1",
				Model:      "claude-4-5",
				Permission: PermissionDefault,
			},
			want: []string{"claude", "--permission-mode", "manual", "--setting-sources", "user", "--strict-mcp-config", "--model", "claude-4-5", "--resume", ClaudeSessionID("session-1")},
		},
		{
			name: "codex",
			cfg: RestoreConfig{
				Harness:    HarnessCodex,
				Binary:     "codex",
				SessionID:  "session-1",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "thread-1"},
				Model:      "gpt-5",
				Permission: PermissionDefault,
			},
			want: []string{
				"codex", "resume",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",

				"--ask-for-approval", "on-request", "--sandbox", "workspace-write", "-c", `approvals_reviewer="user"`, "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",

				"--model", "gpt-5",
				"thread-1",
			},
		},
		{
			name: "cursor",
			cfg: RestoreConfig{
				Harness:    HarnessCursor,
				Binary:     "cursor-agent",
				SessionID:  "session-1",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "chat-1"},
				Model:      "claude-4",
				Permission: PermissionDefault,
			},
			want: []string{"cursor-agent", "--model", "claude-4", "--resume", "chat-1"},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, ok, err := BuildRestoreCommand(test.cfg)
			if err != nil || !ok {
				t.Fatalf("BuildRestoreCommand() = (%#v, %v, %v), want command", got, ok, err)
			}
			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("command\nwant: %#v\n got: %#v", test.want, got)
			}
		})
	}
}

func TestRestoreIdentityRequiresCapturedIDOutsideClaude(t *testing.T) {
	for _, harness := range []Harness{HarnessCodex, HarnessCursor, HarnessOpenCode} {
		cmd, ok, err := BuildRestoreCommand(RestoreConfig{
			Harness:   harness,
			Binary:    "agent",
			SessionID: "session-1",
		})
		if err != nil || ok || cmd != nil {
			t.Fatalf("%s restore = (%#v, %v, %v), want unavailable", harness, cmd, ok, err)
		}
	}
}

func TestPermissionPolicyForMode(t *testing.T) {
	tests := map[SessionMode]PermissionPolicy{
		SessionModeReadOnly: PermissionDefault,
		SessionModeStandard: PermissionDefault,
		SessionModeTrusted:  PermissionDefault,
		"unknown":           PermissionDefault,
	}
	for mode, want := range tests {
		if got := PermissionPolicyForMode(mode); got != want {
			t.Errorf("PermissionPolicyForMode(%q) = %q, want %q", mode, got, want)
		}
	}
}

func TestClaudeNativeSessionIDValidation(t *testing.T) {
	id := uuid.NewString()
	cmd, err := BuildLaunchCommand(LaunchConfig{
		Harness:         HarnessClaudeCode,
		Binary:          "claude",
		SessionID:       "ignored",
		NativeSessionID: id,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(cmd, []string{"claude", "--session-id", id, "--permission-mode", "manual", "--setting-sources", "user", "--strict-mcp-config"}) {
		t.Fatalf("command = %#v", cmd)
	}

	if _, err := BuildLaunchCommand(LaunchConfig{
		Harness:         HarnessClaudeCode,
		Binary:          "claude",
		NativeSessionID: "not-a-uuid",
	}); err == nil {
		t.Fatal("invalid native identity was accepted")
	}
}

func writeTestFile(path, content string) error {
	return os.WriteFile(path, []byte(content), 0o600)
}

// Effort is a per-model capability, so the flag appears only when a level was
// actually chosen — a model that accepts none must launch exactly as before.
func TestClaudeEffortFlag(t *testing.T) {
	tests := []struct {
		name   string
		effort string
		want   bool
	}{
		{name: "chosen level is passed through", effort: "xhigh", want: true},
		{name: "no level leaves the agent default", effort: "", want: false},
		{name: "whitespace is not a level", effort: "   ", want: false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cmd, err := BuildLaunchCommand(LaunchConfig{
				Harness: HarnessClaudeCode, Binary: "claude",
				Model: "claude-opus-5", Effort: tc.effort,
			})
			if err != nil {
				t.Fatal(err)
			}
			found := ""
			for i, arg := range cmd {
				if arg == "--effort" && i+1 < len(cmd) {
					found = cmd[i+1]
				}
			}
			if tc.want && found != tc.effort {
				t.Fatalf("--effort = %q, want %q in %v", found, tc.effort, cmd)
			}
			if !tc.want && found != "" {
				t.Fatalf("--effort must be omitted entirely, got %q in %v", found, cmd)
			}
		})
	}
}

func TestUnsafePermissionRejectedOnLaunchAndResume(t *testing.T) {
	for _, policy := range []PermissionPolicy{PermissionAcceptEdits, PermissionAuto, PermissionBypassPermissions, "unknown"} {
		if _, err := BuildLaunchCommand(LaunchConfig{Harness: HarnessCodex, Binary: "codex", Permission: policy}); err == nil {
			t.Errorf("accepted %q on start", policy)
		}
		if _, _, err := BuildRestoreCommand(RestoreConfig{Harness: HarnessCodex, Binary: "codex", Permission: policy, Metadata: map[string]string{MetadataKeyAgentSessionID: "thread"}}); err == nil {
			t.Errorf("accepted %q on resume", policy)
		}
	}
}
