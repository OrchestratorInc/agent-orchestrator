package chat

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := readRenderHeights(func() {})
	errorstest.RequireOriginStack(t, err, "service/chat")
	var unsupported *json.UnsupportedTypeError
	if !errors.As(err, &unsupported) {
		t.Fatalf("lost the encoding cause: %v", err)
	}
}
