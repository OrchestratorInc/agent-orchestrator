// Package automationschedule owns durable recurring-automation behavior.
package automationschedule

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	rrule "github.com/teambition/rrule-go"
)

// Input is the user-facing schedule choice. Exactly one source is set.
// AnchorTimezone is set only when RRule is a persisted rule being moved to a
// new Timezone, and names the zone its DTSTART anchor was stored in.
type Input struct {
	RRule          string
	Cron           string
	Timezone       string
	AnchorTimezone string
}

// Schedule is the canonical durable rule and its first future occurrence.
type Schedule struct {
	RRuleText string
	Timezone  string
	NextRunAt time.Time
}

// Canonicalize validates one schedule input and persists its DTSTART
// anchor with the RRULE so interval semantics survive daemon restarts.
func Canonicalize(input Input, now time.Time, options Options) (Schedule, error) {
	minimum := options.MinimumInterval
	if minimum <= 0 {
		minimum = time.Minute
	}
	rruleText := strings.TrimSpace(input.RRule)
	cronText := strings.TrimSpace(input.Cron)
	if (rruleText == "") == (cronText == "") {
		return Schedule{}, coded("source", fmt.Errorf("exactly one of rrule or cron is required"))
	}
	zone := strings.TrimSpace(input.Timezone)
	if zone == "" {
		return Schedule{}, fmt.Errorf("timezone is required")
	}
	if zone != "UTC" && !strings.Contains(zone, "/") {
		return Schedule{}, fmt.Errorf("timezone %q must be an IANA location", zone)
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return Schedule{}, &Error{Code: "timezone", Value: zone, Err: fmt.Errorf("load timezone %q: %w", zone, err)}
	}
	if cronText != "" {
		rruleText, err = cronToRRule(cronText)
		if err != nil {
			return Schedule{}, err
		}
	}
	if anchorZone := strings.TrimSpace(input.AnchorTimezone); anchorZone != "" && anchorZone != zone {
		rruleText, err = rebaseRRule(rruleText, anchorZone, loc, now)
		if err != nil {
			return Schedule{}, err
		}
	}
	if embedded := embeddedTimezone(rruleText); embedded != "" && embedded != zone {
		return Schedule{}, coded("timezone_conflict", fmt.Errorf("rrule timezone %q conflicts with schedule timezone %q", embedded, zone))
	}

	option, err := rrule.StrToROptionInLocation(rruleText, loc)
	if err != nil {
		return Schedule{}, coded("parse", fmt.Errorf("parse rrule: %w", err))
	}
	if option.Freq == rrule.SECONDLY || (minimum > time.Minute && option.Freq == rrule.MINUTELY) {
		return Schedule{}, coded("interval", fmt.Errorf("schedule frequency cannot be faster than one minute"))
	}
	if option.Count > 0 || !option.Until.IsZero() {
		return Schedule{}, coded("finite", fmt.Errorf("finite COUNT and UNTIL schedules are not supported"))
	}
	if option.Dtstart.IsZero() {
		option.Dtstart = now.In(loc).Truncate(time.Minute).Add(time.Minute)
	}
	if minimum <= time.Minute && len(option.Bysecond) > 1 {
		return Schedule{}, coded("interval", fmt.Errorf("schedule frequency cannot be faster than one minute"))
	}
	rule, err := rrule.NewRRule(*option)
	if err != nil {
		return Schedule{}, coded("build", fmt.Errorf("build rrule: %w", err))
	}
	var next time.Time
	var advance rrule.Next
	if options.ScanLimit > 0 {
		_, next, advance, err = walk(rule, now, options.ScanLimit)
		if err != nil {
			return Schedule{}, err
		}
	} else {
		next = rule.After(now, false)
		if next.IsZero() {
			return Schedule{}, coded("no_next", fmt.Errorf("schedule has no future occurrence"))
		}
		previous := next
		advance = func() (time.Time, bool) {
			previous = rule.After(previous, false)
			return previous, !previous.IsZero()
		}
	}
	samples := 16
	if minimum > time.Minute {
		samples = 32
	}
	previous := next
	for range samples {
		following, ok := advance()
		if !ok {
			break
		}
		if following.Sub(previous) < minimum {
			return Schedule{}, coded("interval", fmt.Errorf("schedule frequency cannot be faster than one minute"))
		}
		previous = following
	}
	return Schedule{RRuleText: option.String(), Timezone: zone, NextRunAt: next.UTC()}, nil
}

