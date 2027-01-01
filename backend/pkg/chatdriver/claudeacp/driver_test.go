package claudeacp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestClaudeACPLaunchEnvAdvertisesProviderModels(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	models := []ports.AgentModelInfo{
		{ID: "claude-opus-4-7"},
		{ID: "claude-sonnet-4-6"},
	}
	env := claudeACPLaunchEnv(map[string]string{"PROJECT_ENV": "kept"}, "/opt/claude", "", models)

	if env["CLAUDE_CODE_EXECUTABLE"] != "/opt/claude" || env["PROJECT_ENV"] != "kept" {
		t.Fatalf("launch env = %#v, want executable and project env preserved", env)
	}
	var config struct {
		AvailableModels []string `json:"availableModels"`
	}
	if err := json.Unmarshal([]byte(env["CLAUDE_MODEL_CONFIG"]), &config); err != nil {
		t.Fatalf("CLAUDE_MODEL_CONFIG = %q: %v", env["CLAUDE_MODEL_CONFIG"], err)
	}
	want := []string{"claude-opus-4-7", "claude-sonnet-4-6"}
	if !reflect.DeepEqual(config.AvailableModels, want) {
		t.Fatalf("availableModels = %v, want %v", config.AvailableModels, want)
	}
}

func TestClaudeACPLaunchEnvPreservesExplicitModelConfiguration(t *testing.T) {
	existing := `{"availableModels":["team-opus"],"modelOverrides":{"team-opus":"arn:team:opus"}}`
	env := claudeACPLaunchEnv(
		map[string]string{"CLAUDE_MODEL_CONFIG": existing},
		"/opt/claude",
		"",
		[]ports.AgentModelInfo{{ID: "claude-opus-4-7"}},
	)
	if env["CLAUDE_MODEL_CONFIG"] != existing {
		t.Fatalf("CLAUDE_MODEL_CONFIG = %q, want explicit user configuration preserved", env["CLAUDE_MODEL_CONFIG"])
	}
}

func TestClaudeACPLaunchEnvAddsModelsBesideExistingOverrides(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	existing := `{"modelOverrides":{"claude-opus-4-7":"arn:team:opus"}}`
	env := claudeACPLaunchEnv(
		map[string]string{"CLAUDE_MODEL_CONFIG": existing},
		"/opt/claude",
		"",
		[]ports.AgentModelInfo{{ID: "claude-opus-4-7"}},
	)
	var config struct {
		AvailableModels []string          `json:"availableModels"`
		ModelOverrides  map[string]string `json:"modelOverrides"`
	}
	if err := json.Unmarshal([]byte(env["CLAUDE_MODEL_CONFIG"]), &config); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(config.AvailableModels, []string{"claude-opus-4-7"}) {
		t.Fatalf("availableModels = %v, want provider model", config.AvailableModels)
	}
	if config.ModelOverrides["claude-opus-4-7"] != "arn:team:opus" {
		t.Fatalf("modelOverrides = %v, want existing override preserved", config.ModelOverrides)
	}
}

func TestClaudeACPLaunchEnvPreservesInvalidModelConfiguration(t *testing.T) {
	for _, value := range []string{"null", "{"} {
		t.Run(value, func(t *testing.T) {
			env := claudeACPLaunchEnv(
				map[string]string{"CLAUDE_MODEL_CONFIG": value},
				"/opt/claude",
				"",
				[]ports.AgentModelInfo{{ID: "claude-opus-4-7"}},
			)
			if env["CLAUDE_MODEL_CONFIG"] != value {
				t.Fatalf("CLAUDE_MODEL_CONFIG = %q, want invalid user value %q preserved for ACP to report", env["CLAUDE_MODEL_CONFIG"], value)
			}
		})
	}
}

func TestClaudeACPLaunchEnvEnablesTodoToolsByDefault(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "")
	env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
	if got := env["CLAUDE_CODE_ENABLE_TODO_TOOLS"]; got != "1" {
		t.Fatalf("CLAUDE_CODE_ENABLE_TODO_TOOLS = %q, want 1 so Claude has a to-do tool", got)
	}
}

func TestClaudeACPLaunchEnvTreatsBlankTodoToolsValueAsNoChoice(t *testing.T) {
	t.Run("project env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "")
		env := claudeACPLaunchEnv(
			map[string]string{"CLAUDE_CODE_ENABLE_TODO_TOOLS": "  "}, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENABLE_TODO_TOOLS"]; got != "1" {
			t.Fatalf("CLAUDE_CODE_ENABLE_TODO_TOOLS = %q, want the default 1 for a blank value", got)
		}
	})
	t.Run("daemon env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "  ")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENABLE_TODO_TOOLS"]; got != "1" {
			t.Fatalf("CLAUDE_CODE_ENABLE_TODO_TOOLS = %q, want the default 1 for a blank value", got)
		}
	})
}

func TestClaudeACPLaunchEnvKeepsConfiguredTodoToolsChoice(t *testing.T) {
	t.Run("project env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "")
		env := claudeACPLaunchEnv(
			map[string]string{"CLAUDE_CODE_ENABLE_TODO_TOOLS": "0"}, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENABLE_TODO_TOOLS"]; got != "0" {
			t.Fatalf("CLAUDE_CODE_ENABLE_TODO_TOOLS = %q, want the project's value kept", got)
		}
	})
	t.Run("daemon env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "0")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got, set := env["CLAUDE_CODE_ENABLE_TODO_TOOLS"]; set {
			t.Fatalf("CLAUDE_CODE_ENABLE_TODO_TOOLS = %q, want the inherited value left alone", got)
		}
	})
}

func TestClaudeACPLaunchEnvNamesOrchestratorEntrypoint(t *testing.T) {
	t.Run("replaces an inherited value", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENTRYPOINT"]; got != "agent-orchestrator" {
			t.Fatalf("CLAUDE_CODE_ENTRYPOINT = %q, want agent-orchestrator", got)
		}
	})
	t.Run("blank project value", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENTRYPOINT", "")
		env := claudeACPLaunchEnv(map[string]string{"CLAUDE_CODE_ENTRYPOINT": " "}, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENTRYPOINT"]; got != "agent-orchestrator" {
			t.Fatalf("CLAUDE_CODE_ENTRYPOINT = %q, want agent-orchestrator for a blank value", got)
		}
	})
	t.Run("project env wins", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts")
		env := claudeACPLaunchEnv(map[string]string{"CLAUDE_CODE_ENTRYPOINT": "custom"}, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ENTRYPOINT"]; got != "custom" {
			t.Fatalf("CLAUDE_CODE_ENTRYPOINT = %q, want the project's value kept", got)
		}
	})
}

