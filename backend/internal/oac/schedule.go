package oac

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/teambition/rrule-go"

	// Timezones are checked with time.LoadLocation, which needs the zone
	// database on machines that have none (Windows, slim containers).
	_ "time/tzdata"
)

// Rule is a schedule in a comparable form: the RRULE parts that decide when
// it runs, without the DTSTART anchor AO Cloud stores with it.
type Rule struct {
	Freq     string
	Interval int
	ByDay    []string
	ByHour   []int
	ByMinute []int
	// Other holds the remaining parts (such as BYMONTHDAY), sorted.
	Other []string
}

// String renders the rule as an RRULE without DTSTART.
func (r Rule) String() string {
	parts := []string{"FREQ=" + r.Freq}
	if r.Interval > 1 {
		parts = append(parts, "INTERVAL="+strconv.Itoa(r.Interval))
	}
	if len(r.ByDay) > 0 {
		parts = append(parts, "BYDAY="+strings.Join(r.ByDay, ","))
	}
	if len(r.ByHour) > 0 {
		parts = append(parts, "BYHOUR="+joinInts(r.ByHour))
	}
	if len(r.ByMinute) > 0 {
		parts = append(parts, "BYMINUTE="+joinInts(r.ByMinute))
	}
	return strings.Join(append(parts, r.Other...), ";")
}

// Equal reports whether two rules run at the same times.
func (r Rule) Equal(o Rule) bool { return r.String() == o.String() }

// Cron renders the rule in the cron subset AO Cloud accepts, when it fits.
func (r Rule) Cron() (string, bool) {
	if (r.Freq != "DAILY" && r.Freq != "WEEKLY") || r.Interval > 1 || len(r.Other) > 0 || len(r.ByHour) != 1 || len(r.ByMinute) != 1 {
		return "", false
	}
	days := "*"
	if r.Freq == "WEEKLY" {
		if len(r.ByDay) == 0 {
			return "", false
		}
		nums := make([]int, 0, len(r.ByDay))
		for _, d := range r.ByDay {
			i := slices.Index(weekdayNames, d)
			if i < 0 {
				return "", false
			}
			nums = append(nums, i)
		}
		days = cronDays(nums)
	} else if len(r.ByDay) > 0 {
		return "", false
	}
	return fmt.Sprintf("%d %d * * %s", r.ByMinute[0], r.ByHour[0], days), true
}

var weekdayNames = []string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}

// cronDays writes weekday numbers (0 = Sunday) as cron ranges, Monday first.
func cronDays(nums []int) string {
	sort.Ints(nums)
	// Monday first, Sunday last: 1-5, 0 reads better as 1-5,0.
	ordered := make([]int, 0, len(nums))
	for _, n := range nums {
		if n != 0 {
			ordered = append(ordered, n)
		}
	}
	sunday := len(ordered) != len(nums)
	var parts []string
	for i := 0; i < len(ordered); {
		j := i
		for j+1 < len(ordered) && ordered[j+1] == ordered[j]+1 {
			j++
		}
		if j > i {
			parts = append(parts, fmt.Sprintf("%d-%d", ordered[i], ordered[j]))
		} else {
			parts = append(parts, strconv.Itoa(ordered[i]))
		}
		i = j + 1
	}
	if sunday {
		parts = append(parts, "0")
	}
	return strings.Join(parts, ",")
}

func joinInts(values []int) string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = strconv.Itoa(v)
	}
	return strings.Join(out, ",")
}

var cronLikeRE = regexp.MustCompile(`^\S+(\s+\S+){4}$`)

// ParseSchedule reads a schedule: the cron subset AO Cloud accepts ("minute
// hour * * weekdays", the desktop presets) or an RFC 5545 rule (FREQ=HOURLY
// or slower, no COUNT or UNTIL). Occurrences must be at least an hour apart.
func ParseSchedule(s string) (Rule, error) {
	s = strings.TrimSpace(s)
	if cronLikeRE.MatchString(s) && !strings.Contains(strings.ToUpper(s), "FREQ=") {
		return parseCron(s)
	}
	return parseRRule(s)
}

