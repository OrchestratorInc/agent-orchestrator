package daemon

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// The one-time pass runs at most once, even when it fails part way: a second
// run would arm again a prompt a person cancelled in between.
func TestArmUsageLimitedTurnsRunsOnceEvenAfterAFailure(t *testing.T) {
	dir := t.TempDir()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	runs := 0
	arm := func(context.Context) error {
		runs++
		return errors.New("one prompt could not be armed")
	}
	armUsageLimitedTurnsOnce(context.Background(), dir, usageLimitBackfillMarker, arm, log)
	armUsageLimitedTurnsOnce(context.Background(), dir, usageLimitBackfillMarker, arm, log)
	if runs != 1 {
		t.Fatalf("passes = %d, want 1", runs)
	}
}

func TestArmUsageLimitedTurnsSkipsWhenItCannotRecordThePass(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "missing")
	runs := 0
	armUsageLimitedTurnsOnce(context.Background(), dir, usageLimitBackfillMarker, func(context.Context) error {
		runs++
		return nil
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if runs != 0 {
		t.Fatalf("passes = %d, want none without a durable marker", runs)
	}
	if _, err := os.Stat(filepath.Join(dir, usageLimitBackfillMarker)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("marker = %v, want none", err)
	}
}

// A start refused for now keeps the scheduled resume; any other failure ends it.
func TestUsageLimitResumeErrKeepsTemporaryRefusalsRetryable(t *testing.T) {
	for _, err := range []error{sessionmanager.ErrResumeInProgress, sessionmanager.ErrInterfaceTransitionInProgress, sessionmanager.ErrHarnessInstallActive} {
		if got := usageLimitResumeErr(err); !errors.Is(got, chatsvc.ErrAgentStartDeferred) || !errors.Is(got, err) {
			t.Fatalf("usageLimitResumeErr(%v) = %v, want it deferred", err, got)
		}
	}
	for _, err := range []error{nil, sessionmanager.ErrTerminated, sessionmanager.ErrNotResumable} {
		if got := usageLimitResumeErr(err); errors.Is(got, chatsvc.ErrAgentStartDeferred) {
			t.Fatalf("usageLimitResumeErr(%v) = %v, want it unchanged", err, got)
		}
	}
}