func TestClaudeACPLaunchEnvTurnsArtifactsOffByDefault(t *testing.T) {
	t.Run("default", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ARTIFACT", "")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ARTIFACT"]; got != "0" {
			t.Fatalf("CLAUDE_CODE_ARTIFACT = %q, want 0", got)
		}
	})
	t.Run("project env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ARTIFACT", "")
		env := claudeACPLaunchEnv(map[string]string{"CLAUDE_CODE_ARTIFACT": "1"}, "/opt/claude", "", nil)
		if got := env["CLAUDE_CODE_ARTIFACT"]; got != "1" {
			t.Fatalf("CLAUDE_CODE_ARTIFACT = %q, want the project's value kept", got)
		}
	})
	t.Run("daemon env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ARTIFACT", "1")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got, set := env["CLAUDE_CODE_ARTIFACT"]; set {
			t.Fatalf("CLAUDE_CODE_ARTIFACT = %q, want the inherited value left alone", got)
		}
	})
	t.Run("blank project value keeps the daemon's choice", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ARTIFACT", "1")
		env := claudeACPLaunchEnv(map[string]string{"CLAUDE_CODE_ARTIFACT": " "}, "/opt/claude", "", nil)
		if got, set := env["CLAUDE_CODE_ARTIFACT"]; set {
			t.Fatalf("CLAUDE_CODE_ARTIFACT = %q, want no overlay so the daemon's value reaches Claude", got)
		}
	})
}

func TestClaudeACPLaunchEnvDisablesAutoUpdaterByDefault(t *testing.T) {
	t.Run("default", func(t *testing.T) {
		t.Setenv("DISABLE_AUTOUPDATER", "")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got := env["DISABLE_AUTOUPDATER"]; got != "1" {
			t.Fatalf("DISABLE_AUTOUPDATER = %q, want 1", got)
		}
	})
	t.Run("project env", func(t *testing.T) {
		t.Setenv("DISABLE_AUTOUPDATER", "")
		env := claudeACPLaunchEnv(map[string]string{"DISABLE_AUTOUPDATER": "0"}, "/opt/claude", "", nil)
		if got := env["DISABLE_AUTOUPDATER"]; got != "0" {
			t.Fatalf("DISABLE_AUTOUPDATER = %q, want the project's value kept", got)
		}
	})
	t.Run("daemon env", func(t *testing.T) {
		t.Setenv("DISABLE_AUTOUPDATER", "0")
		env := claudeACPLaunchEnv(nil, "/opt/claude", "", nil)
		if got, set := env["DISABLE_AUTOUPDATER"]; set {
			t.Fatalf("DISABLE_AUTOUPDATER = %q, want the inherited value left alone", got)
		}
	})
	t.Run("blank project value keeps daemon choice", func(t *testing.T) {
		t.Setenv("DISABLE_AUTOUPDATER", "0")
		env := claudeACPLaunchEnv(map[string]string{"DISABLE_AUTOUPDATER": " "}, "/opt/claude", "", nil)
		if got, set := env["DISABLE_AUTOUPDATER"]; set {
			t.Fatalf("DISABLE_AUTOUPDATER = %q, want no overlay so the daemon's value reaches Claude", got)
		}
	})
}

func TestClaudeACPLaunchEnvAdvertisesSelectedModelWithoutProviderCatalog(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	env := claudeACPLaunchEnv(nil, "/opt/claude", "claude-opus-4-7", nil)
	var config struct {
		AvailableModels []string `json:"availableModels"`
	}
	if err := json.Unmarshal([]byte(env["CLAUDE_MODEL_CONFIG"]), &config); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(config.AvailableModels, []string{"claude-opus-4-7"}) {
		t.Fatalf("availableModels = %v, want the selected model even without provider discovery", config.AvailableModels)
	}
}

func TestClaudeACPLaunchEnvPreservesNativePickerWithoutProviderCatalog(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	env := claudeACPLaunchEnv(nil, "/opt/claude", "sonnet", nil)
	if got := env["CLAUDE_MODEL_CONFIG"]; got != "" {
		t.Fatalf("CLAUDE_MODEL_CONFIG = %q, want native ACP picker preserved", got)
	}
}

func TestClaudeACPLaunchEnvAddsSelectedProviderModelAsCustomOption(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	t.Setenv("ANTHROPIC_CUSTOM_MODEL_OPTION", "")
	env := claudeACPLaunchEnv(
		nil,
		"/opt/claude",
		"claude-fable-5",
		[]ports.AgentModelInfo{{ID: "claude-fable-5"}},
	)
	if got := env["ANTHROPIC_CUSTOM_MODEL_OPTION"]; got != "claude-fable-5" {
		t.Fatalf("ANTHROPIC_CUSTOM_MODEL_OPTION = %q, want selected provider model", got)
	}
}

func TestClaudeACPLaunchEnvDoesNotAddNativeAliasesAsCustomOptions(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	t.Setenv("ANTHROPIC_CUSTOM_MODEL_OPTION", "")
	for _, alias := range []string{"default", "sonnet", "opus", "haiku", "fable", "opus[1m]", "sonnet[1m]"} {
		t.Run(alias, func(t *testing.T) {
			env := claudeACPLaunchEnv(nil, "/opt/claude", alias, []ports.AgentModelInfo{{ID: alias}})
			if got := env["ANTHROPIC_CUSTOM_MODEL_OPTION"]; got != "" {
				t.Fatalf("ANTHROPIC_CUSTOM_MODEL_OPTION = %q, want native alias omitted", got)
			}
		})
	}
}

func TestClaudeACPLaunchEnvPreservesExplicitCustomModelOption(t *testing.T) {
	t.Setenv("ANTHROPIC_CUSTOM_MODEL_OPTION", "")
	env := claudeACPLaunchEnv(
		map[string]string{"ANTHROPIC_CUSTOM_MODEL_OPTION": "team-model"},
		"/opt/claude",
		"claude-fable-5",
		[]ports.AgentModelInfo{{ID: "claude-fable-5"}},
	)
	if got := env["ANTHROPIC_CUSTOM_MODEL_OPTION"]; got != "team-model" {
		t.Fatalf("ANTHROPIC_CUSTOM_MODEL_OPTION = %q, want explicit user value preserved", got)
	}
}

