// Package crontest holds the clock-change cases every host that runs cron schedules must answer alike.
package crontest

import (
	"testing"
	"time"
)

// Case is a schedule in a time zone and the first time it names after After. Times are RFC 3339.
type Case struct {
	Zone, Schedule, After, Want string
}

// Times parses the case's After and Want.
func (c Case) Times(t testing.TB) (after, want time.Time) {
	t.Helper()
	after, err := time.Parse(time.RFC3339, c.After)
	if err != nil {
		t.Fatal(err)
	}
	if want, err = time.Parse(time.RFC3339, c.Want); err != nil {
		t.Fatal(err)
	}
	return after, want
}

// ClockChanges are the nights a local time is skipped or comes twice.
var ClockChanges = []Case{
	{"America/New_York", "0 9 * * *", "2026-03-07T10:00:00-05:00", "2026-03-08T09:00:00-04:00"},
	{"America/New_York", "30 2 * * *", "2026-03-07T10:00:00-05:00", "2026-03-09T02:30:00-04:00"},
	{"America/Havana", "0 9 * * *", "2026-03-07T10:00:00-05:00", "2026-03-08T09:00:00-04:00"},
	{"America/Havana", "0 0 * * *", "2026-03-07T10:00:00-05:00", "2026-03-09T00:00:00-04:00"},
	{"America/New_York", "0 3 * * *", "2026-03-08T01:30:00-05:00", "2026-03-08T03:00:00-04:00"},
	{"America/Havana", "0 9 * * *", "2026-03-07T23:30:00-05:00", "2026-03-08T09:00:00-04:00"},
	{"Australia/Lord_Howe", "45 2 * * *", "2026-10-04T01:50:00+10:30", "2026-10-04T02:45:00+11:00"},
	{"Europe/Berlin", "0,30 2 * * *", "2026-10-25T00:45:00+02:00", "2026-10-25T02:00:00+02:00"},
	{"Europe/Berlin", "0,30 2 * * *", "2026-10-25T02:30:00+02:00", "2026-10-26T02:00:00+01:00"},
	{"America/New_York", "30 1 * * *", "2026-10-31T12:00:00-04:00", "2026-11-01T01:30:00-04:00"},
	{"America/New_York", "30 1 * * *", "2026-11-01T01:30:00-04:00", "2026-11-02T01:30:00-05:00"},
	{"Europe/London", "59 1 * * *", "2026-10-24T12:00:00+01:00", "2026-10-25T01:59:00+01:00"},
	{"Europe/London", "59 1 * * *", "2026-10-25T01:59:00+01:00", "2026-10-26T01:59:00+00:00"},
}
