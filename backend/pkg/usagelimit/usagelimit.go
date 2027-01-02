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

const openCodeLead = "Usage limit reached for "

// Titles for OpenCode 2 refusals recognized by error name. Its own text follows a blank line.
const (
	OpenCodeFreeTier  = openCodeLead + "OpenCode's free tier"
	OpenCodeGo        = openCodeLead + "OpenCode Go"
	OpenCodeWorkspace = openCodeLead + "your OpenCode workspace"
	OpenCodeModel     = openCodeLead + "this model"
)

// OutsidePlan reports a refusal by a limit the account's plan usage does not
// cover, so neither the plan's reset time nor another account's room applies.
func OutsidePlan(message string) bool {
	title, _, _ := strings.Cut(message, "\n")
	return title == OpenCodeFreeTier || title == OpenCodeWorkspace || title == OpenCodeModel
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
	if match := resetMinutes.FindStringSubmatch(message); match != nil && failedAt != nil {
		minutes, _ := strconv.Atoi(match[1])
		// The provider rounds to the nearest minute; one more avoids retrying early.
		reset := failedAt.Add(time.Duration(minutes+1) * time.Minute).UTC()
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
	// The advice after the first sentence names other limits and models.
	if strings.HasPrefix(message, openCodeLead) {
		message, _, _ = strings.Cut(message, ". ")
	}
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
	case strings.Contains(m, "session") || strings.Contains(m, "5-hour") || strings.Contains(m, "5 hour") || strings.Contains(m, "five-hour"):
		return "session"
	case strings.Contains(m, "opus") || strings.Contains(m, "sonnet") || strings.Contains(m, "fable") || strings.Contains(m, "model"):
		return "model"
	}
	return "usage"
}
