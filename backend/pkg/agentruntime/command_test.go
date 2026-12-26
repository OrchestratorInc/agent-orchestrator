package agentruntime

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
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
				Permission:       PermissionAcceptEdits,
				AllowedTools:     []string{"Read", "Bash(git diff:*)"},
				DisallowedTools:  []string{"Write"},
				Model:            " claude-sonnet ",
				SystemPromptFile: systemPrompt,
				Prompt:           "-fix auth",
			},
			want: []string{
				"/usr/bin/claude",
				"--session-id", ClaudeSessionID("session-1"),
				"--permission-mode", "acceptEdits",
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
				Permission:    PermissionAuto,
				ProviderArgs:  []string{"-c", "hooks.SessionStart=[]"},
				Model:         " gpt-5 ",
				SystemPrompt:  "act as worker",
				Prompt:        "fix auth",
			},
			want: []string{
				"/usr/bin/codex",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",
				"--ask-for-approval", "on-request",
				"-c", `approvals_reviewer="auto_review"`,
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
				Permission: PermissionBypassPermissions,
				Model:      " claude-4 ",
				Prompt:     "-fix auth",
			},
			want: []string{
				"/usr/bin/cursor-agent",
				"--yolo",
				"--model", "claude-4",
				"--", "-fix auth",
			},
		},
		{
			// opencode v2 carries the model, agent, and system prompt in the
			// caller-written OPENCODE_CONFIG (v2 has no flags for them), so the argv
			// is just the approval flag plus the task prompt. Auto and bypass both
			// map to --auto.
			name: "opencode auto",
			cfg: LaunchConfig{
				Harness:    HarnessOpenCode,
				Binary:     "/usr/bin/opencode",
				Permission: PermissionAuto,
				Model:      "anthropic/claude-opus-4-8",
				Prompt:     "fix auth",
			},
			want: []string{
				"/usr/bin/opencode",
				"--auto",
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
				Permission: PermissionBypassPermissions,
				Prompt:     "continue",
			},
			want: []string{
				"claude",
				"--permission-mode", "bypassPermissions",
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
				Permission: PermissionBypassPermissions,
			},
			want: []string{
				"claude",
				"--permission-mode", "bypassPermissions",
				"--model", "claude-opus-4-5",
				"--effort", "high",
				"--resume", ClaudeSessionID("session-1"),
			},
		},
		{
			name: "codex metadata identity",
			cfg: RestoreConfig{
				Harness:       HarnessCodex,
				WorkspacePath: "/workspace",
				Binary:        "codex",
				Metadata:      map[string]string{MetadataKeyAgentSessionID: "thread-1"},
				Permission:    PermissionAcceptEdits,
			},
			want: []string{
				"codex", "resume",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",
				"--ask-for-approval", "on-request",
				"thread-1",
			},
		},
		{
			name: "cursor metadata identity",
			cfg: RestoreConfig{
				Harness:    HarnessCursor,
				Binary:     "cursor-agent",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "chat-1"},
				Permission: PermissionAuto,
			},
			want: []string{"cursor-agent", "--force", "--resume", "chat-1"},
		},
		{
			// opencode resumes by its plugin-captured native id via --session; bypass
			// maps to --auto with the full-access rule riding the caller's config.
			name: "opencode metadata identity",
			cfg: RestoreConfig{
				Harness:    HarnessOpenCode,
				Binary:     "opencode",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "ses_abc"},
				Permission: PermissionBypassPermissions,
				Prompt:     "keep going",
			},
			want: []string{"opencode", "--auto", "--session", "ses_abc", "--prompt", "keep going"},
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
				Permission: PermissionBypassPermissions,
			},
			want: []string{"claude", "--permission-mode", "bypassPermissions", "--model", "claude-4-5", "--resume", ClaudeSessionID("session-1")},
		},
		{
			name: "codex",
			cfg: RestoreConfig{
				Harness:    HarnessCodex,
				Binary:     "codex",
				SessionID:  "session-1",
				Metadata:   map[string]string{MetadataKeyAgentSessionID: "thread-1"},
				Model:      "gpt-5",
				Permission: PermissionAuto,
			},
			want: []string{
				"codex", "resume",
				"-c", "check_for_update_on_startup=false",
				"-c", "notice.hide_rate_limit_model_nudge=true",
				"--ask-for-approval", "on-request",
				"-c", `approvals_reviewer="auto_review"`,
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
				Permission: PermissionAuto,
			},
			want: []string{"cursor-agent", "--force", "--model", "claude-4", "--resume", "chat-1"},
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
		SessionModeStandard: PermissionAuto,
		SessionModeTrusted:  PermissionBypassPermissions,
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
	if !reflect.DeepEqual(cmd, []string{"claude", "--session-id", id}) {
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

// Codex 0.179.0 hooks/list metadata for inert AO_FIXTURE declarations.
func TestCodexSessionHookIdentities(t *testing.T) {
	source := `/<session-flags>/config.toml`
	if runtime.GOOS == "windows" {
		source = `C:\\<session-flags>\\config.toml`
	}
	for _, tt := range []struct{ event, label, matcher, hash string }{
		{"PreToolUse", "pre_tool_use", "", "sha256:08f648e5c924a4e1b34fd763567a8ffa0b92b1e3ddcefe55162e104c32fbc0a6"},
		{"PermissionRequest", "permission_request", "", "sha256:f11673839c6332dee828bf1b16ea7aa049ccc553cdb41641f84482817a12b03b"},
		{"PostToolUse", "post_tool_use", "^(spawn_agent|collaborationspawn_agent)$", "sha256:abff97384b1cd4a8ba67fcb9747c9db45236abb54e7adf6116bef7199a4dfdf3"},
		{"SessionStart", "session_start", "", "sha256:d4820c794e88ceb796efde1eb43ac039890ed72b20f431398537e99cd29ad9bc"},
		{"UserPromptSubmit", "user_prompt_submit", "", "sha256:469c7a47cb7b5b0ed50f5a74b2d16cfc6eacb6ee94873fcba677f37a8de14688"},
		{"SubagentStart", "subagent_start", "", "sha256:cdbe6deac37d5980e6b7917305fc80afa3fb71539a61c983297955b8f42bda35"},
		{"SubagentStop", "subagent_stop", "", "sha256:b46703ffae46e3269e29c8a8577d92a0c62bc1686a83d8d8903f122a86ad651b"},
		{"Stop", "stop", "", "sha256:c8b4f536835e75834a7c6918e2724a921e9412023f07b6b59412ac83ade8e37d"},
		{"Interrupt", "interrupt", "", "sha256:9ba953a2c4b38ff1d644b82b9e9056fc1e4b1cf417e578283795e025bddbc96a"},
	} {
		args, err := CodexSessionHookArgs([]CodexSessionHook{{Event: tt.event, Matcher: tt.matcher, Command: "AO_FIXTURE"}})
		if err != nil {
			t.Fatal(err)
		}
		want := `hooks.state={"` + source + ":" + tt.label + `:0:0"={trusted_hash="` + tt.hash + `"}}`
		if len(args) != 4 || args[3] != want {
			t.Errorf("%s state mismatch: %q", tt.event, args)
		}
	}
}

func TestCodexSessionHookRejectsAmbiguousDefinitions(t *testing.T) {
	hook := CodexSessionHook{Event: "Stop", Command: "AO_FIXTURE"}
	for _, hooks := range [][]CodexSessionHook{{hook, hook}, {hook, {Event: "Unknown", Command: "AO_FIXTURE"}}} {
		if args, err := CodexSessionHookArgs(hooks); err == nil || len(args) > 0 {
			t.Fatal("expected invalid hook set to produce no approvals")
		}
	}
	changed := hook
	changed.Command += " & changed"
	a, err := CodexSessionHookArgs([]CodexSessionHook{hook})
	if err != nil {
		t.Fatal(err)
	}
	b, err := CodexSessionHookArgs([]CodexSessionHook{changed})
	if err != nil {
		t.Fatal(err)
	}
	if a[3] == b[3] || strings.Contains(b[3], "enabled") {
		t.Fatal("changed callback must receive a distinct hash without overriding enablement")
	}
}
