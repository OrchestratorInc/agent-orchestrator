package chat

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestControllerGateTimeoutRecordsWhereTheWaitGaveUp(t *testing.T) {
	gate := make(controllerGate, 1)
	gate <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	err := gate.lock(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lock error = %v, want context.DeadlineExceeded", err)
	}
	errorstest.RequireOriginStack(t, err, "service/chat")
}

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
