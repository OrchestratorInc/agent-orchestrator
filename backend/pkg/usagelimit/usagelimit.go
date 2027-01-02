// Package usagelimit recognizes a coding agent provider's refusal at its
// login's usage limit and reads when the limit resets. The local daemon and
// AO Cloud read refusals with the same rules.
package usagelimit

import (
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // Provider IANA zones also work in packaged Windows builds.
)

// Limit is a recognized refusal. A nil ResetsAt means the provider did not
// give a reset time that can safely be used.
type Limit struct {
	ResetsAt *time.Time
}

var claudePrefixes = []string{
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
	"You have exhausted your capacity on this model",
	"Your organization's prepaid balance is insufficient",
	"You have hit your ChatGPT usage limit",
}

var limitMessage = regexp.MustCompile(`(?i)^(?:usage limit (?:reached|exceeded)\b|(?:session|5-hour|weekly|daily)(?:\s+third-party)? usage limit (?:reached|exceeded)\b|the Claude account has no available quota\b)`)

// Claude Code puts this before the refusal when the conversation is also full.
const compactionLead = `prompt is too long\s*·\s*automatic compaction failed:\s*`

var compactionRefused = regexp.MustCompile(`(?i)^` + compactionLead)
var resetClock = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(?:(tomorrow)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)`)
var resetISO = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))`)
var resetMinutes = regexp.MustCompile(`(?i)\btry again in ~(\d{1,5}) min\b`)

// Claude Code names a later day without a year: "resets Dec 9 at 3pm (America/Chicago)"
// or "resets Oct 20, 5am (Asia/Calcutta)".
var resetDate = regexp.MustCompile(`(?i)\bresets?\s+([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)`)

// Codex names no zone: it writes the reset in its own process's local time
// ("try again at Dec 10th, 2026 6:06 AM."), and only the clock when that is
// later the same day ("try again at 3:41 PM."). It sends the exact reset
// separately when it can, but not for every plan.
var (
	tryAgainDate  = regexp.MustCompile(`(?i)\btry again at\s+([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)\b`)
	tryAgainClock = regexp.MustCompile(`(?i)\btry again at\s+(\d{1,2}):(\d{2})\s*(am|pm)\b`)
)

// localZone is the zone Codex writes its reset in: that of the machine that
// runs it, which is the one reading its refusal.
var localZone = time.Local

// ResetFromCodexText reports a refusal whose reset only Codex's text gives.
func ResetFromCodexText(message string) bool {
	return tryAgainDate.MatchString(message) || tryAgainClock.MatchString(message)
}

// Parse recognizes only known quota refusals, never assistant prose.
// Clock-only deadlines require the provider's explicit IANA zone and are
// anchored to the failure, so rereading history cannot move them.
func Parse(message string, failedAt *time.Time) (Limit, bool) {
	message = strings.TrimSpace(strings.ReplaceAll(message, "’", "'"))
	message = compactionRefused.ReplaceAllString(message, "")
	if !limitMessage.MatchString(message) && !slices.ContainsFunc(claudePrefixes, func(prefix string) bool {
		return strings.HasPrefix(message, prefix)
	}) {
		return Limit{}, false
	}
	return Limit{ResetsAt: resetAt(message, failedAt)}, true
}

func resetAt(message string, failedAt *time.Time) *time.Time {
	if match := resetISO.FindStringSubmatch(message); match != nil {
		reset, err := time.Parse(time.RFC3339, match[1])
		if err != nil {
			return nil
		}
		reset = reset.UTC()
		return &reset
	}
	if failedAt == nil {
		return nil
	}
	// A reset at or before the refusal is never a deadline to wait for.
	if match := tryAgainDate.FindStringSubmatch(message); match != nil {
		year, _ := strconv.Atoi(match[3])
		if reset, ok := wallClock(localZone, year, match[1], match[2], match[4], match[5], match[6]); ok && reset.After(*failedAt) {
			return &reset
		}
		return nil
	}
	if match := tryAgainClock.FindStringSubmatch(message); match != nil {
		local := failedAt.In(localZone)
		if reset, ok := wallClock(localZone, local.Year(), local.Month().String(), strconv.Itoa(local.Day()), match[1], match[2], match[3]); ok && reset.After(*failedAt) {
			return &reset
		}
		return nil
	}
	if match := resetDate.FindStringSubmatch(message); match != nil {
		zone, ok := ianaZone(match[6])
		if !ok {
			return nil
		}
		// The year is the one that puts the day at or after the failure: a
		// reset is never more than a day behind the refusal that names it.
		year := failedAt.In(zone).Year()
		reset, ok := wallClock(zone, year, match[1], match[2], match[3], match[4], match[5])
		if ok && reset.Before(failedAt.Add(-24*time.Hour)) {
			reset, ok = wallClock(zone, year+1, match[1], match[2], match[3], match[4], match[5])
		}
		if !ok {
			return nil
		}
		return &reset
	}
	if match := resetMinutes.FindStringSubmatch(message); match != nil {
		minutes, _ := strconv.Atoi(match[1])
		// The provider rounds to the nearest minute; one more avoids retrying early.
		reset := failedAt.Add(time.Duration(minutes+1) * time.Minute).UTC()
		return &reset
	}
	match := resetClock.FindStringSubmatch(message)
	if match == nil {
		return nil
	}
	zone, ok := ianaZone(match[5])
	if !ok {
		return nil
	}
	hour, _ := strconv.Atoi(match[2])
	minute, _ := strconv.Atoi(match[3])
	if hour < 1 || hour > 12 || minute > 59 {
		return nil
	}
	hour %= 12
	if strings.EqualFold(match[4], "pm") {
		hour += 12
	}
	local := failedAt.In(zone)
	reset := time.Date(local.Year(), local.Month(), local.Day(), hour, minute, 0, 0, zone)
	if match[1] == "" && clockRepeated(reset) {
		return nil
	}
	if match[1] != "" || !reset.After(*failedAt) {
		reset = reset.AddDate(0, 0, 1)
	}
	// Nonexistent or repeated wall clocks must not become guessed deadlines.
	if reset.Hour() != hour || reset.Minute() != minute || clockRepeated(reset) {
		return nil
	}
	reset = reset.UTC()
	return &reset
}