func TestClaudeACPModelConfigSkipsDiscoveryWhenUserConfigurationMustBePreserved(t *testing.T) {
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
	tests := []struct {
		name     string
		input    map[string]string
		preserve bool
	}{
		{name: "unset"},
		{name: "overrides can be merged", input: map[string]string{
			"CLAUDE_MODEL_CONFIG": `{"modelOverrides":{"team-opus":"arn:team:opus"}}`,
		}},
		{name: "explicit available models", input: map[string]string{
			"CLAUDE_MODEL_CONFIG": `{"availableModels":["team-opus"]}`,
		}, preserve: true},
		{name: "malformed", input: map[string]string{
			"CLAUDE_MODEL_CONFIG": `{`,
		}, preserve: true},
		{name: "null", input: map[string]string{
			"CLAUDE_MODEL_CONFIG": `null`,
		}, preserve: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, preserve := claudeACPModelConfig(tc.input)
			if preserve != tc.preserve {
				t.Fatalf("preserve = %v, want %v", preserve, tc.preserve)
			}
		})
	}
}

func TestClaudeSessionMetaAddsPlanGuidanceWhenTodoToolsAreEnabled(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "")
	appended := func(cfg acpdriver.LaunchConfig) string {
		t.Helper()
		prompt, ok := claudeSessionMeta(cfg)["systemPrompt"].(map[string]any)
		if !ok {
			t.Fatalf("no systemPrompt for %+v", cfg)
		}
		return prompt["append"].(string)
	}
	if got := appended(acpdriver.LaunchConfig{}); got != claudePlanGuidance {
		t.Fatalf("append = %q, want just the plan guidance", got)
	}
	if got := appended(acpdriver.LaunchConfig{SystemPrompt: "AO standing instructions"}); got != "AO standing instructions\n\n"+claudePlanGuidance {
		t.Fatalf("append = %q, want the standing instructions then the plan guidance", got)
	}
}

func TestClaudeSessionMetaOmitsPlanGuidanceWhenTodoToolsAreOff(t *testing.T) {
	for _, off := range []string{"0", "false", "No", "OFF"} {
		t.Run("project env "+off, func(t *testing.T) {
			t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "")
			env := map[string]string{"CLAUDE_CODE_ENABLE_TODO_TOOLS": off}
			if got := claudeSessionMeta(acpdriver.LaunchConfig{Env: env}); got["systemPrompt"] != nil {
				t.Fatalf("meta = %#v, want no system prompt: the to-do tools are off", got)
			}
			prompt := claudeSessionMeta(acpdriver.LaunchConfig{Env: env, SystemPrompt: "AO standing instructions"})["systemPrompt"].(map[string]any)
			if prompt["append"] != "AO standing instructions" {
				t.Fatalf("append = %q, want only the standing instructions", prompt["append"])
			}
		})
	}
	t.Run("daemon env", func(t *testing.T) {
		t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "0")
		if got := claudeSessionMeta(acpdriver.LaunchConfig{}); got["systemPrompt"] != nil {
			t.Fatalf("meta = %#v, want no system prompt: the to-do tools are off", got)
		}
	})
}

func TestClaudeSessionMetaAppendsWithoutReplacingPreset(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "0")
	if got := claudeSessionMeta(acpdriver.LaunchConfig{}); got["systemPrompt"] != nil {
		t.Fatalf("empty prompt metadata = %#v", got)
	}
	meta := claudeSessionMeta(acpdriver.LaunchConfig{SystemPrompt: "AO standing instructions"})
	prompt, ok := meta["systemPrompt"].(map[string]any)
	if !ok {
		t.Fatalf("systemPrompt = %#v", meta["systemPrompt"])
	}
	if prompt["type"] != "preset" || prompt["preset"] != "claude_code" || prompt["append"] != "AO standing instructions" {
		t.Fatalf("systemPrompt = %#v", prompt)
	}
	if options := claudeNestedMap(claudeNestedMap(meta, "claudeCode"), "options"); options["tools"] != nil || options["env"] != nil {
		t.Fatalf("ordinary session received a tool restriction or background env: %#v", options)
	}
}

func TestClaudeSessionMetaDisablesBackgroundTools(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1")
	for _, window := range []string{"", "50000"} {
		t.Run("compact window "+window, func(t *testing.T) {
			meta := claudeSessionMeta(acpdriver.LaunchConfig{
				SystemPrompt: "Return only task title and slug JSON.", DisableTools: true,
				Env: map[string]string{claudeAutoCompactWindowEnv: window},
			})
			if prompt := meta["systemPrompt"]; prompt != "Return only task title and slug JSON." {
				t.Fatalf("background system prompt = %#v, want only the task instructions", prompt)
			}
			options := claudeNestedMap(claudeNestedMap(meta, "claudeCode"), "options")
			tools, ok := options["tools"].([]string)
			if !ok || tools == nil || len(tools) != 0 {
				t.Fatalf("background tools = %#v, want an explicit empty list", options["tools"])
			}
			if options["strictMcpConfig"] != true || !reflect.DeepEqual(options["disallowedTools"], []string{"mcp__*"}) {
				t.Fatalf("background task can inherit MCP tools: %#v", options)
			}
			env, _ := options["env"].(map[string]string)
			if env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] != "1" || env["DISABLE_PROMPT_CACHING"] != "1" {
				t.Fatalf("background env = %#v, want CLAUDE.md files and prompt caching off", env)
			}
			if window != "" {
				if env[claudeAutoCompactWindowEnv] != window {
					t.Fatalf("lost compaction environment: %#v", options)
				}
			}
		})
	}
}

func TestClaudeSessionMetaAsksForSDKSessionState(t *testing.T) {
	for _, cfg := range []acpdriver.LaunchConfig{{}, {DisableTools: true}} {
		got := claudeNestedMap(claudeSessionMeta(cfg), "claudeCode")["emitRawSDKMessages"]
		want := []map[string]string{{"type": "system", "subtype": "session_state_changed"}, {"type": "system", "subtype": "init"}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("emitRawSDKMessages = %#v, want session state changes and the start message", got)
		}
	}
}