// rebaseRRule moves a persisted rule's DTSTART anchor into a new timezone.
// Hourly and minutely rules keep the anchor's instant so the cadence continues
// unbroken. Slower rules keep the anchor's local wall-clock time; when that
// pushes an already-started daily or weekly anchor past now, it steps back by
// whole intervals so the first occurrences in the new zone are not skipped.
func rebaseRRule(rruleText, anchorZone string, loc *time.Location, now time.Time) (string, error) {
	anchorLoc, err := time.LoadLocation(anchorZone)
	if err != nil {
		return "", &Error{Code: "timezone", Value: anchorZone, Err: fmt.Errorf("load timezone %q: %w", anchorZone, err)}
	}
	option, err := rrule.StrToROptionInLocation(rruleText, anchorLoc)
	if err != nil {
		return "", coded("parse", fmt.Errorf("parse rrule: %w", err))
	}
	anchor := option.Dtstart
	if anchor.IsZero() {
		return option.String(), nil
	}
	if option.Freq == rrule.HOURLY || option.Freq == rrule.MINUTELY {
		option.Dtstart = anchor.In(loc)
		return option.String(), nil
	}
	started := !anchor.After(now)
	anchor = time.Date(anchor.Year(), anchor.Month(), anchor.Day(), anchor.Hour(), anchor.Minute(), anchor.Second(), 0, loc)
	if started && (option.Freq == rrule.DAILY || option.Freq == rrule.WEEKLY) {
		days := max(option.Interval, 1)
		if option.Freq == rrule.WEEKLY {
			days *= 7
		}
		for anchor.After(now) {
			anchor = anchor.AddDate(0, 0, -days)
		}
	}
	option.Dtstart = anchor
	return option.String(), nil
}

func embeddedTimezone(value string) string {
	const marker = "DTSTART;TZID="
	start := strings.Index(value, marker)
	if start < 0 {
		return ""
	}
	start += len(marker)
	end := strings.IndexByte(value[start:], ':')
	if end < 0 {
		return ""
	}
	return value[start : start+end]
}

// NextOccurrence calculates the first logical occurrence strictly after the
// supplied instant using the persisted anchor and named timezone.
func NextOccurrence(rruleText, timezone string, after time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(timezone)
	if err != nil {
		return time.Time{}, fmt.Errorf("load timezone %q: %w", timezone, err)
	}
	option, err := rrule.StrToROptionInLocation(rruleText, loc)
	if err != nil {
		return time.Time{}, coded("parse", fmt.Errorf("parse rrule: %w", err))
	}
	rule, err := rrule.NewRRule(*option)
	if err != nil {
		return time.Time{}, coded("build", fmt.Errorf("build rrule: %w", err))
	}
	next := rule.After(after, false)
	if next.IsZero() {
		return time.Time{}, coded("no_next", fmt.Errorf("schedule has no future occurrence"))
	}
	return next.UTC(), nil
}

// cronToRRule intentionally accepts the unambiguous minute/hour + optional
// weekday subset used by the desktop presets. Other valid cron constructs are
// rejected instead of being translated with different semantics.
func cronToRRule(value string) (string, error) {
	fields := strings.Fields(value)
	if len(fields) != 5 {
		return "", fmt.Errorf("cron must contain exactly five fields")
	}
	minute, err := boundedInt(fields[0], 59, "minute")
	if err != nil {
		return "", err
	}
	hour, err := boundedInt(fields[1], 23, "hour")
	if err != nil {
		return "", err
	}
	if fields[2] != "*" || fields[3] != "*" {
		return "", fmt.Errorf("cron day-of-month and month must be *")
	}
	parts := []string{"FREQ=DAILY"}
	if fields[4] != "*" {
		days, err := cronWeekdays(fields[4])
		if err != nil {
			return "", err
		}
		parts[0] = "FREQ=WEEKLY"
		parts = append(parts, "BYDAY="+strings.Join(days, ","))
	}
	parts = append(parts,
		"BYHOUR="+strconv.Itoa(hour),
		"BYMINUTE="+strconv.Itoa(minute),
		"BYSECOND=0",
	)
	return strings.Join(parts, ";"), nil
}

