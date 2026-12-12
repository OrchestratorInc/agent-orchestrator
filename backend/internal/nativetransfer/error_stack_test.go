package nativetransfer

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := Manifest{Version: formatVersion + 1}.validate()
	errorstest.RequireOriginStack(t, err, "nativetransfer")
	for _, sentinel := range []error{ErrUnsupportedPath, ErrTooLarge, ErrChanged, ErrSegmented} {
		errorstest.RequireStackless(t, sentinel)
	}
}
