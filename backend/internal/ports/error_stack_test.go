package ports

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := ValidateChatFileReference(ChatFileReference{ReferenceFormat: "numbered-v2"})
	errorstest.RequireOriginStack(t, err, "ports")
	if got, want := err.Error(), "invalid annotation reference format"; got != want {
		t.Fatalf("error text = %q, want %q", got, want)
	}
	for _, sentinel := range []error{ErrSCMNotFound, ErrStyledTerminalOutputUnavailable} {
		errorstest.RequireStackless(t, sentinel)
	}
}
