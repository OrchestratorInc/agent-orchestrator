package canvas

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := (*Store)(nil).Dir("ao-1")
	errorstest.RequireOriginStack(t, err, "canvas")
	for _, sentinel := range []error{ErrInvalid, ErrFrameNotFound, ErrFrameChanged, ErrCommentNotFound} {
		errorstest.RequireStackless(t, sentinel)
	}
}