func TestClaudeSessionMetaForwardsClaudeCodePromptSuggestions(t *testing.T) {
	meta := claudeSessionMeta(acpdriver.LaunchConfig{PromptSuggestions: true})
	claudeCode := claudeNestedMap(meta, "claudeCode")
	raw, _ := claudeCode["emitRawSDKMessages"].([]map[string]string)
	if options := claudeNestedMap(claudeCode, "options"); options["promptSuggestions"] != true ||
		len(raw) == 0 || raw[len(raw)-1]["type"] != "prompt_suggestion" {
		t.Fatalf("claudeCode = %#v", claudeCode)
	}
	for _, cfg := range []acpdriver.LaunchConfig{{}, {PromptSuggestions: true, DisableTools: true}} {
		claudeCode := claudeNestedMap(claudeSessionMeta(cfg), "claudeCode")
		if options := claudeNestedMap(claudeCode, "options"); options["promptSuggestions"] != nil {
			t.Fatalf("%+v asked for suggestions: %#v", cfg, claudeCode)
		}
	}
}

func TestClaudeSessionMetaTurnsRemoteControlOff(t *testing.T) {
	for _, cfg := range []acpdriver.LaunchConfig{{}, {ReadOnly: true}, {DisableTools: true}} {
		options := claudeNestedMap(claudeNestedMap(claudeSessionMeta(cfg), "claudeCode"), "options")
		if settings := claudeNestedMap(options, "settings"); settings["remoteControlAtStartup"] != false {
			t.Fatalf("%+v settings = %#v, want Remote Control off at startup", cfg, options["settings"])
		}
	}
}

func TestClaudeSessionMetaSendsReviewerToolListsWhenReadOnly(t *testing.T) {
	meta := claudeSessionMeta(acpdriver.LaunchConfig{SystemPrompt: "Review the PR.", ReadOnly: true})
	options := claudeNestedMap(claudeNestedMap(meta, "claudeCode"), "options")
	if !reflect.DeepEqual(options["allowedTools"], claudecode.ReviewerAllowedTools) ||
		!reflect.DeepEqual(options["disallowedTools"], claudecode.ReviewerDisallowedTools) {
		t.Fatalf("read-only options = %#v, want the reviewer tool lists", options)
	}
	if _, restricted := options["tools"]; restricted {
		t.Fatalf("read-only reviewer lost its read tools: %#v", options)
	}
}

