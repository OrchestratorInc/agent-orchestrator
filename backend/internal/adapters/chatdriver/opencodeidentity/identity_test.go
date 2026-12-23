package opencodeidentity

import (
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestFailureOriginStack(t *testing.T) {
	_, err := Decode(domain.HarnessOpenCodeV2, "")
	if !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/opencodeidentity")
}
