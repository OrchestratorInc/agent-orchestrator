// Package tasktext cleans the text a coding agent gives its background tasks
// before it is shown. The local daemon and AO Cloud's worker share the rules;
// SanitizeDescriptionStrict, the worker's, also hides more after a secret.
package tasktext

import (
	"regexp"
	"strings"
	"unicode"
)

const taskRedactedNamePattern = `(?:[A-Z_][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL)|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|AUTHORIZATION)`
const taskRedactedValuePattern = `(?:"[^"]*"|'[^']*'|[^\s;&|"']+)`

// Matches stay on one line: a command keeps its line breaks, and a bare
// TOKEN= must not swallow the next line. Descriptions are already one line.
var taskWindowsSetCredential = regexp.MustCompile(`(?i)(\bset[ \t]+")(` + taskRedactedNamePattern + `)[ \t]*=[ \t]*[^"\n]*(")`)
var taskCredentialAssignment = regexp.MustCompile(`(?i)(--[a-z0-9_-]+|\b` + taskRedactedNamePattern + `)[ \t]*=[ \t]*(?:(?:Bearer|Basic|token)[ \t]+)?` + taskRedactedValuePattern)
var taskAssignmentStart = regexp.MustCompile(`(?i)(?:--[a-z0-9_-]+|\b` + taskRedactedNamePattern + `)[ \t]*=[ \t]*`)
var taskUnclosedFlagValue = regexp.MustCompile(`(?i)(--[a-z0-9_-]*(?:key|token|secret|password|passwd|pass|pwd|credential|authorization))([ \t]*=[ \t]*|[ \t]+)["']`)
var taskUnclosedUserValue = regexp.MustCompile(`(?i)(?:^|\s)(?:-u|--user)([ \t]+|=)(?:"[^"]*:|'[^']*:)`)
var taskCredentialFlag = regexp.MustCompile(`(?i)(--[a-z0-9_-]*(?:key|token|secret|password|passwd|pass|pwd|credential)\b)([ \t]*=[ \t]*|[ \t]+)` + taskRedactedValuePattern)
var taskBasicOrTokenCredential = regexp.MustCompile(`(?i)(\bAuthorization[ \t]*:[ \t]*(?:Basic|token)[ \t]+)[A-Za-z0-9._~+/=-]+`)
var taskBearerCredential = regexp.MustCompile(`(?i)\bBearer[ \t]+[A-Za-z0-9._~+/=-]+`)
var taskURLCredential = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://)[^/\s@?#]+@`)
var taskUserCredential = regexp.MustCompile(`(?i)((?:^|\s)(?:-u|--user)(?:[ \t]+|=))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s;&|"']*:[^\s;&|"']*)`)

// SanitizeDescription bounds untrusted provider labels for compact UI and
// tooltips. Redaction covers obvious credential forms, not arbitrary secrets.
func SanitizeDescription(text string) string {
	return shortenDescription(redactTaskCredentials(descriptionLine(text)))
}

// SanitizeDescriptionStrict is SanitizeDescription for text that leaves the
// machine. It also hides a credential the shared rules miss, inside a flag's
// value or an unclosed quote. Quoting can hide where a secret ends, so any
// quoting in the text drops everything after the first hidden value.
func SanitizeDescriptionStrict(text string) string {
	text = descriptionLine(text)
	shown := redactTaskCredentials(text)
	if at := missedCredential(shown); at < len(shown) {
		shown = shown[:at] + "[redacted]"
	}
	if strings.ContainsAny(text, "\"'`\\(") {
		if before, _, hidden := strings.Cut(shown, "[redacted]"); hidden {
			shown = before + "[redacted]"
		}
	}
	return shortenDescription(shown)
}

// missedCredential is where the first credential value still in redacted text
// starts, or the length of the text.
func missedCredential(text string) int {
	first := len(text)
	for _, at := range taskAssignmentStart.FindAllStringIndex(text, -1) {
		if !strings.HasPrefix(text[at[0]:], "--") && !strings.HasPrefix(text[at[1]:], "[redacted]") {
			first = min(first, at[1])
		}
	}
	for _, at := range taskUnclosedFlagValue.FindAllStringSubmatchIndex(text, -1) {
		if !exemptTaskFlag(text[at[2]:at[3]]) {
			first = min(first, at[5])
		}
	}
	if at := taskUnclosedUserValue.FindStringSubmatchIndex(text); at != nil {
		first = min(first, at[3])
	}
	return first
}

func exemptTaskFlag(name string) bool {
	switch strings.ToLower(name) {
	case "--sort-key", "--primary-key", "--bypass", "--monkey":
		return true
	}
	return false
}

func descriptionLine(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
	return strings.Join(strings.Fields(text), " ")
}

func shortenDescription(text string) string {
	runes := []rune(text)
	if len(runes) > 240 {
		text = string(runes[:239]) + "…"
	}
	return text
}

// SanitizeCommand cleans an untrusted provider command line for display.
// Unlike a description it keeps its line breaks and length, but redacts the
// same credential forms, so the command never shows what the description hides.
func SanitizeCommand(text string) string {
	text = strings.Map(func(r rune) rune {
		// Joiners stay, as in output, since emoji and some scripts need them.
		if (unicode.Is(unicode.Cf, r) && r != '\u200c' && r != '\u200d') || (unicode.IsControl(r) && r != '\n' && r != '\t') {
			return -1
		}
		return r
	}, text)
	return redactTaskCredentials(text)
}

// redactTaskCredentials covers obvious credential forms, not arbitrary secrets.
func redactTaskCredentials(text string) string {
	text = taskWindowsSetCredential.ReplaceAllString(text, "$1$2=[redacted]$3")
	text = taskCredentialFlag.ReplaceAllStringFunc(text, func(match string) string {
		parts := taskCredentialFlag.FindStringSubmatch(match)
		if exemptTaskFlag(parts[1]) {
			return match
		}
		return parts[1] + parts[2] + "[redacted]"
	})
	text = taskCredentialAssignment.ReplaceAllStringFunc(text, func(match string) string {
		name := taskCredentialAssignment.FindStringSubmatch(match)[1]
		// Flags were handled above. Match their whole assignment here so an
		// exempt --sort-key=name cannot be mistaken for the variable KEY=name.
		if strings.HasPrefix(name, "--") && !strings.EqualFold(name, "--authorization") {
			return match
		}
		return name + "=[redacted]"
	})
	text = taskBasicOrTokenCredential.ReplaceAllString(text, "${1}[redacted]")
	text = taskBearerCredential.ReplaceAllString(text, "Bearer [redacted]")
	text = taskURLCredential.ReplaceAllString(text, "${1}[redacted]@")
	return taskUserCredential.ReplaceAllString(text, "${1}[redacted]")
}
