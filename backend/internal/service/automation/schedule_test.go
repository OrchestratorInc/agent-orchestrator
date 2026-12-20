package automation

import (
	"strings"
	"testing"
	"time"

	rrule "github.com/teambition/rrule-go"
)

// Removing the exactly-one schedule-input guard must make this test fail; an
// ambiguous request cannot have a deterministic canonical schedule.
func TestCanonicalizeScheduleRejectsAmbiguousInputs(t *testing.T) {
	now := time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)
	for _, input := range []ScheduleInput{
		{Timezone: "UTC"},
		{RRule: "FREQ=DAILY", Cron: "0 9 * * *", Timezone: "UTC"},
	} {
		if _, err := CanonicalizeSchedule(input, now); err == nil {
			t.Fatalf("CanonicalizeSchedule(%+v) succeeded, want ambiguity error", input)
		}
	}
}

// Accepting timezone abbreviations or second-level recurrence must make this
// test fail; both violate the durable scheduling contract.
func TestCanonicalizeScheduleRejectsUnsafeTimezoneAndFrequency(t *testing.T) {
	now := time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)
	for _, input := range []ScheduleInput{
		{RRule: "FREQ=DAILY", Timezone: "IST"},
		{RRule: "FREQ=SECONDLY", Timezone: "UTC"},
		{RRule: "FREQ=MINUTELY;BYSECOND=0,30", Timezone: "UTC"},
		{RRule: "DTSTART:20260923T090000Z\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0,30", Timezone: "UTC"},
		{RRule: "DTSTART:20260101T090000Z\nRRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYSECOND=0,30;BYSETPOS=1,3,5,7,9,11,13,15,17,19,21,23,25,27,29,31,33,34", Timezone: "UTC"},
		{RRule: "DTSTART;TZID=America/New_York:20260306T090000\nRRULE:FREQ=DAILY", Timezone: "Europe/London"},
		{RRule: "FREQ=DAILY;COUNT=3", Timezone: "UTC"},
		{RRule: "FREQ=DAILY;UNTIL=20260310T090000Z", Timezone: "UTC"},
	} {
		if _, err := CanonicalizeSchedule(input, now); err == nil {
			t.Fatalf("CanonicalizeSchedule(%+v) succeeded, want validation error", input)
		}
	}
}

func TestCanonicalizeScheduleWeeklyUIFiresOnChosenWeekday(t *testing.T) {
	// Friday 6 March 2026, 08:00 UTC — before the 09:00 occurrence, so Friday
	// itself is still a valid next run.
	now := time.Date(2026, time.March, 6, 8, 0, 0, 0, time.UTC)
	want := map[string]time.Time{
		"MO": time.Date(2026, time.March, 9, 9, 0, 0, 0, time.UTC),
		"TU": time.Date(2026, time.March, 10, 9, 0, 0, 0, time.UTC),
		"WE": time.Date(2026, time.March, 11, 9, 0, 0, 0, time.UTC),
		"TH": time.Date(2026, time.March, 12, 9, 0, 0, 0, time.UTC),
		"FR": time.Date(2026, time.March, 6, 9, 0, 0, 0, time.UTC),
		"SA": time.Date(2026, time.March, 7, 9, 0, 0, 0, time.UTC),
		"SU": time.Date(2026, time.March, 8, 9, 0, 0, 0, time.UTC),
	}
	for day, nextWant := range want {
		rruleText := "FREQ=WEEKLY;BYDAY=" + day + ";BYHOUR=9;BYMINUTE=0;BYSECOND=0"
		schedule, err := CanonicalizeSchedule(ScheduleInput{RRule: rruleText, Timezone: "UTC"}, now)
		if err != nil {
			t.Fatalf("CanonicalizeSchedule(%s): %v", day, err)
		}
		if !strings.Contains(schedule.RRuleText, "BYDAY="+day) {
			t.Fatalf("stored rule %q dropped BYDAY=%s", schedule.RRuleText, day)
		}
		if !schedule.NextRunAt.Equal(nextWant) {
			t.Fatalf("%s next run = %s, want %s", day, schedule.NextRunAt, nextWant)
		}
		following, err := NextOccurrence(schedule.RRuleText, schedule.Timezone, schedule.NextRunAt)
		if err != nil {
			t.Fatalf("NextOccurrence(%s): %v", day, err)
		}
		if !following.Equal(nextWant.AddDate(0, 0, 7)) {
			t.Fatalf("%s following run = %s, want %s", day, following, nextWant.AddDate(0, 0, 7))
		}
	}
}

