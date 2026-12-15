package minimaxcodeacp

import (
	"context"
	"os"
	"reflect"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

func TestConfigureAppendsStandingInstructionsFromAFile(t *testing.T) {
	cfg := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "s1", SystemPrompt: "be careful"}
	args, _, err := configure(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) != 3 || args[0] != "acp" || args[1] != "--append-system-prompt-file" {
		t.Fatalf("args = %#v", args)
	}
	data, err := os.ReadFile(args[2])
	if err != nil || string(data) != "be careful\n" && string(data) != "be careful" {
		t.Fatalf("prompt file = %q, %v", data, err)
	}
	bare, _, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil || !reflect.DeepEqual(bare, []string{"acp"}) {
		t.Fatalf("no prompt: args = %#v, %v", bare, err)
	}
}
