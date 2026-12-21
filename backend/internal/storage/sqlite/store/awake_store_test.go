package store_test

import (
	"context"
	"testing"
)

func TestAwakeIntentRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.LoadAwake(ctx)
	if err != nil || initial != "{}" {
		t.Fatalf("initial=%s err=%v", initial, err)
	}
	if err := s.SaveAwake(ctx, `{"version":1,"paused":true}`); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveAwake(ctx, `broken`); err == nil {
		t.Fatal("invalid durable JSON accepted")
	}
	got, err := s.LoadAwake(ctx)
	if err != nil || got != `{"version":1,"paused":true}` {
		t.Fatalf("intent lost: %s %v", got, err)
	}
}