func TestCanonicalizeScheduleWeeklyKeepsWallClockAcrossDST(t *testing.T) {
	// Friday 6 March 2026 is still EST. The following Friday, 13 March, is EDT.
	now := time.Date(2026, time.March, 6, 12, 0, 0, 0, time.UTC)
	schedule, err := CanonicalizeSchedule(ScheduleInput{
		RRule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=9;BYMINUTE=0;BYSECOND=0", Timezone: "America/New_York",
	}, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule: %v", err)
	}
	wantThisFriday := time.Date(2026, time.March, 6, 14, 0, 0, 0, time.UTC) // 09:00 EST
	if !schedule.NextRunAt.Equal(wantThisFriday) {
		t.Fatalf("next run = %s, want %s", schedule.NextRunAt, wantThisFriday)
	}
	wantNextFriday := time.Date(2026, time.March, 13, 13, 0, 0, 0, time.UTC) // 09:00 EDT
	next, err := NextOccurrence(schedule.RRuleText, schedule.Timezone, schedule.NextRunAt)
	if err != nil {
		t.Fatalf("NextOccurrence: %v", err)
	}
	if !next.Equal(wantNextFriday) {
		t.Fatalf("following run = %s, want %s", next, wantNextFriday)
	}
}

func TestCanonicalizeScheduleAllowsLowFrequencySecondOffsets(t *testing.T) {
	now := time.Date(2026, time.January, 1, 8, 0, 0, 0, time.UTC)
	for _, input := range []ScheduleInput{
		{RRule: "DTSTART:20260101T090030Z\nRRULE:FREQ=DAILY", Timezone: "UTC"},
		{RRule: "FREQ=MINUTELY;BYSECOND=30", Timezone: "UTC"},
	} {
		if _, err := CanonicalizeSchedule(input, now); err != nil {
			t.Fatalf("CanonicalizeSchedule(%+v): %v", input, err)
		}
	}
}

// Breaking five-field weekday cron conversion or timezone-local recurrence
// must make this test fail. The expected UTC instant is hand-derived from New
// York switching to daylight time on 8 March 2026.
func TestCanonicalizeScheduleConvertsWeekdayCronAcrossDST(t *testing.T) {
	now := time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC) // Friday 10:00 EST.
	schedule, err := CanonicalizeSchedule(ScheduleInput{
		Cron: "0 9 * * 1-5", Timezone: "America/New_York",
	}, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule: %v", err)
	}
	wantMonday := time.Date(2026, time.March, 9, 13, 0, 0, 0, time.UTC)
	if !schedule.NextRunAt.Equal(wantMonday) {
		t.Fatalf("next run = %s, want %s", schedule.NextRunAt, wantMonday)
	}
	wantTuesday := time.Date(2026, time.March, 10, 13, 0, 0, 0, time.UTC)
	next, err := NextOccurrence(schedule.RRuleText, schedule.Timezone, wantMonday)
	if err != nil {
		t.Fatalf("NextOccurrence: %v", err)
	}
	if !next.Equal(wantTuesday) {
		t.Fatalf("following run = %s, want %s", next, wantTuesday)
	}
}

// Recomputing a rule from the current UTC offset instead of its IANA timezone
// must make this test fail at the spring-forward boundary.
func TestCanonicalizeScheduleKeepsDailyWallClockAcrossDST(t *testing.T) {
	now := time.Date(2026, time.March, 7, 15, 0, 0, 0, time.UTC) // Saturday 10:00 EST.
	schedule, err := CanonicalizeSchedule(ScheduleInput{
		Cron: "0 9 * * *", Timezone: "America/New_York",
	}, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule: %v", err)
	}
	want := time.Date(2026, time.March, 8, 13, 0, 0, 0, time.UTC) // Sunday 09:00 EDT.
	if !schedule.NextRunAt.Equal(want) {
		t.Fatalf("next run = %s, want %s", schedule.NextRunAt, want)
	}
}