func parseCron(s string) (Rule, error) {
	f := strings.Fields(s)
	minute, err := boundedInt(f[0], 59, "minute")
	if err != nil {
		return Rule{}, err
	}
	hour, err := boundedInt(f[1], 23, "hour")
	if err != nil {
		return Rule{}, err
	}
	if f[2] != "*" || f[3] != "*" {
		return Rule{}, errors.New("cron day of month and month must be * (AO Cloud runs daily or on weekdays); use an RRULE for other schedules")
	}
	r := Rule{Freq: "DAILY", ByHour: []int{hour}, ByMinute: []int{minute}}
	if f[4] != "*" {
		days, err := cronWeekdays(f[4])
		if err != nil {
			return Rule{}, err
		}
		r.Freq, r.ByDay = "WEEKLY", days
	}
	return r, nil
}

func boundedInt(value string, maxValue int, label string) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < 0 || n > maxValue {
		return 0, fmt.Errorf("cron %s must be a number from 0 to %d (ranges and steps are not supported here)", label, maxValue)
	}
	return n, nil
}

func cronWeekdays(value string) ([]string, error) {
	seen := map[int]bool{}
	for _, token := range strings.Split(value, ",") {
		bounds := strings.Split(token, "-")
		if len(bounds) > 2 {
			return nil, fmt.Errorf("cron weekday %q is not supported", token)
		}
		start, err := boundedInt(bounds[0], 7, "weekday")
		if err != nil {
			return nil, err
		}
		end := start
		if len(bounds) == 2 {
			if end, err = boundedInt(bounds[1], 7, "weekday"); err != nil {
				return nil, err
			}
			if end < start {
				return nil, fmt.Errorf("cron weekday range %q must go up", token)
			}
		}
		for day := start; day <= end; day++ {
			seen[day%7] = true
		}
	}
	days := make([]string, 0, len(seen))
	for _, day := range []int{1, 2, 3, 4, 5, 6, 0} {
		if seen[day] {
			days = append(days, weekdayNames[day])
		}
	}
	return days, nil
}

var slowEnough = []string{"HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"}

func parseRRule(s string) (Rule, error) {
	var body string
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r", ""), "\n") {
		line = strings.TrimSpace(line)
		upper := strings.ToUpper(line)
		switch {
		case line == "", strings.HasPrefix(upper, "DTSTART"):
			continue
		case strings.HasPrefix(upper, "RRULE:"):
			body = line[len("RRULE:"):]
		default:
			body = line
		}
	}
	if body == "" || !strings.Contains(strings.ToUpper(body), "FREQ=") {
		return Rule{}, errors.New(`schedule must be cron ("0 2 * * 1-5") or an RRULE ("FREQ=DAILY;BYHOUR=2;BYMINUTE=0")`)
	}
	if _, err := rrule.StrToROption(body); err != nil {
		return Rule{}, fmt.Errorf("not a valid RRULE: %w", err)
	}
	r := Rule{Interval: 1}
	for _, part := range strings.Split(body, ";") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		key, value = strings.ToUpper(key), strings.ToUpper(value)
		switch key {
		case "FREQ":
			r.Freq = value
		case "INTERVAL":
			n, err := strconv.Atoi(value)
			if err != nil || n < 1 {
				return Rule{}, fmt.Errorf("INTERVAL %q must be a positive number", value)
			}
			r.Interval = n
		case "BYDAY":
			r.ByDay = sortDays(strings.Split(value, ","))
		case "BYHOUR":
			r.ByHour = sortedInts(value)
		case "BYMINUTE":
			r.ByMinute = sortedInts(value)
		case "BYSECOND":
			if value != "0" {
				r.Other = append(r.Other, key+"="+value)
			}
		case "COUNT", "UNTIL":
			return Rule{}, fmt.Errorf("%s is not allowed: an automation runs until it is turned off", key)
		case "WKST":
		default:
			r.Other = append(r.Other, key+"="+value)
		}
	}
	sort.Strings(r.Other)
	if !slices.Contains(slowEnough, r.Freq) {
		return Rule{}, fmt.Errorf("FREQ=%s runs too often; AO Cloud runs automations at most hourly", r.Freq)
	}
	if r.Freq == "HOURLY" && len(r.ByMinute) > 1 {
		return Rule{}, errors.New("runs more than once an hour; AO Cloud runs automations at most hourly")
	}
	if r.Freq == "DAILY" && r.Interval == 1 && len(r.ByHour) == 0 && len(r.ByDay) == 0 && len(r.ByMinute) == 0 && len(r.Other) == 0 {
		// A bare daily rule runs at its DTSTART time, which the file cannot
		// name; ask for the hour so the file says when it runs.
		return Rule{}, errors.New("say when it runs: add BYHOUR and BYMINUTE (or use cron, such as \"0 2 * * *\")")
	}
	return r, nil
}

