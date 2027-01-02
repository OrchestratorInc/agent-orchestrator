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
		"30 3 * * *":           "Every day at 3:30 am",
		"30 18 * * *":          "Every day at 6:30 pm",
		"0 0 * * *":            "Every day at 12:00 am",
		"0 9,17 * * *":         "Every day at 9:00 am and 5:00 pm",
		"0 */8 * * *":          "Every day at 12:00 am, 8:00 am and 4:00 pm",
		"0 9,10,14,18 * * *":   "Every day at 9:00 am, 10:00 am, 2:00 pm and 6:00 pm",
		"0 9 * * 0-6":          "Every day at 9:00 am",
		"0 9 * * 1-5":          "Weekdays at 9:00 am",
		"0 9 * * MON-FRI":      "Weekdays at 9:00 am",
		"0 9 * * 1,2,3,4,5":    "Weekdays at 9:00 am",
		"0 9 * * 6,7":          "Weekends at 9:00 am",
		"15 10 * * mon":        "Every Monday at 10:15 am",
		"0 9 * * 1-3":          "Every Monday to Wednesday at 9:00 am",
		"0 9 * * 1,3,5":        "Every Monday, Wednesday, Friday at 9:00 am",
		"0 9,17 * * 1,7":       "Every Sunday, Monday at 9:00 am and 5:00 pm",
		"* * * * *":            "Every minute",
		"*/15 * * * *":         "Every 15 minutes",
		"0,30 * * * *":         "Every 30 minutes",
		"15 * * * *":           "Every hour at :15",
		"*/45 * * * *":         "Every hour at :00 and :45",
		"0 */2 * * *":          "Every 2 hours at :00",
		"0 */5 * * *":          "Every 5 hours from 12:00 am to 8:00 pm",
		"0 9-17 * * 1-5":       "Weekdays, every hour from 9:00 am to 5:00 pm",
		"*/15 9-17 * * 1-5":    "Weekdays, every 15 minutes from 9:00 am to 5:45 pm",
		"5,35 9,12,18 * * *":   "Every day at :05 and :35 past 9 am, 12 pm and 6 pm",
		"0 8 1 * *":            "Monthly on day 1 at 8:00 am",
		"0 8 1,15 * *":         "Monthly on days 1 and 15 at 8:00 am",
		"0 8 1-7,20 * *":       "Monthly on days 1 to 7 and 20 at 8:00 am",
		"0 9 1 1 *":            "Yearly on January 1 at 9:00 am",
		"0 9 29 2 *":           "On day 29 of February at 9:00 am",
		"0 9 1 jan,jul *":      "On day 1 of January and July at 9:00 am",
		"0 9 * 1,6 *":          "Every day at 9:00 am in January and June",
		"*/30 * * 12 1-5":      "Weekdays, every 30 minutes in December",
		"0 9 1-7 * 1":          "On days 1 to 7 of the month and every Monday at 9:00 am",
		"0 9 1 * 1-5":          "On day 1 of the month and weekdays at 9:00 am",
		"0 9 1-31 * 1":         "Every day at 9:00 am",
		"  30   3  *  *  *   ": "Every day at 3:30 am",
		"0 25 * * *":           "0 25 * * *",
		"@daily":               "@daily",
	}
	for expr, want := range cases {
		if got := Describe(expr); got != want {
			t.Errorf("Describe(%q) = %q, want %q", expr, got, want)
		}
	}
}