// Reverting cron step and list support must make this test fail: each input
// was refused before, and each step must stay clock-aligned (BYMINUTE/BYHOUR
// lists) instead of becoming an INTERVAL that drifts with the start time.
func TestCronToRRuleConvertsStepsAndLists(t *testing.T) {
	for _, tc := range []struct{ cron, want string }{
		{"*/15 * * * *", "FREQ=HOURLY;BYMINUTE=0,15,30,45;BYSECOND=0"},
		{"*/7 * * * *", "FREQ=HOURLY;BYMINUTE=0,7,14,21,28,35,42,49,56;BYSECOND=0"},
		{"*/59 * * * *", "FREQ=HOURLY;BYMINUTE=0,59;BYSECOND=0"},
		{"0 */2 * * *", "FREQ=HOURLY;BYHOUR=0,2,4,6,8,10,12,14,16,18,20,22;BYMINUTE=0;BYSECOND=0"},
		{"30 */23 * * *", "FREQ=HOURLY;BYHOUR=0,23;BYMINUTE=30;BYSECOND=0"},
		{"0 * * * *", "FREQ=HOURLY;BYMINUTE=0;BYSECOND=0"},
		{"*/15 9 * * *", "FREQ=HOURLY;BYHOUR=9;BYMINUTE=0,15,30,45;BYSECOND=0"},
		{"*/30 9 * * 1-5", "FREQ=HOURLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0,30;BYSECOND=0"},
		{"0 */6 * * 0,6", "FREQ=HOURLY;BYDAY=SA,SU;BYHOUR=0,6,12,18;BYMINUTE=0;BYSECOND=0"},
		{"30,0 9,17 * * *", "FREQ=HOURLY;BYHOUR=9,17;BYMINUTE=0,30;BYSECOND=0"},
		{"0,0 9 * * *", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0"},
		// Single-time schedules keep their existing rules.
		{"0 9 * * *", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0"},
		{"45 10 * * 1-5", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=10;BYMINUTE=45;BYSECOND=0"},
	} {
		got, err := cronToRRule(tc.cron)
		if err != nil {
			t.Fatalf("cronToRRule(%q): %v", tc.cron, err)
		}
		if got != tc.want {
			t.Fatalf("cronToRRule(%q) = %q, want %q", tc.cron, got, tc.want)
		}
	}
}

// Loosening the cron subset must make this test fail: each input either has no
// faithful RRULE translation here or is not valid cron at all.
func TestCronToRRuleRejectsUnsupportedSteps(t *testing.T) {
	for _, tc := range []struct{ cron, want string }{
		{"*/0 * * * *", "cron minute step */N must use N from 1 to 59"},
		{"*/60 * * * *", "cron minute step */N must use N from 1 to 59"},
		{"*/x * * * *", "cron minute step */N must use N from 1 to 59"},
		{"0 */0 * * *", "cron hour step */N must use N from 1 to 23"},
		{"0 */24 * * *", "cron hour step */N must use N from 1 to 23"},
		{"5/15 * * * *", "cron minute supports only a number, a comma list of numbers, * or */N"},
		{"0-30/5 * * * *", "cron minute supports only a number, a comma list of numbers, * or */N"},
		{"0,*/15 * * * *", "cron minute supports only a number, a comma list of numbers, * or */N"},
		{"0 9-17 * * *", "cron hour supports only a number, a comma list of numbers, * or */N"},
		{"0,60 * * * *", "cron minute must be an integer from 0 to 59"},
		{"0, * * * *", "cron minute must be an integer from 0 to 59"},
		{"0 9,24 * * *", "cron hour must be an integer from 0 to 23"},
		{"0 9 */2 * *", "cron day-of-month and month must be *"},
		{"0 9 * */3 *", "cron day-of-month and month must be *"},
		{"0 9 * * */2", "cron weekday does not support steps"},
		{"0 9 * * 1-5/2", "cron weekday does not support steps"},
	} {
		_, err := cronToRRule(tc.cron)
		if err == nil || err.Error() != tc.want {
			t.Fatalf("cronToRRule(%q) error = %v, want %q", tc.cron, err, tc.want)
		}
		if _, err := CanonicalizeSchedule(ScheduleInput{Cron: tc.cron, Timezone: "UTC"}, time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)); err == nil {
			t.Fatalf("CanonicalizeSchedule(%q) succeeded, want error", tc.cron)
		}
	}
}

func scheduleRuns(t *testing.T, input ScheduleInput, now time.Time, count int) []time.Time {
	t.Helper()
	schedule, err := CanonicalizeSchedule(input, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule(%+v): %v", input, err)
	}
	runs := []time.Time{schedule.NextRunAt}
	for len(runs) < count {
		next, err := NextOccurrence(schedule.RRuleText, schedule.Timezone, runs[len(runs)-1])
		if err != nil {
			t.Fatalf("NextOccurrence(%q): %v", schedule.RRuleText, err)
		}
		runs = append(runs, next)
	}
	return runs
}

func assertRuns(t *testing.T, label string, got []time.Time, want ...time.Time) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got %d runs, want %d", label, len(got), len(want))
	}
	for i := range want {
		if !got[i].Equal(want[i]) {
			t.Fatalf("%s: run %d = %s, want %s (all runs %v)", label, i, got[i], want[i], got)
		}
	}
}

