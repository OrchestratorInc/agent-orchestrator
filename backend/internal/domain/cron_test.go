package domain

import (
	"testing"
	"time"
)

func TestCronNextAcrossDSTChanges(t *testing.T) {
	cases := []struct {
		zone, schedule string
		after, want    string
	}{
		{"America/New_York", "0 9 * * *", "2026-03-07T10:00:00", "2026-03-08T09:00:00"},
		{"America/New_York", "30 2 * * *", "2026-03-07T10:00:00", "2026-03-09T02:30:00"},
		{"America/Havana", "0 9 * * *", "2026-03-07T10:00:00", "2026-03-08T09:00:00"},
		{"America/Havana", "0 0 * * *", "2026-03-07T10:00:00", "2026-03-09T00:00:00"},
		{"America/New_York", "0 3 * * *", "2026-03-08T01:30:00", "2026-03-08T03:00:00"},
		{"America/Havana", "0 9 * * *", "2026-03-07T23:30:00", "2026-03-08T09:00:00"},
		{"Australia/Lord_Howe", "45 2 * * *", "2026-10-04T01:50:00", "2026-10-04T02:45:00"},
	}
	for _, tc := range cases {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Skipf("time zone %s unavailable: %v", tc.zone, err)
		}
		schedule, err := ParseCron(tc.schedule)
		if err != nil {
			t.Fatal(err)
		}
		after, _ := time.ParseInLocation("2006-01-02T15:04:05", tc.after, loc)
		want, _ := time.ParseInLocation("2006-01-02T15:04:05", tc.want, loc)
		got := make(chan time.Time, 1)
		go func() { got <- schedule.Next(after) }()
		select {
		case next := <-got:
			if !next.Equal(want) {
				t.Errorf("%s %q after %s = %s, want %s", tc.zone, tc.schedule, tc.after, next, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s %q after %s never returned", tc.zone, tc.schedule, tc.after)
		}
	}
	berlin, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Skipf("time zone Europe/Berlin unavailable: %v", err)
	}
	schedule, err := ParseCron("0,30 2 * * *")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := schedule.Next(time.Date(2026, 10, 25, 0, 45, 0, 0, berlin)), time.Date(2026, 10, 25, 0, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Errorf("Europe/Berlin %q on the fall-back night = %s, want the first 02:00 (%s)", "0,30 2 * * *", got, want.In(berlin))
	}
	if got, want := schedule.Next(time.Date(2026, 10, 25, 0, 30, 0, 0, time.UTC).In(berlin)), time.Date(2026, 10, 26, 1, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Errorf("Europe/Berlin %q after the first 02:30 = %s, want the next day (%s), not the repeated hour", "0,30 2 * * *", got, want.In(berlin))
	}
}
