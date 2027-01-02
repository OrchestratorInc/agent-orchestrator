package notification

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := New(Deps{}).List(context.Background(), ListFilter{})
	errorstest.RequireOriginStack(t, err, "service/notification")
}
