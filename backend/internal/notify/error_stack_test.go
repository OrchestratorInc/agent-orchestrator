package notify

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := (*Manager)(nil).Notify(context.Background(), Intent{})
	errorstest.RequireOriginStack(t, err, "notify")
}
