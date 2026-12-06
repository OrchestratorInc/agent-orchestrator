package report

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := (&Coordinator{}).RunDue(context.Background())
	errorstest.RequireOriginStack(t, err, "service/report")
}
