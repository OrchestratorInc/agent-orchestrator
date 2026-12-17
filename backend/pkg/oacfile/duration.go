package oacfile

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"time"
)

// Never is the value of a duration that may be turned off, such as
// sleep.deep_after.
const Never = "never"

var durationRE = regexp.MustCompile(`^(\d+)([mhd])$`)

const day = 24 * time.Hour

// ParseDuration reads a duration of whole minutes, hours or days: 15m, 8h, 7d.
func ParseDuration(s string) (time.Duration, error) {
	m := durationRE.FindStringSubmatch(s)
	if m == nil {
		return 0, fmt.Errorf("%q is not a duration; use a whole number of minutes, hours or days such as 15m, 8h or 7d", s)
	}
	n, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || n <= 0 || n > 1_000_000 {
		return 0, fmt.Errorf("%q must be from 1 to 1000000 %s", s, map[string]string{"m": "minutes", "h": "hours", "d": "days"}[m[2]])
	}
	unit := map[string]time.Duration{"m": time.Minute, "h": time.Hour, "d": day}[m[2]]
	if n > math.MaxInt64/int64(unit) {
		return 0, fmt.Errorf("%q is too long", s)
	}
	return time.Duration(n) * unit, nil
}

// FormatDuration writes d in the largest unit that keeps it whole: 90m, 2h, 7d.
// Seconds are dropped.
func FormatDuration(d time.Duration) string {
	minutes := int64(d / time.Minute)
	switch {
	case minutes > 0 && minutes%(24*60) == 0:
		return strconv.FormatInt(minutes/(24*60), 10) + "d"
	case minutes > 0 && minutes%60 == 0:
		return strconv.FormatInt(minutes/60, 10) + "h"
	}
	return strconv.FormatInt(minutes, 10) + "m"
}

func normDuration(s string) string {
	if s == Never {
		return s
	}
	d, err := ParseDuration(s)
	if err != nil {
		return s
	}
	return FormatDuration(d)
}