func TestClaudeSessionMetaPassesClaudeInChromeOnlyToToolSessions(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_CFC", "")
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".claude.json"), []byte(`{"claudeInChromeDefaultEnabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"CLAUDE_CONFIG_DIR": dir}
	options := claudeNestedMap(claudeNestedMap(claudeSessionMeta(acpdriver.LaunchConfig{Env: env}), "claudeCode"), "options")
	if encoded, _ := json.Marshal(options["extraArgs"]); string(encoded) != `{"chrome":null}` {
		t.Fatalf("extraArgs = %s, want the adapter to pass a bare --chrome", encoded)
	}
	for _, cfg := range []acpdriver.LaunchConfig{{Env: env, DisableTools: true}, {Env: env, ReadOnly: true}} {
		options := claudeNestedMap(claudeNestedMap(claudeSessionMeta(cfg), "claudeCode"), "options")
		if options["extraArgs"] != nil {
			t.Fatalf("%+v got extraArgs %#v", cfg, options["extraArgs"])
		}
	}
}

func TestClaudeSessionMetaKeepsBackgroundTasksToolless(t *testing.T) {
	meta := claudeSessionMeta(acpdriver.LaunchConfig{ReadOnly: true, DisableTools: true})
	options := claudeNestedMap(claudeNestedMap(meta, "claudeCode"), "options")
	if tools, _ := options["tools"].([]string); tools == nil || len(tools) != 0 {
		t.Fatalf("background tools = %#v, want an explicit empty list", options["tools"])
	}
	if !reflect.DeepEqual(options["disallowedTools"], []string{"mcp__*"}) {
		t.Fatalf("background disallowedTools = %#v", options["disallowedTools"])
	}
	if title, _ := options["title"].(string); title == "" {
		t.Fatal("a background task without a title makes Claude Code name it with a model call")
	}
}

func TestClaudeReadOnlySessionPinsDefaultMode(t *testing.T) {
	session := claudeReadOnlySession(acpdriver.LaunchConfig{ReadOnly: true})
	if session.Mode != "default" || session.PermissionPolicy == nil {
		t.Fatalf("read-only session = %#v, want default mode with a policy", session)
	}
}

func TestReviewerPermissionPolicyAllowsOnlyTheSubmitCommands(t *testing.T) {
	const worker = "proj-7"
	// The options claude-agent-acp offers on an ordinary tool permission.
	options := []acpsdk.PermissionOption{
		{OptionId: "reject", Name: "Deny", Kind: acpsdk.PermissionOptionKindRejectOnce},
		{OptionId: "allow", Name: "Allow Once", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "allow_always", Name: "Always Allow", Kind: acpsdk.PermissionOptionKindAllowAlways},
	}
	request := func(kind acpsdk.ToolKind, command string) acpsdk.RequestPermissionRequest {
		return acpsdk.RequestPermissionRequest{Options: options, ToolCall: acpsdk.ToolCallUpdate{
			ToolCallId: "call-1", Kind: acpsdk.Ptr(kind), RawInput: map[string]any{"command": command},
		}}
	}
	post := `printf '%s' '{"event":"COMMENT"}' | gh api --method POST repos/acme/app/pulls/12/reviews --input - --jq '.id'`
	submit := `printf '%s' 'ok' | ao review submit --session ` + worker + ` --run run-1 --verdict approved --body -`
	tests := []struct {
		name   string
		worker string
		req    acpsdk.RequestPermissionRequest
		want   acpsdk.PermissionOptionId
	}{
		{"review POST", worker, request(acpsdk.ToolKindExecute, post), "allow"},
		{"ao review submit for the worker", worker, request(acpsdk.ToolKindExecute, submit), "allow"},
		{"ao review submit for another worker", "proj-8", request(acpsdk.ToolKindExecute, submit), "reject"},
		{"launch without a worker", "", request(acpsdk.ToolKindExecute, post), "reject"},
		{"shell write", worker, request(acpsdk.ToolKindExecute, "touch pwned"), "reject"},
		{"submit with a chained command", worker, request(acpsdk.ToolKindExecute, post+"; rm -rf ."), "reject"},
		{"file edit", worker, request(acpsdk.ToolKindEdit, post), "reject"},
		{"omitted kind", worker, acpsdk.RequestPermissionRequest{Options: options, ToolCall: acpsdk.ToolCallUpdate{
			ToolCallId: "call-1", RawInput: map[string]any{"command": post},
		}}, "reject"},
		{"no input", worker, acpsdk.RequestPermissionRequest{Options: options, ToolCall: acpsdk.ToolCallUpdate{
			ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute),
		}}, "reject"},
		{"only reject always offered", worker, acpsdk.RequestPermissionRequest{Options: []acpsdk.PermissionOption{
			{OptionId: "never", Kind: acpsdk.PermissionOptionKindRejectAlways},
			{OptionId: "allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		}, ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit)}}, "never"},
		// Nothing selectable must still be answered, never parked for a human.
		{"no reject option", worker, acpsdk.RequestPermissionRequest{Options: []acpsdk.PermissionOption{
			{OptionId: "allow_always", Kind: acpsdk.PermissionOptionKindAllowAlways},
		}, ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit)}}, acpdriver.CancelPermission},
		{"submit without allow once", worker, acpsdk.RequestPermissionRequest{Options: []acpsdk.PermissionOption{
			{OptionId: "allow_always", Kind: acpsdk.PermissionOptionKindAllowAlways},
			{OptionId: "reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
		}, ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute),
			RawInput: map[string]any{"command": post}}}, "reject"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, handled := reviewerPermissionPolicy(tt.worker)(ports.PermissionModeAuto, tt.req)
			if !handled || got != tt.want {
				t.Fatalf("policy = (%q, %v), want (%q, true)", got, handled, tt.want)
			}
		})
	}
}

func TestClaudeSessionMetaNeverIncludesReplayContext(t *testing.T) {
	t.Setenv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "0")
	meta := claudeSessionMeta(acpdriver.LaunchConfig{SystemPrompt: "AO standing instructions"})
	prompt := meta["systemPrompt"].(map[string]any)
	if strings.Contains(prompt["append"].(string), "replayed-conversation") {
		t.Fatal("replay context entered the system prompt")
	}
}

func TestClaudeSessionModeUsesAdapterModeIDs(t *testing.T) {
	tests := map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           "",
		ports.PermissionModeAcceptEdits:       "acceptEdits",
		ports.PermissionModeAuto:              "auto",
		ports.PermissionModeBypassPermissions: "bypassPermissions",
	}
	for permission, want := range tests {
		if got := claudeSessionMode(permission); got != want {
			t.Errorf("mode(%q) = %q, want %q", permission, got, want)
		}
	}
}

func TestClaudeSessionOptionsUseACPConfigIDs(t *testing.T) {
	got := claudeSessionOptions(ports.ChatTurnSettings{Model: "sonnet", Effort: "high"})
	want := []acpdriver.SessionOption{{ID: "model", Value: "sonnet"}, {ID: "effort", Value: "high"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

func TestClaudeSessionOptionsNeverSwapAFullIDForAnAlias(t *testing.T) {
	got := claudeSessionOptions(ports.ChatTurnSettings{Model: "claude-haiku-5-5"})
	want := []acpdriver.SessionOption{{ID: "model", Value: "claude-haiku-5-5", Optional: true, Name: "Haiku 5.5"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

func TestClaudeModelNameReadsTheVersion(t *testing.T) {
	for id, want := range map[string]string{"claude-opus-5-5": "Opus 5.5", "claude-sonnet-5": "Sonnet 5", "claude-opus-4-5-20251101": "Opus 4.5", "opus": ""} {
		if got := claudeModelName(id); got != want {
			t.Errorf("claudeModelName(%q) = %q, want %q", id, got, want)
		}
	}
}

func TestValidateClaudeACPExecutableRejectsWindowsCommandShims(t *testing.T) {
	tests := []struct {
		name    string
		binary  string
		goos    string
		wantErr bool
	}{
		{name: "native executable", binary: `C:\\npm\\claude.exe`, goos: "windows"},
		{name: "cmd shim", binary: `C:\\npm\\claude.cmd`, goos: "windows", wantErr: true},
		{name: "bat shim", binary: `C:\\npm\\claude.BAT`, goos: "windows", wantErr: true},
		{name: "non-Windows shim", binary: "/tmp/claude.cmd", goos: "linux"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := validateClaudeACPExecutable(tc.binary, tc.goos)
			if (err != nil) != tc.wantErr {
				t.Fatalf("validateClaudeACPExecutable(%q, %q) error = %v, wantErr %v", tc.binary, tc.goos, err, tc.wantErr)
			}
			if tc.wantErr && !strings.Contains(err.Error(), "native claude.exe") {
				t.Fatalf("error = %q, want actionable native executable guidance", err)
			}
		})
	}
}

func TestRuntimeCommandOverride(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLAUDE_ACP_COMMAND", executable)
	launch, err := resolveRuntime(context.Background())
	if err != nil {
		t.Fatalf("resolveRuntime: %v", err)
	}
	if launch.command != executable || len(launch.args) != 0 {
		t.Fatalf("runtime = %#v", launch)
	}
}

func TestHistoryCheckedLoadDoesNotShareAHost(t *testing.T) {
	t.Setenv("CLAUDE_AGENT_LOGS", "")
	cfg := acpdriver.LaunchConfig{SessionID: "s", SkillSessionID: "s", DataDir: "/data"}
	if !sharesClaudeHost(cfg, nil) {
		t.Fatal("an ordinary chat should share a host")
	}
	cfg.RequireHistory = true
	if sharesClaudeHost(cfg, nil) {
		t.Fatal("a history-checked load shares a host, which replays only the latest turn")
	}
}

type rejectedClaudePlugin struct {
	binary     string
	workingDir string
	env        map[string]string
}

func (p rejectedClaudePlugin) ResolveBinary(context.Context) (string, error) { return p.binary, nil }
func (p *rejectedClaudePlugin) ValidateLaunchAuth(_ context.Context, workingDir string, env map[string]string) (ports.AgentAuthStatus, error) {
	p.workingDir = workingDir
	p.env = env
	return ports.AgentAuthStatusUnauthorized, nil
}

func TestCapabilityProbeDoesNotUseDaemonGlobalClaudeAuth(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLAUDE_ACP_COMMAND", executable)
	_, err = New(&rejectedClaudePlugin{binary: executable}, nil, nil).Probe(context.Background())
	if err != nil {
		t.Fatalf("Probe error = %v, want capability probe independent of global auth", err)
	}
}

func TestLaunchAuthBlocksAConfirmedProjectCredentialRejection(t *testing.T) {
	plugin := &rejectedClaudePlugin{binary: "/tmp/claude"}
	env := map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "AWS_PROFILE": "project-profile"}
	err := validateClaudeLaunchAuth(
		context.Background(), plugin, "/work/project", env, nil,
	)
	if !errors.Is(err, ports.ErrAgentAuthRequired) {
		t.Fatalf("launch auth error = %v, want ErrAgentAuthRequired", err)
	}
	if plugin.workingDir != "/work/project" || !reflect.DeepEqual(plugin.env, env) {
		t.Fatalf("launch auth context = dir %q env %#v, want project cwd and merged launch env", plugin.workingDir, plugin.env)
	}
}

func TestClaudePromptResponseFailureRequiresStructuredLoginAction(t *testing.T) {
	response := acpsdk.PromptResponse{
		StopReason: acpsdk.StopReasonEndTurn,
		Meta: map[string]any{"jetbrains": map[string]any{"air": map[string]any{
			"version": float64(1),
			"sessionFailure": map[string]any{
				"id": "auth-expired", "severity": "error",
				"title":   "Your login has expired.",
				"details": "Run /login to sign in again.",
				"actions": []any{"login"},
			},
		}}},
	}

	err := claudePromptResponseFailure(response, "")
	if !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("error = %v, want ErrChatAuthRequired", err)
	}
}

func TestClaudePromptResponseFailureIgnoresAssistantAuthProse(t *testing.T) {
	response := acpsdk.PromptResponse{
		StopReason: acpsdk.StopReasonEndTurn,
		Meta:       map[string]any{"assistantMessage": "Your OAuth token has expired; please run /login."},
	}
	if err := claudePromptResponseFailure(response, ""); err != nil {
		t.Fatalf("assistant prose classified as terminal auth failure: %v", err)
	}
}

func TestClaudeAuthRejectionNotifiesDaemon(t *testing.T) {
	called := 0
	callback := claudeAuthRejected(func() { called++ })
	callback()
	if called != 1 {
		t.Fatalf("daemon callback calls = %d, want 1", called)
	}
}

func TestClaudePromptResponseFailureRecordsVersionTooOld(t *testing.T) {
	claudecode.ConfigureModelVersionRequirements("")
	t.Cleanup(func() { claudecode.ConfigureModelVersionRequirements("") })
	response := acpsdk.PromptResponse{
		StopReason: acpsdk.StopReasonEndTurn,
		Meta: map[string]any{"jetbrains": map[string]any{"air": map[string]any{
			"version": float64(1),
			"sessionFailure": map[string]any{
				"id": "bad-request", "severity": "error", "category": "bad_request",
				"title": `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.239 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.","details":{"error_code":"claude_code_version_too_old"}}}`,
			},
		}}},
	}

	err := claudePromptResponseFailure(response, "us.anthropic.claude-opus-5-5-v1:0")
	if !errors.Is(err, ports.ErrAgentVersionTooOld) {
		t.Fatalf("error = %v, want ErrAgentVersionTooOld", err)
	}
	if !strings.Contains(err.Error(), "2.1.280") || !strings.Contains(err.Error(), "claude update") || strings.Contains(err.Error(), "API Error") {
		t.Fatalf("error text = %q, want the remedy instead of the raw API error", err.Error())
	}
	if got, ok := claudecode.DefaultModelVersionRequirements().Required("us.anthropic.claude-opus-5-5-v1:0"); !ok || got != "2.1.280" {
		t.Fatalf("recorded requirement = %q, %v", got, ok)
	}

	if err := claudePromptResponseFailure(response, "opus"); !errors.Is(err, ports.ErrAgentVersionTooOld) {
		t.Fatalf("alias error = %v, want ErrAgentVersionTooOld", err)
	}
	if _, ok := claudecode.DefaultModelVersionRequirements().Required("opus"); ok {
		t.Fatal("recorded a version requirement for an alias")
	}
}