// ianaZone loads a provider's explicit IANA zone; a bare abbreviation or
// "Local" is ambiguous and gives no deadline.
func ianaZone(name string) (*time.Location, bool) {
	name = strings.TrimSpace(name)
	if name != "UTC" && !strings.Contains(name, "/") {
		return nil, false
	}
	zone, err := time.LoadLocation(name)
	return zone, err == nil
}

// wallClock is the UTC instant of a 12-hour wall clock on a named day. A
// clock that does not exist, or happens twice, on that day gives no deadline
// rather than a guessed one.
func wallClock(zone *time.Location, year int, monthName, dayText, hourText, minuteText, meridiem string) (time.Time, bool) {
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
	if reset.Day() != day || reset.Hour() != hour || reset.Minute() != minute || clockRepeated(reset) {
		return time.Time{}, false
	}
	return reset.UTC(), true
}

func clockRepeated(reset time.Time) bool {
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

var jsonRPCField = map[string]*regexp.Regexp{
	"message": regexp.MustCompile(`"message"\s*:\s*("(?:\\.|[^"\\])*")`),
	"details": regexp.MustCompile(`"details"\s*:\s*("(?:\\.|[^"\\])*")`),
	"error":   regexp.MustCompile(`"error"\s*:\s*("(?:\\.|[^"\\])*")`),
}

var internalErrorPrefix = regexp.MustCompile(`(?i)^(?:internal error:\s*|provider request failed:\s*|codex turn (?:failed|interrupted):\s*|` + compactionLead + `|rpc error:\s*code\s*=\s*\w+\s+desc\s*=\s*)`)

// Sentence reads the provider's refusal out of a failed turn's error, which a
// worker may send as the transport's whole failure
// (`ACP prompt: {"message":"Internal error: You've hit your…"}: stderr`): the
// error itself with its wrappers stripped ("Internal error:", "Provider
// request failed:", "Codex turn failed:", "Prompt is too long · automatic
// compaction failed:", "rpc error: code = … desc = "), else the JSON-RPC
// error's message, details or error field. It returns the sentence and the limit it states, and
// false when the error is no known refusal.
func Sentence(failure string, failedAt *time.Time) (string, Limit, bool) {
	raw := strings.TrimSpace(failure)
	for _, candidate := range []string{StripErrorWrapper(raw), jsonRPCString(raw, "message"), jsonRPCString(raw, "details"), jsonRPCString(raw, "error")} {
		sentence := strings.TrimSpace(candidate)
		if sentence == "" {
			continue
		}
		if limit, ok := Parse(sentence, failedAt); ok {
			return sentence, limit, true
		}
	}
	return "", Limit{}, false
}

func jsonRPCString(raw, field string) string {
	match := jsonRPCField[field].FindStringSubmatch(raw)
	if match == nil {
		return ""
	}
	var value string
	if json.Unmarshal([]byte(match[1]), &value) != nil {
		return ""
	}
	return StripErrorWrapper(value)
}

// StripErrorWrapper removes leading transport error prefixes from a refusal string.
func StripErrorWrapper(text string) string {
	text = strings.TrimSpace(text)
	for {
		next := strings.TrimSpace(internalErrorPrefix.ReplaceAllString(text, ""))
		if next == text {
			return text
		}
		text = next
	}
}

// Kind names the limit a recognized refusal states, so a refusal can be
// counted without its text: credits, plan, weekly, daily, session, model or usage.
func Kind(message string) string {
	m := strings.ToLower(message)
	switch {
	case strings.Contains(m, "seat type") || strings.Contains(m, "disabled by your admin") || strings.Contains(m, "set to $0"):
		return "plan"
	// Codex offers credits in its plan-limit text too.
	case strings.Contains(m, "hit your usage limit."):
		return "usage"
	case strings.Contains(m, "credits") || strings.Contains(m, "extra usage") || strings.Contains(m, "add funds") ||
		strings.Contains(m, "prepaid balance") || strings.Contains(m, "out of usage"):
		return "credits"
	case strings.Contains(m, "weekly"):
		return "weekly"
	case strings.Contains(m, "daily"):
		return "daily"
	case strings.Contains(m, "session") || strings.Contains(m, "5-hour") || strings.Contains(m, "five-hour"):
		return "session"
	case strings.Contains(m, "opus") || strings.Contains(m, "sonnet") || strings.Contains(m, "fable") || strings.Contains(m, "model"):
		return "model"
	}
	return "usage"
}
