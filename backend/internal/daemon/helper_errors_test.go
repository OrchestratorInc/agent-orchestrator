package daemon

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestHelperErrorDrainReportsAtStartAndOnEachTick(t *testing.T) {
	dir := t.TempDir()
	helpererrors.WriteError(dir, helpererrors.ProcessChatHost, errors.New("first"))
	var reported atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runHelperErrorDrain(ctx, dir, 10*time.Millisecond, func(context.Context, helpererrors.Record) { reported.Add(1) })
	}()
	waitFor(t, func() bool { return reported.Load() == 1 })
	helpererrors.WriteError(dir, helpererrors.ProcessMCP, errors.New("second"))
	waitFor(t, func() bool { return reported.Load() == 2 })
	cancel()
	<-done
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
