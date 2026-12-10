package domain

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // Provider IANA zones also work in packaged Windows builds.
)

// ConversationUsageLimit describes a settled provider quota refusal. A missing
// deadline means the provider did not give AO a reset time it can safely use.
type ConversationUsageLimit struct {
	ResetsAt    *time.Time `json:"resetsAt,omitempty"`
	AutoResume  bool       `json:"autoResume"`
	ResumeError string     `json:"resumeError,omitempty"`
}

// LatestTurnFacts is what a session's card reads from its Chat turns: whether
// the latest one failed, and any usage-limit resume scheduled.
type LatestTurnFacts struct {
	// Failed reports that the latest turn failed; Error is the provider's
	// error then, "" when it gave none.
	Failed bool
	Error  string
	// LimitResetAt is when the usage limit that failed the latest turn
	// resets, when the provider said; zero otherwise.
	LimitResetAt time.Time
	// UsageLimitResumesAt is when AO resumes a prompt a usage limit refused,
	// whatever turn is latest; zero when no resume is scheduled.
	UsageLimitResumesAt time.Time
}

var claudeUsageLimitPrefixes = []string{
	"You've hit your",
	"You've reached your",
	"You're out of usage credits",
	"Your org is out of usage · add funds to continue",
	"Your org is out of usage · contact your admin",
	"Your seat type doesn't include usage credits",
	"Your seat type doesn't include usage",
	"Your usage allocation has been disabled by your admin",
	"Your group's usage limit is set to $0",
	"Fable 5 requires usage credits",
	"You're out of extra usage",
	"Your seat type doesn't include extra usage",
	"You have exhausted your quota",
	"Your organization's prepaid balance is insufficient",
}

var usageLimitMessage = regexp.MustCompile(`(?i)^(?:usage limit (?:reached|exceeded)\b|(?:session|weekly|daily) usage limit (?:reached|exceeded)\b|the Claude account has no available quota\b)`)
var usageLimitResetClock = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(?:(tomorrow)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)`)
var usageLimitResetISO = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))`)

// Claude Code names a later day without a year: "resets Dec 9 at 3pm (America/Chicago)"
// or "resets Oct 20, 5am (Asia/Calcutta)".
var usageLimitResetDate = regexp.MustCompile(`(?i)\bresets?\s+([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)`)

// Codex names no zone: it writes the reset in its own process's local time,
// which is this machine's ("try again at Dec 10th, 2026 6:06 AM."), and only
// the clock when that is later the same day ("try again at 3:41 PM."). It
// sends the exact reset separately when it can, but not for every plan.
var (
	usageLimitTryAgainDate  = regexp.MustCompile(`(?i)\btry again at\s+([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)\b`)
	usageLimitTryAgainClock = regexp.MustCompile(`(?i)\btry again at\s+(\d{1,2}):(\d{2})\s*(am|pm)\b`)
)

// usageLimitLocalZone is the zone Codex writes its reset in: this machine's.
var usageLimitLocalZone = time.Local

// UsageLimitResetFromCodexText reports a refusal whose reset only Codex's text
// gives.
func UsageLimitResetFromCodexText(message string) bool {
	return usageLimitTryAgainDate.MatchString(message) || usageLimitTryAgainClock.MatchString(message)
}

