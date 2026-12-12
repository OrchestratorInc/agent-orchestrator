package catalogsync

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := build([]byte("not json"))
	errorstest.RequireOriginStack(t, err, "pricing/catalogsync")
	var syntaxErr *json.SyntaxError
	if !errors.As(err, &syntaxErr) {
		t.Fatalf("lost the JSON cause: %v", err)
	}
}