// A step must stay on the clock, not on the creation time: created at 10:07,
// */15 next fires at 10:15, then 10:30, 10:45 and 11:00.
func TestCronStepRunsStayClockAligned(t *testing.T) {
	utc := func(day, hour, minute int) time.Time {
		return time.Date(2026, time.March, day, hour, minute, 0, 0, time.UTC)
	}
	now := utc(6, 10, 7) // Friday.
	assertRuns(t, "*/15", scheduleRuns(t, ScheduleInput{Cron: "*/15 * * * *", Timezone: "UTC"}, now, 4),
		utc(6, 10, 15), utc(6, 10, 30), utc(6, 10, 45), utc(6, 11, 0))
	assertRuns(t, "*/7", scheduleRuns(t, ScheduleInput{Cron: "*/7 * * * *", Timezone: "UTC"}, utc(6, 10, 50), 4),
		utc(6, 10, 56), utc(6, 11, 0), utc(6, 11, 7), utc(6, 11, 14))
	assertRuns(t, "* (every minute)", scheduleRuns(t, ScheduleInput{Cron: "* * * * *", Timezone: "UTC"}, now, 3),
		utc(6, 10, 8), utc(6, 10, 9), utc(6, 10, 10))
	assertRuns(t, "0 */2", scheduleRuns(t, ScheduleInput{Cron: "0 */2 * * *", Timezone: "UTC"}, now, 3),
		utc(6, 12, 0), utc(6, 14, 0), utc(6, 16, 0))
	// Weekdays only, 09:00 to 09:45: Friday is past, so Monday comes next.
	assertRuns(t, "*/15 9 * * 1-5", scheduleRuns(t, ScheduleInput{Cron: "*/15 9 * * 1-5", Timezone: "UTC"}, now, 6),
		utc(9, 9, 0), utc(9, 9, 15), utc(9, 9, 30), utc(9, 9, 45), utc(10, 9, 0), utc(10, 9, 15))
	assertRuns(t, "0,30 9,17", scheduleRuns(t, ScheduleInput{Cron: "0,30 9,17 * * *", Timezone: "UTC"}, now, 4),
		utc(6, 17, 0), utc(6, 17, 30), utc(7, 9, 0), utc(7, 9, 30))
}