func boundedInt(value string, maxValue int, label string) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < 0 || n > maxValue {
		return 0, fmt.Errorf("cron %s must be an integer from 0 to %d", label, maxValue)
	}
	return n, nil
}

func cronWeekdays(value string) ([]string, error) {
	seen := map[int]bool{}
	for _, token := range strings.Split(value, ",") {
		bounds := strings.Split(token, "-")
		if len(bounds) > 2 {
			return nil, coded("weekday", fmt.Errorf("unsupported cron weekday %q", token))
		}
		start, err := boundedInt(bounds[0], 7, "weekday")
		if err != nil {
			return nil, err
		}
		end := start
		if len(bounds) == 2 {
			end, err = boundedInt(bounds[1], 7, "weekday")
			if err != nil {
				return nil, err
			}
			if end < start {
				return nil, fmt.Errorf("cron weekday range %q must be ascending", token)
			}
		}
		for day := start; day <= end; day++ {
			seen[day%7] = true
		}
	}
	names := []string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}
	days := make([]string, 0, len(seen))
	// RFC output is stable Monday through Sunday.
	for _, day := range []int{1, 2, 3, 4, 5, 6, 0} {
		if seen[day] {
			days = append(days, names[day])
		}
	}
	if len(days) == 0 {
		return nil, fmt.Errorf("cron weekday set is empty")
	}
	return days, nil
}

// LatestOccurrence returns the newest due occurrence, including an exact tick.
func LatestOccurrence(rruleText, timezone string, at time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(timezone)
	if err != nil {
		return time.Time{}, err
	}
	option, err := rrule.StrToROptionInLocation(rruleText, loc)
	if err != nil {
		return time.Time{}, err
	}
	rule, err := rrule.NewRRule(*option)
	if err != nil {
		return time.Time{}, err
	}
	latest := rule.Before(at, true)
	if latest.IsZero() {
		return time.Time{}, fmt.Errorf("schedule has no due occurrence")
	}
	return latest.UTC(), nil
}

type Options struct {
	MinimumInterval time.Duration
	ScanLimit       int
}

type Error struct {
	Code  string
	Value string
	Err   error
}

func (e *Error) Error() string { return e.Err.Error() }
func (e *Error) Unwrap() error { return e.Err }

func coded(code string, err error) error { return &Error{Code: code, Err: err} }

func walk(rule *rrule.RRule, at time.Time, limit int) (latest, next time.Time, advance rrule.Next, err error) {
	advance = rule.Iterator()
	for visited := 0; visited < limit; visited++ {
		value, more := advance()
		if !more {
			return latest, time.Time{}, nil, coded("no_next", fmt.Errorf("schedule has no future occurrence"))
		}
		if value.After(at) {
			return latest, value, advance, nil
		}
		latest = value
	}
	return latest, time.Time{}, nil, coded("scan", fmt.Errorf("recurrence search exceeded its iteration budget"))
}

func Around(rruleText, timezone string, at time.Time, options Options) (time.Time, time.Time, error) {
	loc, err := time.LoadLocation(timezone)
	if err != nil {
		return time.Time{}, time.Time{}, &Error{Code: "timezone", Value: timezone, Err: fmt.Errorf("load timezone %q: %w", timezone, err)}
	}
	option, err := rrule.StrToROptionInLocation(rruleText, loc)
	if err != nil {
		return time.Time{}, time.Time{}, coded("parse", fmt.Errorf("parse rrule: %w", err))
	}
	rule, err := rrule.NewRRule(*option)
	if err != nil {
		return time.Time{}, time.Time{}, coded("build", fmt.Errorf("build rrule: %w", err))
	}
	if options.ScanLimit <= 0 {
		next := rule.After(at, false)
		if next.IsZero() {
			return time.Time{}, time.Time{}, coded("no_next", fmt.Errorf("schedule has no future occurrence"))
		}
		return rule.Before(at, true).UTC(), next.UTC(), nil
	}
	latest, next, _, err := walk(rule, at, options.ScanLimit)
	return latest.UTC(), next.UTC(), err
}
