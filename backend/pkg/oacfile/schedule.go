package oacfile

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/teambition/rrule-go"

	_ "time/tzdata" // Timezones resolve on machines without a zone database.
)

type rule struct {
	freq     string
	interval int
	byDay    []string
	byHour   []int
	byMinute []int
	other    []string
}

func (r rule) String() string {
	parts := []string{"FREQ=" + r.freq}
	if r.interval > 1 {
		parts = append(parts, "INTERVAL="+strconv.Itoa(r.interval))
	}
	if len(r.byDay) > 0 {
		parts = append(parts, "BYDAY="+strings.Join(r.byDay, ","))
	}
	if len(r.byHour) > 0 {
		parts = append(parts, "BYHOUR="+joinInts(r.byHour))
	}
	if len(r.byMinute) > 0 {
		parts = append(parts, "BYMINUTE="+joinInts(r.byMinute))
	}
	return strings.Join(append(parts, r.other...), ";")
}

func (r rule) cron() (string, bool) {
	if (r.freq != "DAILY" && r.freq != "WEEKLY") || r.interval > 1 || len(r.other) > 0 || len(r.byHour) != 1 || len(r.byMinute) != 1 {
		return "", false
	}
	days := "*"
	if r.freq == "WEEKLY" {
		if len(r.byDay) == 0 {
			return "", false
		}
		nums := make([]int, 0, len(r.byDay))
		for _, d := range r.byDay {
			i := slices.Index(weekdayNames, d)
			if i < 0 {
				return "", false
			}
			nums = append(nums, i)
		}
		days = cronDays(nums)
	} else if len(r.byDay) > 0 {
		return "", false
	}
	return fmt.Sprintf("%d %d * * %s", r.byMinute[0], r.byHour[0], days), true
}

var weekdayNames = []string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}

