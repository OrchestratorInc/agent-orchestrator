package sessionmove

import (
	"errors"
	"io"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := remoteError(&gitError{args: []string{"push"}, stderr: "[remote rejected] main (protected branch)", err: io.EOF}, "")
	errorstest.RequireOriginStack(t, err, "sessionmove")
	var gitErr *gitError
	if !errors.Is(err, ErrRemoteRejected) || !errors.As(err, &gitErr) {
		t.Fatalf("lost the sentinel or the git cause: %v", err)
	}
	for _, sentinel := range []error{ErrRemoteRejected, ErrRemoteAuth, ErrMissingCommit, ErrLocalAhead, ErrDefaultBranch} {
		errorstest.RequireStackless(t, sentinel)
	}
}
