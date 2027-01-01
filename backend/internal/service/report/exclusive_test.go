package report

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestExclusiveStopsWaitingWhenItsContextEnds(t *testing.T) {
	c := NewCoordinator(CoordinatorDeps{})
	c.mu.Lock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	ran := false
	if err := c.Exclusive(ctx, func() { ran = true }); !errors.Is(err, context.DeadlineExceeded) || ran {
		t.Fatalf("Exclusive = %v, ran %v; want the context error without running", err, ran)
	}
	c.mu.Unlock()

	done := make(chan error, 1)
	go func() { done <- c.Exclusive(context.Background(), func() { ran = true }) }()
	select {
	case err := <-done:
		if err != nil || !ran {
			t.Fatalf("Exclusive after the delivery = %v, ran %v", err, ran)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the lock was not released after the canceled wait")
	}
}
