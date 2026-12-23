package stakpakacp

import (
	"context"
	"os"
	"reflect"
	"strings"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

func TestConfigurePassesTheSystemPromptFile(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "s1", SystemPrompt: "rules"})
	if err != nil {
		t.Fatal(err)
	}
	if len(args) != 3 || args[1] != "--system-prompt-file" {
		t.Fatalf("args = %#v", args)
	}
	if data, err := os.ReadFile(args[2]); err != nil || strings.TrimSpace(string(data)) != "rules" {
		t.Fatalf("prompt file = %q, %v", data, err)
	}
	bare, _, _ := configure(context.Background(), acpdriver.LaunchConfig{})
	if !reflect.DeepEqual(bare, []string{"acp"}) {
		t.Fatalf("args = %#v", bare)
	}
}
