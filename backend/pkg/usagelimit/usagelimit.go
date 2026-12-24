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

// StopLimit describes a rate or usage limit that ended a turn. ResetsAt is set
// only when the provider supplied an unambiguous timezone; ResetText keeps a
// wall-clock timestamp or retry delay for display without guessing a zone.
type StopLimit struct {
	Reason    string
	ResetsAt  *time.Time
	ResetText string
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
}

var limitMessage = regexp.MustCompile(`(?i)^(?:usage limit (?:reached|exceeded)\b|(?:session|5-hour|weekly|daily)(?:\s+third-party)? usage limit (?:reached|exceeded)\b|the Claude account has no available quota\b)`)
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
	"error":   regexp.MustCompile(`"error"\s*:\s*("(?:\\.|[^"\\])*")`),
}

var internalErrorPrefix = regexp.MustCompile(`(?i)^(?:internal error:\s*|codex turn (?:failed|interrupted):\s*|rpc error:\s*code\s*=\s*\w+\s+desc\s*=\s*)`)

// Sentence reads the provider's refusal out of a failed turn's error, which a
// worker may send as the transport's whole failure
// (`ACP prompt: {"message":"Internal error: You've hit your…"}: stderr`): the
// error itself with its wrappers stripped ("Internal error:", "Codex turn
// failed:", "rpc error: code = … desc = "), else the JSON-RPC error's message,
// details or error field. It returns the sentence and the limit it states, and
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

var (
	status429Pattern    = regexp.MustCompile(`(?i)(?:\(\s*429\s*\)|\b(?:http|status(?:[_\s-]?code)?|code|error)\s*[:=]?\s*429\b|\b429\b\s*(?:too many requests|rate[_\s-]?limit|usage[_\s-]?limit))`)
	apiError429Pattern  = regexp.MustCompile(`(?i)\bapi\s+error\b[^\n]*\b429\b`)
	rateLimitPattern    = regexp.MustCompile(`(?i)\b(?:rate_limit_error|rate[_\s-]?limit\s+(?:reached|exceeded|hit)|too many requests|request(?:s)?\s+throttl(?:ed|ing)|api\s+throttl(?:ed|ing))\b`)
	usageLimitInMessage = regexp.MustCompile(`(?i)\b(?:usage\s+limit|quota\s+(?:exceeded|exhausted|limit)|out of usage|usage credits|available quota)\b`)
	resetWallClock      = regexp.MustCompile(`(?i)\b(?:will\s+)?resets?(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)`)
	resetBareClock      = regexp.MustCompile(`(?i)\bresets?(?:\s+at)?\s+((?:tomorrow\s+)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s*)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([^)]+\))?)`)
	resetAfterDuration  = regexp.MustCompile(`(?i)\b(?:(?:will\s+)?resets?\s+after|retry\s+after|try\s+again\s+in)\s+(\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s+\d+\s*(?:minutes?|mins?|m|seconds?|secs?|s))?)`)
)

// ParseStopLimit recognizes both quota refusals and HTTP 429 / rate-limit API
// errors that ended a turn, for worker-list display without enabling auto-retry.
func ParseStopLimit(message string, failedAt *time.Time) (StopLimit, bool) {
	raw := strings.TrimSpace(strings.ReplaceAll(message, "’", "'"))
	if raw == "" {
		return StopLimit{}, false
	}
	if sentence, limit, ok := Sentence(raw, failedAt); ok {
		reason := "Usage limit reached"
		if hasHTTP429(raw) || hasHTTP429(sentence) {
			reason = "Usage limit (429)"
		}
		return stopLimitWithReset(reason, sentence, limit.ResetsAt, failedAt), true
	}
	var fallback StopLimit
	hasFallback := false
	for _, candidate := range stopLimitCandidates(raw) {
		is429 := hasHTTP429(candidate)
		isUsage := usageLimitInMessage.MatchString(candidate)
		isRate := rateLimitPattern.MatchString(candidate)
		if !is429 && !isRate {
			continue
		}
		if !is429 && isQuotedProse(candidate) {
			continue
		}
		reason := "Rate limit (429)"
		switch {
		case isUsage && is429:
			reason = "Usage limit (429)"
		case isUsage:
			reason = "Usage limit reached"
		case !is429:
			reason = "Rate limit reached"
		}
		limit := stopLimitWithReset(reason, candidate, nil, failedAt)
		if limit.ResetsAt != nil || limit.ResetText != "" {
			return limit, true
		}
		if !hasFallback {
			fallback = limit
			hasFallback = true
		}
	}
	return fallback, hasFallback
}

// ParseStopFailure recognizes a rate or usage limit from a provider StopFailure
// hook's error class and detail message.
func ParseStopFailure(errorClass, details string, failedAt *time.Time) (StopLimit, bool) {
	class := strings.ToLower(strings.TrimSpace(errorClass))
	details = strings.TrimSpace(strings.ReplaceAll(details, "’", "'"))
	switch class {
	case "rate_limit":
		if limit, ok := ParseStopLimit(details, failedAt); ok {
			return limit, true
		}
		reason := "Rate limit (429)"
		if usageLimitInMessage.MatchString(details) {
			reason = "Usage limit (429)"
		}
		return stopLimitWithReset(reason, details, nil, failedAt), true
	case "usage_limit":
		if limit, ok := ParseStopLimit(details, failedAt); ok {
			return limit, true
		}
		reason := "Usage limit reached"
		if hasHTTP429(details) {
			reason = "Usage limit (429)"
		}
		return stopLimitWithReset(reason, details, nil, failedAt), true
	default:
		return ParseStopLimit(details, failedAt)
	}
}

func stopLimitCandidates(raw string) []string {
	seen := make([]string, 0, 4)
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || slices.Contains(seen, s) {
			return
		}
		seen = append(seen, s)
	}
	add(jsonRPCString(raw, "message"))
	add(jsonRPCString(raw, "details"))
	add(jsonRPCString(raw, "error"))
	add(StripErrorWrapper(raw))
	return seen
}

func hasHTTP429(text string) bool {
	return status429Pattern.MatchString(text) || apiError429Pattern.MatchString(text)
}

func isQuotedProse(text string) bool {
	lower := strings.ToLower(strings.TrimSpace(text))
	return strings.HasPrefix(lower, "the tool says ") || strings.HasPrefix(lower, "i hit ")
}

func stopLimitWithReset(reason, text string, parsed, failedAt *time.Time) StopLimit {
	out := StopLimit{Reason: reason, ResetsAt: parsed}
	if out.ResetsAt == nil {
		out.ResetsAt = resetAt(text, failedAt)
	}
	if out.ResetsAt == nil {
		out.ResetText = resetDisplayText(text)
	}
	return out
}

func resetDisplayText(text string) string {
	if match := resetWallClock.FindStringSubmatch(text); match != nil {
		return strings.TrimSpace(match[1])
	}
	if match := resetBareClock.FindStringSubmatch(text); match != nil {
		return strings.TrimSpace(match[1])
	}
	if match := resetAfterDuration.FindStringSubmatch(text); match != nil {
		return "in " + strings.TrimSpace(match[1])
	}
	return ""
}
