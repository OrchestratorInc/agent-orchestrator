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

// Report retention starts on at 90 days, and each partial update keeps the other column, so concurrent patches never undo each other.
func TestReportRetentionDefaultsAndPartialUpdates(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	got, err := s.GetAppSettings(ctx)
	if err != nil || !got.ReportRetention || got.ReportRetentionDays != 90 {
		t.Fatalf("initial = on %v, %d days, %v; want on, 90 days", got.ReportRetention, got.ReportRetentionDays, err)
	}
	off, days := false, 30
	if err := s.SetReportRetention(ctx, &off, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := s.SetReportRetention(ctx, nil, &days, time.Now()); err != nil {
		t.Fatal(err)
	}
	got, err = s.GetAppSettings(ctx)
	if err != nil || got.ReportRetention || got.ReportRetentionDays != 30 {
		t.Fatalf("after partial updates = on %v, %d days, %v; want off, 30 days", got.ReportRetention, got.ReportRetentionDays, err)
	}
}
