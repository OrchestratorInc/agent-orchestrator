package automationschedule

import (
	"errors"
	"testing"
	"time"
)

func TestScheduleOptions(t *testing.T) {
	now := time.Date(2026, time.July, 8, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, rule string
		options    Options
		code       string
		next       time.Time
	}{
		{"five-minute cadence accepted", "FREQ=MINUTELY;INTERVAL=5", Options{MinimumInterval: 5 * time.Minute, ScanLimit: 128}, "", now.Add(5 * time.Minute)},
		{"one-minute cadence refused", "FREQ=MINUTELY", Options{MinimumInterval: 5 * time.Minute, ScanLimit: 128}, "interval", time.Time{}},
		{"hour minimum refuses minutely frequency", "FREQ=MINUTELY;INTERVAL=60", Options{MinimumInterval: time.Hour, ScanLimit: 8}, "interval", time.Time{}},
		{"hour minimum accepts hourly frequency", "FREQ=HOURLY", Options{MinimumInterval: time.Hour, ScanLimit: 8}, "", now.Add(time.Hour)},
		{"scan stops before future tick", "FREQ=HOURLY", Options{ScanLimit: 3}, "scan", time.Time{}},
		{"scan reaches future tick", "FREQ=HOURLY", Options{ScanLimit: 4}, "", now.Add(time.Hour)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := Input{RRule: "DTSTART:20260708T100000Z\nRRULE:" + tc.rule, Timezone: "UTC"}
			schedule, err := Canonicalize(input, now, tc.options)
			if tc.code != "" {
				var coded *Error
				if !errors.As(err, &coded) || coded.Code != tc.code {
					t.Fatalf("canonicalize error = %v, want %q", err, tc.code)
				}
				if tc.code == "scan" {
					_, _, err = Around(input.RRule, input.Timezone, now, tc.options)
					if !errors.As(err, &coded) || coded.Code != tc.code {
						t.Fatalf("around error = %v, want %q", err, tc.code)
					}
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !schedule.NextRunAt.Equal(tc.next) {
				t.Fatalf("next = %v, want %v", schedule.NextRunAt, tc.next)
			}
			latest, next, err := Around(schedule.RRuleText, schedule.Timezone, now, tc.options)
			if err != nil {
				t.Fatal(err)
			}
			if !latest.Equal(now) || !next.Equal(tc.next) {
				t.Fatalf("around = (%v,%v), want (%v,%v)", latest, next, now, tc.next)
			}
		})
	}
}
