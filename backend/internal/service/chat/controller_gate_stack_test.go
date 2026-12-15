package chat

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

// A chat-view heartbeat that timed out waiting for a busy controller reached
// Sentry with only the HTTP handler's frames (AO-DAEMON-CA): the gate
// returned the bare context error. It now records where the wait gave up.
func TestControllerGateTimeoutRecordsWhereTheWaitGaveUp(t *testing.T) {
	gate := make(controllerGate, 1)
	gate <- struct{}{} // held by another request
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	err := gate.lock(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lock error = %v, want context.DeadlineExceeded", err)
	}
	errorstest.RequireOriginStack(t, err, "service/chat")
}

// A view that joined a slow in-flight wake and ran out of time returned the
// bare context error too (AO-DAEMON-CA).
func TestJoinedWakeTimeoutRecordsWhereTheWaitGaveUp(t *testing.T) {
	s := New(Options{})
	s.SetWakeCallback(func(context.Context, domain.SessionID) error { return nil })
	id := domain.SessionID("ses_joined_wake")
	s.wakeRuns[id] = &wakeRun{done: make(chan struct{}), started: time.Now()}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	err := s.wakeHibernated(ctx, id)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("wake error = %v, want context.DeadlineExceeded", err)
	}
	errorstest.RequireOriginStack(t, err, "service/chat")
}