func sortDays(days []string) []string {
	order := map[string]int{"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}
	out := slices.Clone(days)
	sort.SliceStable(out, func(i, j int) bool { return order[out[i]] < order[out[j]] })
	return slices.Compact(out)
}

func sortedInts(value string) []int {
	var out []int
	for _, s := range strings.Split(value, ",") {
		if n, err := strconv.Atoi(strings.TrimSpace(s)); err == nil {
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return slices.Compact(out)
}

// SameSchedule reports whether a file schedule and a cloud rule run at the
// same times. Unreadable schedules are never the same.
func SameSchedule(fileSchedule, cloudRule string) bool {
	a, err := ParseSchedule(fileSchedule)
	if err != nil {
		return false
	}
	b, err := parseRRule(cloudRule)
	if err != nil {
		return false
	}
	return a.Equal(b)
}

// ScheduleForFile renders a cloud rule the way `ao export` writes it: cron
// when it fits the subset, else the rule without its DTSTART anchor.
func ScheduleForFile(cloudRule string) string {
	r, err := parseRRule(cloudRule)
	if err != nil {
		return strings.TrimSpace(cloudRule)
	}
	if cron, ok := r.Cron(); ok {
		return cron
	}
	return r.String()
}

var durationRE = regexp.MustCompile(`^(?:(\d+)h)?(?:(\d+)m)?$`)

// ParseDuration reads a budget or runtime such as 90m, 8h or 1h30m into
// minutes.
func ParseDuration(s string) (int, error) {
	m := durationRE.FindStringSubmatch(strings.TrimSpace(s))
	if len(m) < 3 || (m[1] == "" && m[2] == "") {
		return 0, fmt.Errorf("%q is not a duration; use minutes or hours such as 90m, 8h or 1h30m", s)
	}
	hours, _ := strconv.Atoi(m[1])
	minutes, _ := strconv.Atoi(m[2])
	total := hours*60 + minutes
	if total <= 0 || total > 1_000_000 {
		return 0, fmt.Errorf("%q must be between 1m and 1000000m", s)
	}
	return total, nil
}

// FormatDuration writes minutes the way the file does: 90m, 8h, 1h30m.
func FormatDuration(minutes int) string {
	switch {
	case minutes%60 == 0:
		return fmt.Sprintf("%dh", minutes/60)
	case minutes < 60:
		return fmt.Sprintf("%dm", minutes)
	default:
		return fmt.Sprintf("%dh%dm", minutes/60, minutes%60)
	}
}

// ScheduleBody names how AO Cloud takes a file schedule: ("cron", the cron
// text) for the cron subset, else ("rrule", the rule without DTSTART). It
// assumes ParseSchedule accepted the schedule.
func ScheduleBody(s string) (field, value string) {
	s = strings.TrimSpace(s)
	if cronLikeRE.MatchString(s) && !strings.Contains(strings.ToUpper(s), "FREQ=") {
		return "cron", strings.Join(strings.Fields(s), " ")
	}
	r, err := parseRRule(s)
	if err != nil {
		return "rrule", s
	}
	return "rrule", r.String()
}
