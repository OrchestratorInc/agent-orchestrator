package kiroacp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kiro"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

func TestConfigureSelectsWorkspaceCustomAgent(t *testing.T) {
	workspace := t.TempDir()
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{
		WorkspacePath: workspace,
		SystemPrompt:  "Follow AO rules.",
	})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"acp", "--agent", kiro.AgentName}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	if env != nil {
		t.Fatalf("env = %#v, want nil", env)
	}
	data, err := os.ReadFile(filepath.Join(workspace, ".kiro", "agents", "ao.json"))
	if err != nil {
		t.Fatalf("read prepared agent: %v", err)
	}
	var agent struct {
		Name   string `json:"name"`
		Prompt string `json:"prompt"`
	}
	if err := json.Unmarshal(data, &agent); err != nil {
		t.Fatalf("decode prepared agent: %v", err)
	}
	if agent.Name != kiro.AgentName || agent.Prompt != "Follow AO rules." {
		t.Fatalf("prepared agent = %#v", agent)
	}
}

func TestConfigureReplacesLegacyPromptURI(t *testing.T) {
	const savedPrompt = "  Préserve the \"quoted\" prompt.\r\nSecond line.\n"
	for _, test := range []struct {
		name, sourceSession, inlinePrompt, want string
		writeFile                               bool
	}{
		{name: "saved prompt", sourceSession: "session", writeFile: true, want: savedPrompt},
		{name: "different session", sourceSession: "another-session", writeFile: true},
		{name: "missing prompt", sourceSession: "session"},
		{name: "explicit prompt wins", sourceSession: "session", writeFile: true, inlinePrompt: "current", want: "current"},
	} {
		t.Run(test.name, func(t *testing.T) {
			workspace := t.TempDir()
			dataDir := filepath.Join(t.TempDir(), "data with spaces")
			promptFile := filepath.Join(dataDir, "prompts", test.sourceSession, "system.md")
			if test.writeFile {
				if err := os.MkdirAll(filepath.Dir(promptFile), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(promptFile, []byte(savedPrompt), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			profile := filepath.Join(workspace, ".kiro", "agents", "ao.json")
			if err := os.MkdirAll(filepath.Dir(profile), 0o700); err != nil {
				t.Fatal(err)
			}
			legacy, err := json.Marshal(map[string]string{
				"prompt": "file://" + filepath.ToSlash(promptFile), "model": "terminal-model", "welcomeMessage": "keep this",
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(profile, legacy, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, err := configure(t.Context(), acpdriver.LaunchConfig{
				WorkspacePath: workspace, DataDir: dataDir, SessionID: "session", SystemPrompt: test.inlinePrompt,
			}); err != nil {
				t.Fatal(err)
			}
			prepared, err := os.ReadFile(profile)
			if err != nil {
				t.Fatal(err)
			}
			var agent struct {
				Model, WelcomeMessage string
				Prompt                *string
			}
			if err := json.Unmarshal(prepared, &agent); err != nil {
				t.Fatal(err)
			}
			if agent.Model != "terminal-model" || agent.WelcomeMessage != "keep this" {
				t.Fatalf("prepared agent lost existing config: %s", prepared)
			}
			if test.want == "" && agent.Prompt != nil || test.want != "" && (agent.Prompt == nil || *agent.Prompt != test.want) {
				t.Fatalf("prepared prompt should be %q, got %s", test.want, prepared)
			}
		})
	}
}
