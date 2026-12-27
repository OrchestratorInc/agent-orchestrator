package cron

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/cron/crontest"
)

func TestNextAcrossDSTChanges(t *testing.T) {
	for _, tc := range crontest.ClockChanges {
		loc, err := time.LoadLocation(tc.Zone)
		if err != nil {
			t.Skipf("time zone %s unavailable: %v", tc.Zone, err)
		}
		schedule, err := Parse(tc.Schedule)
		if err != nil {
			t.Fatal(err)
		}
		after, want := tc.Times(t)
		got := make(chan time.Time, 1)
		go func() { got <- schedule.Next(after.In(loc)) }()
		select {
		case next := <-got:
			if !next.Equal(want) {
				t.Errorf("%s %q after %s = %s, want %s", tc.Zone, tc.Schedule, tc.After, next, tc.Want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s %q after %s never returned", tc.Zone, tc.Schedule, tc.After)
		}
	}
}

func TestNextFollowsLocalWallClock(t *testing.T) {
	kolkata := time.FixedZone("IST", 5*3600+30*60)
	cases := []struct {
		expr  string
		after time.Time
		want  time.Time
	}{
		{"0 9 * * *", time.Date(2026, 12, 14, 8, 59, 0, 0, kolkata), time.Date(2026, 12, 14, 9, 0, 0, 0, kolkata)},
		{"0 9 * * *", time.Date(2026, 12, 14, 9, 0, 0, 0, kolkata), time.Date(2026, 12, 15, 9, 0, 0, 0, kolkata)},
		{"*/15 * * * *", time.Date(2026, 12, 14, 10, 7, 30, 0, kolkata), time.Date(2026, 12, 14, 10, 15, 0, 0, kolkata)},
		{"30 18 * * mon-fri", time.Date(2026, 12, 18, 19, 0, 0, 0, kolkata), time.Date(2026, 12, 21, 18, 30, 0, 0, kolkata)},
		{"0 0 1 jan *", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2027, 1, 1, 0, 0, 0, 0, kolkata)},
		{"0 12 13 * 5", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2026, 12, 18, 12, 0, 0, 0, kolkata)},
		{"0 8 * * 7", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2026, 12, 20, 8, 0, 0, 0, kolkata)},
	}
	for _, c := range cases {
		schedule, err := Parse(c.expr)
		if err != nil {
			t.Fatalf("%q: %v", c.expr, err)
		}
		if got := schedule.Next(c.after); !got.Equal(c.want) {
			t.Fatalf("%q after %v = %v, want %v", c.expr, c.after, got, c.want)
		}
	}
}

func TestLatestReturnsOnlyTheNewestMissedRun(t *testing.T) {
	schedule, err := Parse("0 * * * *")
	if err != nil {
		t.Fatal(err)
	}
	got, ok := schedule.Latest(time.Date(2026, 12, 14, 7, 0, 0, 0, time.UTC), time.Date(2026, 12, 14, 11, 0, 30, 0, time.UTC))
	if !ok || !got.Equal(time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC)) {
		t.Fatalf("latest = %v %v, want 11:00", got, ok)
	}
	if _, ok := schedule.Latest(time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC), time.Date(2026, 12, 14, 11, 59, 0, 0, time.UTC)); ok {
		t.Fatal("a run already taken came due again")
	}
}

func TestDescribe(t *testing.T) {
	cases := map[string]string{
		"30 18 * * *":   "Every day at 6:30 pm",
		"0 9 * * 1-5":   "Weekdays at 9:00 am",
		"0 9,17 * * *":  "Every day at 9:00 am and 5:00 pm",
		"15 10 * * mon": "Every Monday at 10:15 am",
		"0 8 1 * *":     "Monthly on day 1 at 8:00 am",
		"*/30 * * * *":  "Every 30 minutes",
		"0 */2 * * *":   "Every 2 hours at :00",
		"0 9 1-7 * 1":   "0 9 1-7 * 1",
		"0 9 * 1,6 *":   "0 9 * 1,6 *",
	}
	for expr, want := range cases {
		if got := Describe(expr); got != want {
			t.Fatalf("Describe(%q) = %q, want %q", expr, got, want)
		}
	}
}
