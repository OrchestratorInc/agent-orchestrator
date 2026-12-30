package daemon

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// A resume refused because the session is busy (a move export holds it) or
// moving started nothing; one that failed for good still counts.
func TestSweepResumeErrMarksRefusalsThatStartNothing(t *testing.T) {
	for _, err := range []error{sessionmanager.ErrResumeInProgress, sessionmanager.ErrMovePending, sessionmanager.ErrTransferPending, sessionmanager.ErrInterfaceTransitionInProgress,
		sessionmanager.ErrStatusUnverified, errors.Join(sessionmanager.ErrNotResumable, sessionmanager.ErrNativeHistoryUnchecked)} {
		if got := sweepResumeErr(errors.Errorf("resume agent mer-1: %w", err)); !errors.Is(got, lifecycle.ErrResumeRefused) || !errors.Is(got, err) {
			t.Fatalf("%v: got %v, want it marked refused and kept", err, got)
		}
	}
	if got := sweepResumeErr(sessionmanager.ErrNotResumable); errors.Is(got, lifecycle.ErrResumeRefused) {
		t.Fatalf("a resume that cannot happen is marked refused: %v", got)
	}
	if sweepResumeErr(nil) != nil {
		t.Fatal("a resume that started is reported as an error")
	}
}