// writeClaudeTranscript records model as the answer to sessionID's last turn
// and returns a launch config whose Claude home holds that transcript.
func writeClaudeTranscript(t *testing.T, aoSession domain.SessionID, sessionID, model string) acpdriver.LaunchConfig {
	t.Helper()
	configDir := t.TempDir()
	projectDir := filepath.Join(configDir, "projects", "-work")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	transcript := `{"type":"assistant","message":{"model":"` + model + `"}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, sessionID+".jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	return acpdriver.LaunchConfig{SessionID: aoSession, Env: map[string]string{"CLAUDE_CONFIG_DIR": configDir}}
}

var claudeTestCatalog = []ports.AgentModelInfo{
	{ID: "opus"},
	{ID: "claude-opus-4-8"},
	{ID: "claude-opus-5-5"},
	{ID: "claude-sonnet-5-5"},
	{ID: "claude-haiku-4-5-20251001"},
}

func TestClaudeServedModelAliasResolvingToNewestIsNotAReroute(t *testing.T) {
	const sessionID = "8320947f-5806-4579-943f-b23a943bac1f"
	cfg := writeClaudeTranscript(t, "ao-1", sessionID, "claude-opus-5-5")
	aliases := newClaudeAliasCatalog()
	aliases.record(cfg.SessionID, claudeTestCatalog)

	for _, alias := range []string{"opus", "opus[1m]", "Opus"} {
		if served, reason := aliases.servedModel(context.Background(), cfg, sessionID, alias); served != "" || reason != "" {
			t.Fatalf("%s resolving to the newest Opus reported a reroute: served = %q, reason = %q", alias, served, reason)
		}
	}
}

func TestClaudeServedModelAliasResolvingToOlderIsAReroute(t *testing.T) {
	const sessionID = "8320947f-5806-4579-943f-b23a943bac1f"
	cfg := writeClaudeTranscript(t, "ao-1", sessionID, "claude-opus-4-8")
	aliases := newClaudeAliasCatalog()
	aliases.record(cfg.SessionID, claudeTestCatalog)

	served, reason := aliases.servedModel(context.Background(), cfg, sessionID, "opus")
	if served != "claude-opus-4-8" {
		t.Fatalf("served = %q, want claude-opus-4-8", served)
	}
	for _, want := range []string{`"opus"`, "claude-opus-4-8", "claude-opus-5-5", "claude update"} {
		if !strings.Contains(reason, want) {
			t.Fatalf("reason = %q, want it to mention %s", reason, want)
		}
	}
}

func TestClaudeServedModelReportsNothingItCannotCompare(t *testing.T) {
	const sessionID = "8320947f-5806-4579-943f-b23a943bac1f"
	cfg := writeClaudeTranscript(t, "ao-1", sessionID, "claude-opus-4-8")
	aliases := newClaudeAliasCatalog()

	// No catalog recorded for this session: a guessed comparison is worse than none.
	if served, _ := aliases.servedModel(context.Background(), cfg, sessionID, "opus"); served != "" {
		t.Fatalf("reported %q without a catalog", served)
	}

	aliases.record(cfg.SessionID, claudeTestCatalog)
	// A concrete selection is never rerouted by alias resolution.
	if served, _ := aliases.servedModel(context.Background(), cfg, sessionID, "claude-opus-4-8"); served != "" {
		t.Fatalf("concrete model reported as rerouted to %q", served)
	}
	// "default" names no family, so there is nothing to compare against.
	if served, _ := aliases.servedModel(context.Background(), cfg, sessionID, "default"); served != "" {
		t.Fatalf("default reported as rerouted to %q", served)
	}
	// Another session's catalog does not apply.
	other := cfg
	other.SessionID = "ao-2"
	if served, _ := aliases.servedModel(context.Background(), other, sessionID, "opus"); served != "" {
		t.Fatalf("used another session's catalog, reported %q", served)
	}
	// A relaunch without a catalog forgets the old one.
	aliases.record(cfg.SessionID, nil)
	if served, _ := aliases.servedModel(context.Background(), cfg, sessionID, "opus"); served != "" {
		t.Fatalf("kept a stale catalog, reported %q", served)
	}
}

func TestClaudeFamilyVersion(t *testing.T) {
	cases := map[string]string{
		"claude-opus-5-5":           "opus 5.5",
		"claude-haiku-4-5-20251001": "haiku 4.5",
		"claude-opus-4-20250514":    "opus 4",
		"us.anthropic.claude-opus":  " ",
		"opus":                      " ",
	}
	for id, want := range cases {
		family, version := claudeFamilyVersion(id)
		parts := make([]string, len(version))
		for i, n := range version {
			parts[i] = strconv.Itoa(n)
		}
		if got := family + " " + strings.Join(parts, "."); got != want {
			t.Errorf("claudeFamilyVersion(%q) = %q, want %q", id, got, want)
		}
	}
}

// isolateClaudeSettings keeps this machine's Claude settings out of a test.
func isolateClaudeSettings(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("ANTHROPIC_MODEL", "")
	t.Setenv("ANTHROPIC_CUSTOM_MODEL_OPTION", "")
	t.Setenv("CLAUDE_MODEL_CONFIG", "")
}

// A gateway that lists no models is known to serve only the model configured
// for it. A native alias stays with Claude Code, and none configured is none.
func TestClaudeConfiguredModelsOfAnUnlistedGateway(t *testing.T) {
	isolateClaudeSettings(t)
	for _, tc := range []struct {
		model string
		want  []ports.AgentModelInfo
	}{
		{"gateway-model", []ports.AgentModelInfo{{ID: "gateway-model", Label: "gateway-model", IsDefault: true}}},
		{"sonnet[1m]", []ports.AgentModelInfo{{ID: "sonnet[1m]", Label: "sonnet[1m]", IsDefault: true}}},
		{"opus", nil},
		{"", nil},
	} {
		env := map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com", "ANTHROPIC_MODEL": tc.model}
		if got := claudeConfiguredModels(context.Background(), t.TempDir(), env); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("ANTHROPIC_MODEL=%q: models = %+v, want %+v", tc.model, got, tc.want)
		}
	}
}

// With only the configured model, Claude Code's picker offers that model and
// none of its own aliases, and the custom option lets it select the gateway ID.
func TestClaudeACPLaunchEnvLimitsAnUnlistedGatewayToItsModel(t *testing.T) {
	isolateClaudeSettings(t)
	models := []ports.AgentModelInfo{{ID: "gateway-model", Label: "gateway-model", IsDefault: true}}
	env := claudeACPLaunchEnv(map[string]string{"ANTHROPIC_MODEL": "gateway-model"}, "/opt/claude", "gateway-model", models)
	var config struct {
		AvailableModels []string `json:"availableModels"`
	}
	if err := json.Unmarshal([]byte(env["CLAUDE_MODEL_CONFIG"]), &config); err != nil {
		t.Fatalf("CLAUDE_MODEL_CONFIG = %q: %v", env["CLAUDE_MODEL_CONFIG"], err)
	}
	if !reflect.DeepEqual(config.AvailableModels, []string{"gateway-model"}) {
		t.Fatalf("availableModels = %v, want only the gateway's model", config.AvailableModels)
	}
	if env["ANTHROPIC_CUSTOM_MODEL_OPTION"] != "gateway-model" {
		t.Fatalf("ANTHROPIC_CUSTOM_MODEL_OPTION = %q, want the gateway's model", env["ANTHROPIC_CUSTOM_MODEL_OPTION"])
	}
}

// The model IDs added to the endpoint follow its default, so a session can
// switch among them, and Claude Code's aliases stay out even then.
func TestClaudeConfiguredModelsIncludeTheAddedModels(t *testing.T) {
	isolateClaudeSettings(t)
	env := map[string]string{
		"ANTHROPIC_BASE_URL": "https://gateway.example.com", "ANTHROPIC_MODEL": "added-2",
		harnessendpoint.ClaudeModelListEnv: "added-1,opus,added-2",
	}
	want := []ports.AgentModelInfo{
		{ID: "added-2", Label: "added-2", IsDefault: true},
		{ID: "added-1", Label: "added-1"},
	}
	if got := claudeConfiguredModels(context.Background(), t.TempDir(), env); !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %+v, want %+v", got, want)
	}
}

func TestFailureOriginStack(t *testing.T) {
	err := checkpointUnsettled("missing boundary")
	var mismatch *ports.ChatHistoryUnsettledError
	if !errors.As(err, &mismatch) {
		t.Fatalf("error = %v, want checkpoint mismatch", err)
	}
	errorstest.RequireOriginStack(t, err, "pkg/chatdriver/claudeacp")
}

// A V2 orchestrator's workspace stays read-only through Claude's own deny rules;
// its artifacts, outside the workspace, are approved edit by edit.
func TestClaudeSessionMetaDeniesWorkspaceEditsWithoutFileEdits(t *testing.T) {
	options := claudeNestedMap(claudeNestedMap(claudeSessionMeta(acpdriver.LaunchConfig{NoFileEdits: true, WorkspacePath: "/work/repo"}), "claudeCode"), "options")
	if !reflect.DeepEqual(options["disallowedTools"], []string{"Edit(//work/repo/**)", "Write(//work/repo/**)"}) {
		t.Fatalf("orchestrator options = %#v, want workspace edits denied", options)
	}
	if !reflect.DeepEqual(options["allowedTools"], []string{"mcp__ao__subagent_start"}) {
		t.Fatalf("orchestrator lost its allowed tools: %#v", options)
	}
	worker := claudeNestedMap(claudeNestedMap(claudeSessionMeta(acpdriver.LaunchConfig{}), "claudeCode"), "options")
	if _, denied := worker["disallowedTools"]; denied {
		t.Fatalf("worker options = %#v, want no denied tools", worker)
	}
}

func TestHostedCompactionDoesNotChangeDesktopMessages(t *testing.T) {
	if config(nil, nil, nil).CompactionMessage != nil {
		t.Fatal("desktop compaction messages gained a hosted normalizer")
	}
	for text, status := range map[string]string{"Compacting...": "started", "\n\nCompacting completed.": "completed", "\n\nCompacting failed: limit": "failed"} {
		report, ok := claudeCompactionMessage(text, nil)
		if !ok || report.Status != status {
			t.Fatalf("report=%+v recognized=%v", report, ok)
		}
	}
}

func TestClaudeLaunchChecksPickerRevisionWithoutRejectingCustomModels(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell CLI fixture")
	}
	isolateClaudeSettings(t)
	claudecode.InvalidateAuthCache()
	t.Cleanup(claudecode.InvalidateAuthCache)
	ctx := t.Context()
	binary := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(binary, []byte(`#!/bin/sh
if [ "$1" = "--version" ]; then echo "3.1.1 (Claude Code)"; exit; fi
echo '{"loggedIn":true,"apiProvider":"gateway"}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLAUDE_ACP_COMMAND", binary)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("x-api-key") != "synthetic-B" {
			t.Error("wrong credential")
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"only-b"}]}`))
	}))
	defer server.Close()
	env := map[string]string{"ANTHROPIC_BASE_URL": server.URL, "ANTHROPIC_API_KEY": "synthetic-A", "CLAUDE_CODE_OAUTH_TOKEN": "", "ANTHROPIC_AUTH_TOKEN": ""}
	dir := t.TempDir()
	input := acpdriver.LaunchConfig{WorkspacePath: dir, Env: env, Model: "only-a", ModelLoginRevision: agentcreds.ClaudeLoginRevision(ctx, dir, env)}
	if input.ModelLoginRevision == "" {
		t.Fatal("missing revision")
	}
	driver := config(rejectedClaudePlugin{binary: binary}, nil, nil)
	env["ANTHROPIC_API_KEY"] = "synthetic-B"
	if _, err := driver.Launch(ctx, input); !errors.Is(err, ports.ErrModelLoginChanged) || calls.Load() != 0 {
		t.Fatalf("stale launch: %v requests=%d", err, calls.Load())
	}
	input.ModelLoginRevision = agentcreds.ClaudeLoginRevision(ctx, dir, env)
	if _, err := driver.Launch(ctx, input); !errors.Is(err, ports.ErrModelLoginChanged) {
		t.Fatalf("unlisted pick became custom: %v", err)
	}
	env["CLAUDE_MODEL_CONFIG"] = `{"availableModels":["team-opus"]}`
	if _, err := driver.Launch(ctx, input); !errors.Is(err, ports.ErrModelLoginChanged) {
		t.Fatalf("restricted selection became custom: %v", err)
	}
	input.Model = "team-opus"
	if _, err := driver.Launch(ctx, input); err != nil {
		t.Fatalf("configured selection: %v", err)
	}
	delete(env, "CLAUDE_MODEL_CONFIG")
	for _, selected := range []string{"sonnet", "gateway-model"} {
		input.Model = selected
		env[harnessendpoint.ClaudeModelListEnv] = "gateway-model"
		if _, err := driver.Launch(ctx, input); err != nil {
			t.Fatalf("intentional model %s: %v", selected, err)
		}
	}
	input.Model = "only-b"
	if _, err := driver.Launch(ctx, input); err != nil {
		t.Fatalf("valid pick: %v", err)
	}
	env["ANTHROPIC_API_KEY"] = "synthetic-A"
	if err := driver.CheckOpening(ctx, input); !errors.Is(err, ports.ErrModelLoginChanged) {
		t.Fatalf("switch before first prompt: %v", err)
	}
	env["ANTHROPIC_API_KEY"] = "synthetic-B"
	input.ModelLoginRevision = ""
	input.Model = "my-custom-model"
	launch, err := driver.Launch(ctx, input)
	if err != nil || launch.Env["ANTHROPIC_CUSTOM_MODEL_OPTION"] != input.Model || calls.Load() != 1 {
		t.Fatalf("custom: %v option=%q requests=%d", err, launch.Env["ANTHROPIC_CUSTOM_MODEL_OPTION"], calls.Load())
	}
	signedOut := config(&rejectedClaudePlugin{binary: binary}, nil, nil)
	if _, err := signedOut.Launch(ctx, input); !errors.Is(err, ports.ErrAgentAuthRequired) {
		t.Fatalf("legacy signed out: %v", err)
	}
	if err := signedOut.CheckOpening(ctx, input); !errors.Is(err, ports.ErrAgentAuthRequired) {
		t.Fatalf("logout before first prompt: %v", err)
	}
}
