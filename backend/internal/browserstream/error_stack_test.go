package browserstream_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserstream"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestSubscribeWithoutSessionCarriesOriginStack(t *testing.T) {
	_, err := browserstream.New(nil, "token").Subscribe(context.Background(), "")
	errorstest.RequireOriginStack(t, err, "browserstream")
	errorstest.RequireStackless(t, browserstream.ErrUnavailable)
}