// ParseConversationUsageLimit recognizes only known quota refusals, never
// assistant prose. Clock-only deadlines require the provider's explicit IANA
// zone and are anchored to the failure, so rereading history cannot move them.
func ParseConversationUsageLimit(message string, failedAt *time.Time) *ConversationUsageLimit {
	message = strings.TrimSpace(strings.ReplaceAll(message, "’", "'"))
	if !usageLimitMessage.MatchString(message) && !slices.ContainsFunc(claudeUsageLimitPrefixes, func(prefix string) bool {
		return strings.HasPrefix(message, prefix)
	}) {
		return nil
	}
	limit := &ConversationUsageLimit{}
	if match := usageLimitResetISO.FindStringSubmatch(message); match != nil {
		if reset, err := time.Parse(time.RFC3339, match[1]); err == nil {
			reset = reset.UTC()
			limit.ResetsAt = &reset
		}
		return limit
	}
	if failedAt == nil {
		return limit
	}
	// A reset at or before the refusal is never a deadline to wait for.
	if match := usageLimitTryAgainDate.FindStringSubmatch(message); match != nil {
		year, _ := strconv.Atoi(match[3])
		if reset, ok := usageLimitWallClock(usageLimitLocalZone, year, match[1], match[2], match[4], match[5], match[6]); ok && reset.After(*failedAt) {
			limit.ResetsAt = &reset
		}
		return limit
	}
	if match := usageLimitTryAgainClock.FindStringSubmatch(message); match != nil {
		local := failedAt.In(usageLimitLocalZone)
		if reset, ok := usageLimitWallClock(usageLimitLocalZone, local.Year(), local.Month().String(), strconv.Itoa(local.Day()), match[1], match[2], match[3]); ok && reset.After(*failedAt) {
			limit.ResetsAt = &reset
		}
		return limit
	}
	if match := usageLimitResetDate.FindStringSubmatch(message); match != nil {
		zone, ok := usageLimitZone(match[6])
		if !ok {
			return limit
		}
		// The year is the one that puts the day at or after the failure: a
		// reset is never more than a day behind the refusal that names it.
		year := failedAt.In(zone).Year()
		reset, ok := usageLimitWallClock(zone, year, match[1], match[2], match[3], match[4], match[5])
		if ok && reset.Before(failedAt.Add(-24*time.Hour)) {
			reset, ok = usageLimitWallClock(zone, year+1, match[1], match[2], match[3], match[4], match[5])
		}
		if ok {
			limit.ResetsAt = &reset
		}
		return limit
	}
	match := usageLimitResetClock.FindStringSubmatch(message)
	if match == nil {
		return limit
	}
	zone, ok := usageLimitZone(match[5])
	if !ok {
		return limit
	}
	hour, _ := strconv.Atoi(match[2])
	minute, _ := strconv.Atoi(match[3])
	if hour < 1 || hour > 12 || minute > 59 {
		return limit
	}
	hour %= 12
	if strings.EqualFold(match[4], "pm") {
		hour += 12
	}
	local := failedAt.In(zone)
	reset := time.Date(local.Year(), local.Month(), local.Day(), hour, minute, 0, 0, zone)
	if match[1] == "" && usageLimitClockRepeated(reset) {
		return limit
	}
	if match[1] != "" || !reset.After(*failedAt) {
		reset = reset.AddDate(0, 0, 1)
	}
	// Nonexistent or repeated wall clocks must not become guessed deadlines.
	if reset.Hour() != hour || reset.Minute() != minute || usageLimitClockRepeated(reset) {
		return limit
	}
	reset = reset.UTC()
	limit.ResetsAt = &reset
	return limit
}

// usageLimitZone loads a provider's explicit IANA zone; a bare abbreviation or
// "Local" is ambiguous and gives no deadline.
func usageLimitZone(name string) (*time.Location, bool) {
	name = strings.TrimSpace(name)
	if name != "UTC" && !strings.Contains(name, "/") {
		return nil, false
	}
	zone, err := time.LoadLocation(name)
	return zone, err == nil
}

// usageLimitWallClock is the UTC instant of a 12-hour wall clock on a named
// day. A clock that does not exist, or happens twice, on that day gives no
// deadline rather than a guessed one.
func usageLimitWallClock(zone *time.Location, year int, monthName, dayText, hourText, minuteText, meridiem string) (time.Time, bool) {
	month, err := time.Parse("Jan", strings.ToUpper(monthName[:1])+strings.ToLower(monthName[1:3]))
	if err != nil {
		return time.Time{}, false
	}
	day, _ := strconv.Atoi(dayText)
	hour, _ := strconv.Atoi(hourText)
	minute, _ := strconv.Atoi(minuteText)
	if day < 1 || day > 31 || hour < 1 || hour > 12 || minute > 59 {
		return time.Time{}, false
	}
	hour %= 12
	if strings.EqualFold(meridiem, "pm") {
		hour += 12
	}
	reset := time.Date(year, month.Month(), day, hour, minute, 0, 0, zone)
	if reset.Day() != day || reset.Hour() != hour || reset.Minute() != minute || usageLimitClockRepeated(reset) {
		return time.Time{}, false
	}
	return reset.UTC(), true
}

func usageLimitClockRepeated(reset time.Time) bool {
	start, end := reset.ZoneBounds()
	_, offset := reset.Zone()
	clock := reset.Format(time.DateTime)
	for i, boundary := range []time.Time{start, end} {
		if boundary.IsZero() {
			continue
		}
		if i == 0 {
			boundary = boundary.Add(-time.Nanosecond)
		}
		_, adjacentOffset := boundary.Zone()
		if adjacentOffset == offset {
			continue
		}
		// Both neighboring offsets can represent this clock during a backward jump.
		other := reset.Add(time.Duration(offset-adjacentOffset) * time.Second)
		if other.Format(time.DateTime) == clock {
			return true
		}
	}
	return false
}
