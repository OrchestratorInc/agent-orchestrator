package daemon

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"
)

// A reconcile blocked on reviewer chat recovery (which waits for the listener)
// must not hold up boot, must still run before the observer, and shutdown must
// release the goroutine without starting the observer.
func TestRunAutomationsDoesNotBlockOnReconcile(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	release := make(chan struct{})
	reconciled := make(chan struct{})
	reconcile := func(ctx context.Context) error {
		close(reconciled)
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	started := make(chan struct{})
	start := func(context.Context) <-chan struct{} {
		close(started)
		return make(chan struct{})
	}

	returned := make(chan (<-chan struct{}), 1)
	go func() {
		returned <- runAutomations(ctx, reconcile, start, slog.New(slog.NewTextHandler(io.Discard, nil)))
	}()
	var done <-chan struct{}
	select {
	case done = <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("runAutomations blocked on a blocking Reconcile")
	}
	<-reconciled
	select {
	case <-started:
		t.Fatal("observer started before reconcile finished")
	case <-done:
		t.Fatal("done closed while reconcile still running")
	default:
	}

	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("shutdown did not release the in-flight reconcile")
	}
	select {
	case <-started:
		t.Fatal("observer started after shutdown")
	default:
	}
}
