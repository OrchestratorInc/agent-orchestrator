package store_test

import (
	"context"
	"testing"
	"time"
)

func TestBotsExperienceDefaultsOffAndPersists(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || initial.BotsExperience {
		t.Fatalf("initial = %+v, %v; want bots experience off", initial, err)
	}
	for _, enabled := range []bool{true, false} {
		if err := s.SetBotsExperience(ctx, enabled, time.Now()); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAppSettings(ctx)
		if err != nil || got.BotsExperience != enabled {
			t.Fatalf("after set %v: %+v, %v", enabled, got, err)
		}
	}
}
