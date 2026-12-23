// Package tasktext cleans the text a coding agent gives its background tasks
// before it is shown. The local daemon and AO Cloud's worker redact with the
// same rules.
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
var taskCredentialFlag = regexp.MustCompile(`(?i)(--[a-z0-9_-]*(?:key|token|secret|password|passwd|pass|pwd|credential)\b)([ \t]*=[ \t]*|[ \t]+)` + taskRedactedValuePattern)
var taskBasicOrTokenCredential = regexp.MustCompile(`(?i)(\bAuthorization[ \t]*:[ \t]*(?:Basic|token)[ \t]+)[A-Za-z0-9._~+/=-]+`)
var taskBearerCredential = regexp.MustCompile(`(?i)\bBearer[ \t]+[A-Za-z0-9._~+/=-]+`)
var taskURLCredential = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://)[^/\s@?#]+@`)
var taskUserCredential = regexp.MustCompile(`(?i)((?:^|\s)(?:-u|--user)(?:[ \t]+|=))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s;&|"']*:[^\s;&|"']*)`)

// SanitizeDescription bounds untrusted provider labels for compact UI and
// tooltips. Redaction covers obvious credential forms, not arbitrary secrets.
func SanitizeDescription(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
	text = redactTaskCredentials(strings.Join(strings.Fields(text), " "))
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
		switch strings.ToLower(parts[1]) {
		case "--sort-key", "--primary-key", "--bypass", "--monkey":
			return match
		}
		return parts[1] + parts[2] + redactedTaskValue(match)
	})
	text = taskCredentialAssignment.ReplaceAllStringFunc(text, func(match string) string {
		name := taskCredentialAssignment.FindStringSubmatch(match)[1]
		// Flags were handled above. Match their whole assignment here so an
		// exempt --sort-key=name cannot be mistaken for the variable KEY=name.
		if strings.HasPrefix(name, "--") && !strings.EqualFold(name, "--authorization") {
			return match
		}
		return name + "=" + redactedTaskValue(match)
	})
	text = taskBasicOrTokenCredential.ReplaceAllString(text, "${1}[redacted]")
	text = taskBearerCredential.ReplaceAllString(text, "Bearer [redacted]")
	text = taskURLCredential.ReplaceAllString(text, "${1}[redacted]@")
	text = taskUserCredential.ReplaceAllStringFunc(text, func(match string) string {
		return taskUserCredential.FindStringSubmatch(match)[1] + redactedTaskValue(match)
	})
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if shown, rest, unsure := strings.Cut(line, taskUnsureEnd); unsure && strings.Contains(rest, `"`) {
			lines[i] = shown
		}
	}
	text = strings.ReplaceAll(strings.Join(lines, "\n"), taskUnsureEnd, "")
	return taskAttachedText.ReplaceAllString(text, "")
}

// taskUnsureEnd follows a redacted value that stopped at an escaped quote, so
// it may go on: the rest of its line is dropped if that holds a quote. The
// callers strip control characters, so no input holds it.
const taskUnsureEnd = "\x00"

// taskQuotedEnd follows a redacted value that ended at its closing quote: text
// attached to it is the same shell word, so it is dropped too.
const taskQuotedEnd = "\x01"

var taskAttachedText = regexp.MustCompile(taskQuotedEnd + `[^\s;&|"']*`)

func redactedTaskValue(match string) string {
	value := strings.TrimSuffix(match, `"`)
	backslashes := len(value) - len(strings.TrimRight(value, `\`))
	if backslashes%2 == 1 || strings.Contains(match, taskUnsureEnd) {
		return "[redacted]" + taskUnsureEnd
	}
	if strings.HasSuffix(match, `"`) || strings.HasSuffix(match, "'") {
		return "[redacted]" + taskQuotedEnd
	}
	return "[redacted]"
}
