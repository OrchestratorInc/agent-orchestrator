package domain

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

var weekdayNames = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"}

// DescribeCron says a 5-field cron schedule in words, such as "Every day at 6:30 pm", or returns it unchanged when it is not a common shape.
func DescribeCron(expr string) string {
	f := strings.Fields(strings.ToLower(expr))
	if len(f) != 5 {
		return expr
	}
	minute, hour, dom, month, dow := f[0], f[1], f[2], f[3], f[4]
	if month != "*" {
		return expr
	}
	if strings.HasPrefix(minute, "*/") && hour == "*" && dom == "*" && dow == "*" {
		return "Every " + minute[2:] + " minutes"
	}
	m, err := strconv.Atoi(minute)
	if err != nil {
		return expr
	}
	if hour == "*" && dom == "*" && dow == "*" {
		return fmt.Sprintf("Every hour at :%02d", m)
	}
	if strings.HasPrefix(hour, "*/") && dom == "*" && dow == "*" {
		return fmt.Sprintf("Every %s hours at :%02d", hour[2:], m)
	}
	var times []string
	for _, h := range strings.Split(hour, ",") {
		n, err := strconv.Atoi(h)
		if err != nil || n < 0 || n > 23 {
			return expr
		}
		times = append(times, ClockText(time.Date(2000, 1, 1, n, m, 0, 0, time.UTC)))
	}
	at := strings.Join(times, " and ")
	switch {
	case dom == "*" && dow == "*":
		return "Every day at " + at
	case dom == "*" && (dow == "1-5" || dow == "mon-fri"):
		return "Weekdays at " + at
	case dom == "*" && (dow == "0,6" || dow == "6,0" || dow == "sat,sun" || dow == "sun,sat"):
		return "Weekends at " + at
	case dom == "*":
		var days []string
		for _, d := range strings.Split(dow, ",") {
			n, err := cronValue(d, cronFields[4])
			if err != nil {
				return expr
			}
			days = append(days, weekdayNames[n])
		}
		return "Every " + strings.Join(days, ", ") + " at " + at
	case dow == "*":
		if _, err := strconv.Atoi(dom); err != nil {
			return expr
		}
		return "Monthly on day " + dom + " at " + at
	}
	return expr
}

// ClockText writes a time of day as people read it, such as "6:30 pm".
func ClockText(t time.Time) string {
	return strings.ToLower(t.Format("3:04 pm"))
}