var cronDayNames = map[string]int{"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6}

func cronDays(nums []int) string {
	sort.Ints(nums)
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

func isCron(s string) bool {
	return cronLikeRE.MatchString(strings.TrimSpace(s)) && !strings.Contains(strings.ToUpper(s), "FREQ=")
}

func parseSchedule(s string) (rule, error) {
	s = strings.TrimSpace(s)
	if isCron(s) {
		return parseCron(s)
	}
	return parseRRule(s)
}

func parseCron(s string) (rule, error) {
	f := strings.Fields(s)
	if len(f) != 5 {
		return rule{}, fmt.Errorf("cron %q must have five fields: minute hour day-of-month month day-of-week", s)
	}
	minute, err := boundedInt(f[0], 59, "minute")
	if err != nil {
		return rule{}, err
	}
	hour, err := boundedInt(f[1], 23, "hour")
	if err != nil {
		return rule{}, err
	}
	if f[2] != "*" || f[3] != "*" {
		return rule{}, errors.New("cron day of month and month must be *; use { rrule: \"...\" } for other schedules")
	}
	r := rule{freq: "DAILY", interval: 1, byHour: []int{hour}, byMinute: []int{minute}}
	if f[4] != "*" {
		days, err := cronWeekdays(f[4])
		if err != nil {
			return rule{}, err
		}
		// Every day of the week is the same schedule as every day.
		if len(days) < len(weekdayNames) {
			r.freq, r.byDay = "WEEKLY", days
		}
	}
	return r, nil
}

func boundedInt(value string, maxValue int, label string) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < 0 || n > maxValue {
		return 0, fmt.Errorf("cron %s must be a number from 0 to %d (ranges and steps are not supported there)", label, maxValue)
	}
	return n, nil
}

func cronWeekday(token string) (int, error) {
	if n, ok := cronDayNames[strings.ToUpper(token)]; ok {
		return n, nil
	}
	return boundedInt(token, 7, "weekday")
}

func cronWeekdays(value string) ([]string, error) {
	seen := map[int]bool{}
	for _, token := range strings.Split(value, ",") {
		bounds := strings.Split(token, "-")
		if len(bounds) > 2 {
			return nil, fmt.Errorf("cron weekday %q is not supported", token)
		}
		start, err := cronWeekday(bounds[0])
		if err != nil {
			return nil, err
		}
		end := start
		if len(bounds) == 2 {
			if end, err = cronWeekday(bounds[1]); err != nil {
				return nil, err
			}
			if end < start {
				return nil, fmt.Errorf("cron weekday range %q must go up", token)
			}
		}
		for d := start; d <= end; d++ {
			seen[d%7] = true
		}
	}
	days := make([]string, 0, len(seen))
	for _, d := range []int{1, 2, 3, 4, 5, 6, 0} {
		if seen[d] {
			days = append(days, weekdayNames[d])
		}
	}
	return days, nil
}

var slowEnough = []string{"HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"}

func parseRRule(s string) (rule, error) {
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
		return rule{}, errors.New(`schedule must be cron ("0 2 * * 1-5") or { rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0" }`)
	}
	if _, err := rrule.StrToROption(body); err != nil {
		return rule{}, fmt.Errorf("not a valid RRULE: %w", err)
	}
	r := rule{interval: 1}
	wkst := ""
	for _, part := range strings.Split(body, ";") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		key, value = strings.ToUpper(key), strings.ToUpper(value)
		switch key {
		case "FREQ":
			r.freq = value
		case "INTERVAL":
			n, err := strconv.Atoi(value)
			if err != nil || n < 1 {
				return rule{}, fmt.Errorf("INTERVAL %q must be a positive number", value)
			}
			r.interval = n
		case "BYDAY":
			r.byDay = sortDays(strings.Split(value, ","))
		case "BYHOUR":
			r.byHour = sortedInts(value)
		case "BYMINUTE":
			r.byMinute = sortedInts(value)
		case "BYSECOND":
			if value != "0" {
				r.other = append(r.other, key+"="+value)
			}
		case "COUNT", "UNTIL":
			return rule{}, fmt.Errorf("%s is not allowed: an automation runs until it is turned off", key)
		case "WKST":
			wkst = value
		default:
			r.other = append(r.other, key+"="+value)
		}
	}
	// The week start changes which weeks an every-other-week rule (or a BYWEEKNO
	// one) runs in; Monday is the default, so only another day is kept.
	if wkst != "" && wkst != "MO" && (r.freq == "WEEKLY" && r.interval > 1 || slices.ContainsFunc(r.other, func(o string) bool { return strings.HasPrefix(o, "BYWEEKNO=") })) {
		r.other = append(r.other, "WKST="+wkst)
	}
	sort.Strings(r.other)
	if !slices.Contains(slowEnough, r.freq) {
		return rule{}, fmt.Errorf("FREQ=%s runs too often; automations run at most hourly", r.freq)
	}
	for _, h := range r.byHour {
		if h < 0 || h > 23 {
			return rule{}, fmt.Errorf("BYHOUR %d must be from 0 to 23", h)
		}
	}
	for _, m := range r.byMinute {
		if m < 0 || m > 59 {
			return rule{}, fmt.Errorf("BYMINUTE %d must be from 0 to 59", m)
		}
	}
	// Two minutes of the same hour, or two seconds of the same minute, are
	// less than an hour apart whatever the frequency.
	if len(r.byMinute) > 1 || slices.ContainsFunc(r.other, func(o string) bool { return strings.HasPrefix(o, "BYSECOND=") && strings.Contains(o, ",") }) {
		return rule{}, errors.New("runs more than once an hour; automations run at most hourly")
	}
	if r.freq == "DAILY" && r.interval == 1 && len(r.byHour) == 0 && len(r.byDay) == 0 && len(r.byMinute) == 0 && len(r.other) == 0 {
		return rule{}, errors.New("say when it runs: add BYHOUR and BYMINUTE (or use cron, such as \"0 2 * * *\")")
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

// ScheduleToRRule turns a file schedule (5-field cron such as "0 2 * * 1-5",
// or the rrule text of { rrule: "..." }) into the RRULE AO Cloud stores,
// without DTSTART.
func ScheduleToRRule(schedule string) (string, error) {
	r, err := parseSchedule(schedule)
	if err != nil {
		return "", err
	}
	return r.String(), nil
}

// ScheduleFromRRule writes a stored RRULE (DTSTART lines are ignored) in the
// file's form: a cron string when it fits the cron subset, else
// map{"rrule": rule}.
func ScheduleFromRRule(stored string) any {
	r, err := parseRRule(stored)
	if err != nil {
		return map[string]any{"rrule": strings.TrimSpace(stored)}
	}
	if cron, ok := r.cron(); ok {
		return cron
	}
	return map[string]any{"rrule": r.String()}
}

// SameSchedule reports whether two schedules (cron or RRULE text) run at the
// same times. Unreadable schedules are never the same.
func SameSchedule(a, b string) bool {
	ra, err := parseSchedule(a)
	if err != nil {
		return false
	}
	rb, err := parseSchedule(b)
	if err != nil {
		return false
	}
	return ra.String() == rb.String()
}

func scheduleText(v any) (string, bool) {
	switch s := v.(type) {
	case string:
		return s, true
	case map[string]any:
		text, ok := s["rrule"].(string)
		return text, ok
	}
	return "", false
}

func normSchedule(v any) any {
	text, ok := scheduleText(v)
	if !ok {
		return v
	}
	r, err := parseSchedule(text)
	if err != nil {
		return v
	}
	if cron, ok := r.cron(); ok {
		return cron
	}
	return map[string]any{"rrule": r.String()}
}
