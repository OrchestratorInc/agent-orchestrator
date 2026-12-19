package openinterpreteracp

import (
	"context"
	"errors"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Background tasks ask for a text-only turn; the binding must refuse it before
// the provider starts with its tools on.
func TestLaunchRefusesDisabledTools(t *testing.T) {
	_, _, err := launch(context.Background(), acpdriver.LaunchConfig{DisableTools: true})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("err = %v, want ErrChatCapabilityUnavailable", err)
	}
}
