package store_test

import (
	"context"
	"testing"
	"time"
)

func TestTestSuiteIsOffUntilSwitchedOn(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if initial, err := s.GetAppSettings(ctx); err != nil || initial.TestSuite {
		t.Fatalf("at first: on=%v, %v", initial.TestSuite, err)
	}
	for _, enabled := range []bool{true, false} {
		if err := s.SetTestSuite(ctx, enabled, time.Now()); err != nil {
			t.Fatal(err)
		}
		if got, err := s.GetAppSettings(ctx); err != nil || got.TestSuite != enabled {
			t.Fatalf("saved %v, read %v, %v", enabled, got.TestSuite, err)
		}
	}
}
