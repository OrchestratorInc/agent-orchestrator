package domain

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	askEnding    = regexp.MustCompile(`[?？][*_)\]"'”’` + "`" + `」』）】》〉»›]*$`)
	markdownLink = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)
	lineMarker   = regexp.MustCompile(`^(?:#{1,6}|[-*+>]|\d+[.)])\s+`)
	sentenceEnd  = regexp.MustCompile(`[.!?](?:[*_)\]"'”’]*)\s+`)
)

// AsksUser reports a reply that ends in a question, as the chat reads one.
func AsksUser(reply string) bool {
	return askEnding.MatchString(strings.TrimSpace(reply))
}

// NotificationLine is the last line of what an orchestrator said, where its question is, as plain text.
// A long line keeps its last sentences.
func NotificationLine(reply string) string {
	lines := strings.Split(strings.TrimSpace(reply), "\n")
	line := strings.TrimSpace(lines[len(lines)-1])
	line = lineMarker.ReplaceAllString(line, "")
	line = markdownLink.ReplaceAllString(line, "$1")
	line = strings.NewReplacer("**", "", "__", "", "`", "").Replace(line)
	for utf8.RuneCountInString(line) > MaxTellCharacters {
		next := sentenceEnd.FindStringIndex(line)
		if len(next) == 0 || next[1] >= len(line) {
			return strings.TrimSpace(string([]rune(line)[:MaxTellCharacters])) + "…"
		}
		line = line[next[1]:]
	}
	return line
}
