// Package cron reads 5-field cron schedules and finds the times they name, for the desktop and AO Cloud.
package cron

import (
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Schedule is a parsed 5-field cron expression: minute hour day-of-month month day-of-week.
type Schedule struct {
	minute, hour, dom, month, dow uint64
	domAny, dowAny                bool
}

type cronField struct {
	name     string
	min, max int
	names    []string
}

var cronFields = [5]cronField{
	{name: "minute", min: 0, max: 59},
	{name: "hour", min: 0, max: 23},
	{name: "day of month", min: 1, max: 31},
	{name: "month", min: 1, max: 12, names: []string{"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"}},
	{name: "day of week", min: 0, max: 7, names: []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}},
}

// Parse parses a 5-field cron expression.
func Parse(expr string) (Schedule, error) {
	parts := strings.Fields(expr)
	if len(parts) != len(cronFields) {
		return Schedule{}, errors.Errorf("cron %q: want 5 fields (minute hour day-of-month month day-of-week), got %d", expr, len(parts))
	}
	var bits [5]uint64
	for i, part := range parts {
		b, err := parseCronField(strings.ToLower(part), cronFields[i])
		if err != nil {
			return Schedule{}, errors.Errorf("cron %q: %w", expr, err)
		}
		bits[i] = b
	}
	if bits[4]&(1<<7) != 0 {
		bits[4] |= 1
	}
	return Schedule{
		minute: bits[0], hour: bits[1], dom: bits[2], month: bits[3], dow: bits[4] &^ (1 << 7),
		domAny: parts[2] == "*" || parts[2] == "?", dowAny: parts[4] == "*" || parts[4] == "?",
	}, nil
}

func parseCronField(part string, f cronField) (uint64, error) {
	var bits uint64
	for _, item := range strings.Split(part, ",") {
		rangePart, stepPart, hasStep := strings.Cut(item, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(stepPart)
			if err != nil || n < 1 {
				return 0, errors.Errorf("%s: bad step %q", f.name, stepPart)
			}
			step = n
		}
		lo, hi := f.min, f.max
		if rangePart != "*" && rangePart != "?" {
			a, b, isRange := strings.Cut(rangePart, "-")
			var err error
			if lo, err = cronValue(a, f); err != nil {
				return 0, err
			}
			hi = lo
			if isRange {
				if hi, err = cronValue(b, f); err != nil {
					return 0, err
				}
			} else if hasStep {
				hi = f.max
			}
			if hi < lo {
				return 0, errors.Errorf("%s: range %q runs backwards", f.name, rangePart)
			}
		}
		for v := lo; v <= hi; v += step {
			bits |= 1 << uint(v)
		}
	}
	return bits, nil
}

func cronValue(s string, f cronField) (int, error) {
	for i, name := range f.names {
		if s == name {
			if f.min == 1 {
				return i + 1, nil
			}
			return i, nil
		}
	}
	v, err := strconv.Atoi(s)
	if err != nil || v < f.min || v > f.max {
		return 0, errors.Errorf("%s: %q is not between %d and %d", f.name, s, f.min, f.max)
	}
	return v, nil
}

// Values lists the minutes, hours, days of the month and weekdays the schedule names, in order; Sunday is 0.
func (c Schedule) Values() (minutes, hours, days, weekdays []int) {
	return bitValues(c.minute), bitValues(c.hour), bitValues(c.dom), bitValues(c.dow)
}

func bitValues(bits uint64) []int {
	var values []int
	for v := range 64 {
		if bits&(1<<uint(v)) != 0 {
			values = append(values, v)
		}
	}
	return values
}

func (c Schedule) dayMatches(t time.Time) bool {
	dom := c.dom&(1<<uint(t.Day())) != 0
	dow := c.dow&(1<<uint(t.Weekday())) != 0
	if c.domAny || c.dowAny {
		return dom && dow
	}
	return dom || dow
}

// Next returns the first time strictly after after that the schedule names, in after's location, or zero if none within five years.
func (c Schedule) Next(after time.Time) time.Time {
	loc := after.Location()
	t := after.Truncate(time.Minute).Add(time.Minute)
	limit := after.AddDate(5, 0, 0)
	for t.Before(limit) {
		switch {
		case c.month&(1<<uint(t.Month())) == 0:
			t = forward(t, time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, loc))
		case !c.dayMatches(t):
			t = forward(t, time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, loc))
		case c.hour&(1<<uint(t.Hour())) == 0:
			t = t.Add(time.Duration(60-t.Minute()) * time.Minute)
		case c.minute&(1<<uint(t.Minute())) == 0:
			t = t.Add(time.Minute)
		case c.hour != 1<<24-1 && sameClock(t.Add(-time.Hour), t):
			t = t.Add(time.Minute)
		default:
			return t
		}
	}
	return time.Time{}
}

func sameClock(a, b time.Time) bool {
	return a.Hour() == b.Hour() && a.Minute() == b.Minute()
}

// forward moves t on to next, or a minute of real time when next is a skipped local time that normalized back to t,
// so no minute after the gap is passed over.
func forward(t, next time.Time) time.Time {
	if next.After(t) {
		return next
	}
	return t.Add(time.Minute)
}

// Latest returns the newest time after since and at or before now that the schedule names.
func (c Schedule) Latest(since, now time.Time) (time.Time, bool) {
	var latest time.Time
	for t := c.Next(since); !t.IsZero() && !t.After(now); t = c.Next(t) {
		latest = t
	}
	return latest, !latest.IsZero()
}

// Slots returns the newest time after since and at or before now that the schedule names, and how many such times there are.
func (c Schedule) Slots(since, now time.Time) (time.Time, int) {
	var latest time.Time
	n := 0
	for t := c.Next(since); !t.IsZero() && !t.After(now); t = c.Next(t) {
		latest = t
		n++
	}
	return latest, n
}

// MinGap is the shortest time between two runs over the next thousand runs from start.
func (c Schedule) MinGap(start time.Time) (time.Duration, bool) {
	prev := c.Next(start)
	if prev.IsZero() {
		return 0, false
	}
	gap := time.Duration(0)
	for range 1000 {
		next := c.Next(prev)
		if next.IsZero() {
			break
		}
		if d := next.Sub(prev); gap == 0 || d < gap {
			gap = d
		}
		prev = next
	}
	return gap, true
}
