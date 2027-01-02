package store_test

import (
	"context"
	"testing"
	"time"
)

func TestNotificationsRevampDefaultsOffAndPersists(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || initial.NotificationsRevamp {
		t.Fatalf("initial = %+v, %v; want notifications revamp off", initial, err)
	}
	for _, enabled := range []bool{true, false} {
		if err := s.SetNotificationsRevamp(ctx, enabled, time.Now()); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAppSettings(ctx)
		if err != nil || got.NotificationsRevamp != enabled {
			t.Fatalf("after set %v: %+v, %v", enabled, got, err)
		}
	}
}
