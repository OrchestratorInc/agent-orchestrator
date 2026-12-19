package freehandacp

import (
	"context"
	"errors"
	"reflect"
	"testing"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// --model belongs to the top-level command: `freehand acp --model M` is a usage error.
func TestConfigurePutsModelBeforeSubcommand(t *testing.T) {
	for model, want := range map[string][]string{
		"":          {"acp"},
		" gpt-5.5 ": {"--model", "gpt-5.5", "acp"},
	} {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Model: model})
		if err != nil || !reflect.DeepEqual(args, want) {
			t.Errorf("model %q: args = %#v, %v, want %#v", model, args, err, want)
		}
	}
}

// Background tasks ask for a text-only turn; the binding must refuse it before
// the provider starts with its tools on.
func TestLaunchRefusesDisabledTools(t *testing.T) {
	_, _, err := launch(context.Background(), acpdriver.LaunchConfig{DisableTools: true})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("err = %v, want ErrChatCapabilityUnavailable", err)
	}
}
