package primeagentacp

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// Background tasks ask for a text-only turn; the binding must refuse it before
// the provider starts with its tools on.
func TestLaunchRefusesDisabledTools(t *testing.T) {
	_, _, err := launch(primeagent.New())(context.Background(), acpdriver.LaunchConfig{DisableTools: true})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("err = %v, want ErrChatCapabilityUnavailable", err)
	}
}
