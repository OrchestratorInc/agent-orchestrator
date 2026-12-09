package harnessendpoint

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := (*Store)(nil).path("claude-code")
	errorstest.RequireOriginStack(t, err, "harnessendpoint")
	for _, sentinel := range []error{ErrUnsupported, ErrIncompleteOverride, ErrKeyRejected, ErrListingForbidden, ErrNoModelListing} {
		errorstest.RequireStackless(t, sentinel)
	}
}
