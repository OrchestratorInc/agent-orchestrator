package daemon

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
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
