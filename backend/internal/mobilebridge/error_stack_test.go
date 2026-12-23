package mobilebridge

import (
	"errors"
	"io/fs"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := Load(t.TempDir())
	errorstest.RequireOriginStack(t, err, "mobilebridge")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
	for _, sentinel := range []error{ErrTooManyDevices, errFixedTunnelReady, errFixedTunnelChanged, errLidHelperUpgrade, errNotLinked, errHostRefused, errNoFixedAddresses} {
		errorstest.RequireStackless(t, sentinel)
	}
}
