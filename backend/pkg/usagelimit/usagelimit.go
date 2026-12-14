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
	"Your organization's prepaid balance is insufficient",
}

var limitMessage = regexp.MustCompile(`(?i)^(?:usage limit (?:reached|exceeded)\b|(?:session|weekly|daily) usage limit (?:reached|exceeded)\b|the Claude account has no available quota\b)`)
var resetClock = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(?:(tomorrow)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)`)
var resetISO = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))`)

// Parse recognizes only known quota refusals, never assistant prose.
// Clock-only deadlines require the provider's explicit IANA zone and are
// anchored to the failure, so rereading history cannot move them.
func Parse(message string, failedAt *time.Time) (Limit, bool) {
	message = strings.TrimSpace(strings.ReplaceAll(message, "’", "'"))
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
	match := resetClock.FindStringSubmatch(message)
	if match == nil || failedAt == nil {
		return nil
	}
	zoneName := strings.TrimSpace(match[5])
	if zoneName != "UTC" && !strings.Contains(zoneName, "/") {
		return nil
	}
	zone, err := time.LoadLocation(zoneName)
	if err != nil {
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
}

var internalErrorPrefix = regexp.MustCompile(`(?i)^internal error:\s*`)
var codexTurnPrefix = regexp.MustCompile(`(?i)^codex turn (?:failed|interrupted):\s*`)

// Sentence reports whether a failure message is a coding agent usage-limit refusal,
// returning the sentence to show and the parsed limit. Provider prefixes such as
// "Codex turn failed:" are stripped before matching.
func Sentence(failure string, failedAt *time.Time) (string, Limit, bool) {
	raw := strings.TrimSpace(failure)
	candidates := []string{raw, jsonRPCString(raw, "message"), jsonRPCString(raw, "details")}
	if stripped := codexTurnPrefix.ReplaceAllString(raw, ""); stripped != raw {
		candidates = append(candidates, stripped)
	}
	for _, candidate := range candidates {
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
	return internalErrorPrefix.ReplaceAllString(value, "")
}
