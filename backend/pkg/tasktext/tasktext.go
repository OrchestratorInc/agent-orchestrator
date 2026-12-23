// Package tasktext cleans the text a coding agent gives its background tasks
// before it is shown. The local daemon and AO Cloud's worker share the rules;
// SanitizeDescriptionStrict, the worker's, also hides more around quotes.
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
	return sanitizeDescription(text, false)
}

// SanitizeDescriptionStrict is SanitizeDescription for text that leaves the
// machine. It shows what SanitizeDescription shows, or less.
func SanitizeDescriptionStrict(text string) string {
	return sanitizeDescription(text, true)
}

func sanitizeDescription(text string, strict bool) string {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
	text = redactTaskCredentials(strings.Join(strings.Fields(text), " "), strict)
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
	return redactTaskCredentials(text, false)
}

// redactTaskCredentials covers obvious credential forms, not arbitrary secrets.
func redactTaskCredentials(text string, strict bool) string {
	redacted := func(match string) string {
		if strict {
			return "[redacted]" + markTaskValueEnd(match)
		}
		return "[redacted]"
	}
	text = taskWindowsSetCredential.ReplaceAllString(text, "$1$2=[redacted]$3")
	text = taskCredentialFlag.ReplaceAllStringFunc(text, func(match string) string {
		parts := taskCredentialFlag.FindStringSubmatch(match)
		switch strings.ToLower(parts[1]) {
		case "--sort-key", "--primary-key", "--bypass", "--monkey":
			return match
		}
		return parts[1] + parts[2] + redacted(match)
	})
	text = taskCredentialAssignment.ReplaceAllStringFunc(text, func(match string) string {
		name := taskCredentialAssignment.FindStringSubmatch(match)[1]
		// Flags were handled above. Match their whole assignment here so an
		// exempt --sort-key=name cannot be mistaken for the variable KEY=name.
		if strings.HasPrefix(name, "--") && !strings.EqualFold(name, "--authorization") {
			return match
		}
		return name + "=" + redacted(match)
	})
	text = taskBasicOrTokenCredential.ReplaceAllString(text, "${1}[redacted]")
	text = taskBearerCredential.ReplaceAllString(text, "Bearer [redacted]")
	text = taskURLCredential.ReplaceAllString(text, "${1}[redacted]@")
	text = taskUserCredential.ReplaceAllStringFunc(text, func(match string) string {
		return taskUserCredential.FindStringSubmatch(match)[1] + redacted(match)
	})
	return dropRestOfTaskValues(text)
}

// taskValueEnd marks where a hidden value ended. Strict redaction then drops
// what else belongs to the value, only after every pass has run, so it never
// shows more. The callers strip control characters, so no input holds a mark.
const taskValueEnd = "\x00"

// markTaskValueEnd also keeps a last backslash that escapes what follows.
func markTaskValueEnd(match string) string {
	value := strings.TrimSuffix(match, `"`)
	backslashes := len(value) - len(strings.TrimRight(value, `\`))
	if backslashes%2 == 1 || strings.Contains(match, taskValueEnd+`\`) {
		return taskValueEnd + `\`
	}
	return taskValueEnd
}

// dropRestOfTaskValues drops the text attached to each hidden value: it is the
// same shell word. All text goes once that word holds an escape or a quote,
// unless the quote closes one opened before the value.
func dropRestOfTaskValues(text string) string {
	var shown strings.Builder
	for {
		before, rest, marked := strings.Cut(text, taskValueEnd)
		shown.WriteString(before)
		if !marked {
			return shown.String()
		}
		end := strings.IndexAny(rest, " ;&|\"'")
		if end < 0 {
			end = len(rest)
		}
		if strings.Contains(rest[:end], `\`) {
			return shown.String()
		}
		text = rest[end:]
		if text == "" || !strings.ContainsAny(text[:1], `"'`) {
			continue
		}
		closes := strings.Count(shown.String(), text[:1])%2 == 1
		if !closes || (len(text) > 1 && !strings.ContainsAny(text[1:2], " ;&|\"'")) {
			return shown.String()
		}
	}
}