// Steps follow local wall-clock time in the schedule's zone. New York springs
// forward at 02:00 on 8 March 2026 and falls back at 02:00 on 1 November 2026;
// the expected UTC instants are hand-derived from those offsets. A repeated
// wall-clock time runs once, as daily schedules already do. A wall-clock time
// that does not exist resolves the way Go's time.Date resolves it (02:00 on
// spring-forward day is 06:00 UTC, the instant of 01:00 EST); daily
// "0 2 * * *" already fires at that instant, and it never yields a duplicate.
func TestCronStepRunsAcrossDST(t *testing.T) {
	utc := func(month time.Month, day, hour, minute int) time.Time {
		return time.Date(2026, month, day, hour, minute, 0, 0, time.UTC)
	}
	ny := func(cron string, now time.Time, count int) []time.Time {
		return scheduleRuns(t, ScheduleInput{Cron: cron, Timezone: "America/New_York"}, now, count)
	}
	// 01:10 EST: 01:30 EST, then 03:00 and 03:30 EDT.
	assertRuns(t, "*/30 spring forward", ny("*/30 * * * *", utc(time.March, 8, 6, 10), 3),
		utc(time.March, 8, 6, 30), utc(time.March, 8, 7, 0), utc(time.March, 8, 7, 30))
	// 23:10 EST: 00:00 EST, the nonexistent 02:00 (06:00 UTC), 04:00 EDT, 06:00 EDT.
	assertRuns(t, "0 */2 spring forward", ny("0 */2 * * *", utc(time.March, 8, 4, 10), 4),
		utc(time.March, 8, 5, 0), utc(time.March, 8, 6, 0), utc(time.March, 8, 8, 0), utc(time.March, 8, 10, 0))
	// 00:40 EDT: 01:00 and 01:30 EDT, then 02:00 and 02:30 EST.
	assertRuns(t, "*/30 fall back", ny("*/30 * * * *", utc(time.November, 1, 4, 40), 4),
		utc(time.November, 1, 5, 0), utc(time.November, 1, 5, 30), utc(time.November, 1, 7, 0), utc(time.November, 1, 7, 30))
	// 23:10 EDT on 31 October: 00:00 EDT, 02:00 EST, 04:00 EST.
	assertRuns(t, "0 */2 fall back", ny("0 */2 * * *", utc(time.November, 1, 3, 10), 3),
		utc(time.November, 1, 4, 0), utc(time.November, 1, 7, 0), utc(time.November, 1, 9, 0))
}

// Moving a stepped schedule to a zone with a half-hour offset must keep the
// steps on that zone's clock (:00, :15, :30, :45 in Kolkata), not on the old
// zone's clock.
func TestCronStepRebasesOntoNewTimezoneClock(t *testing.T) {
	now := time.Date(2026, time.March, 6, 10, 7, 0, 0, time.UTC)
	original, err := CanonicalizeSchedule(ScheduleInput{Cron: "*/15 * * * *", Timezone: "UTC"}, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule: %v", err)
	}
	moved, err := CanonicalizeSchedule(ScheduleInput{RRule: original.RRuleText, Timezone: "Asia/Kolkata", AnchorTimezone: "UTC"}, now)
	if err != nil {
		t.Fatalf("CanonicalizeSchedule(rebase): %v", err)
	}
	// Hourly rules keep their anchor instant when they change zone. Kolkata's
	// +05:30 offset is a multiple of 15 minutes, so the runs below cannot tell a
	// kept instant from a kept wall-clock time; the anchor itself must match.
	originalOption, err := rrule.StrToROptionInLocation(original.RRuleText, time.UTC)
	if err != nil {
		t.Fatalf("parse original rule: %v", err)
	}
	kolkata, err := time.LoadLocation("Asia/Kolkata")
	if err != nil {
		t.Fatalf("load Asia/Kolkata: %v", err)
	}
	movedOption, err := rrule.StrToROptionInLocation(moved.RRuleText, kolkata)
	if err != nil {
		t.Fatalf("parse moved rule: %v", err)
	}
	if !movedOption.Dtstart.Equal(originalOption.Dtstart) {
		t.Fatalf("moved DTSTART = %s, want the original anchor instant %s", movedOption.Dtstart.UTC(), originalOption.Dtstart.UTC())
	}
	// 10:07 UTC is 15:37 IST; next is 15:45 IST = 10:15 UTC, then 16:00 IST = 10:30 UTC.
	want := []time.Time{
		time.Date(2026, time.March, 6, 10, 15, 0, 0, time.UTC),
		time.Date(2026, time.March, 6, 10, 30, 0, 0, time.UTC),
		time.Date(2026, time.March, 6, 10, 45, 0, 0, time.UTC),
	}
	got := []time.Time{moved.NextRunAt}
	for len(got) < len(want) {
		next, err := NextOccurrence(moved.RRuleText, moved.Timezone, got[len(got)-1])
		if err != nil {
			t.Fatalf("NextOccurrence: %v", err)
		}
		got = append(got, next)
	}
	assertRuns(t, "rebased */15", got, want...)
}
