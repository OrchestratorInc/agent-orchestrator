package config

import (
	"errors"
	"strconv"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	t.Setenv("AO_PORT", "not-a-port")
	_, err := Load()
	errorstest.RequireOriginStack(t, err, "config")
	var numErr *strconv.NumError
	if !errors.As(err, &numErr) {
		t.Fatalf("lost the parse cause: %v", err)
	}
}
