package domain

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// askClosers may follow a question mark that still ends its question.
const askClosers = `[*_)\]"'”’` + "`" + `」』）】》〉»›]*`

var (
	askEnding    = regexp.MustCompile(`[?？]` + askClosers + `$`)
	markdownLink = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)
	lineMarker   = regexp.MustCompile(`^(?:#{1,6}|[-*+>]|\d+[.)])\s+`)
	lineStart    = regexp.MustCompile("^(?:#{1,6}\\s|[-*+>]\\s|\\d+[.)]\\s|\\||```)")
	anyQuestion  = regexp.MustCompile(`？|\?` + askClosers + `(?:\s|$)`)
	sentenceEnd  = regexp.MustCompile(`[.!?](?:[*_)\]"'”’]*)\s+`)
)

// AsksUser reports a reply that ends in a question, as the chat reads one.
func AsksUser(reply string) bool {
	return askEnding.MatchString(strings.TrimSpace(markdownLink.ReplaceAllString(reply, "$1")))
}

// MentionsQuestion reports a reply with a question anywhere in it.
func MentionsQuestion(reply string) bool {
	return anyQuestion.MatchString(markdownLink.ReplaceAllString(reply, "$1"))
}

// NotificationLine is the last paragraph or list item of what an orchestrator said, where its question is, as plain
// text on one line. A long one keeps its last sentences.
func NotificationLine(reply string) string {
	lines := strings.Split(strings.TrimSpace(reply), "\n")
	first := len(lines) - 1
	for first > 0 && !lineStart.MatchString(strings.TrimSpace(lines[first])) {
		before := strings.TrimSpace(lines[first-1])
		indented := strings.TrimLeft(lines[first], " \t") != lines[first]
		if before == "" || (lineStart.MatchString(before) && !indented) {
			break
		}
		first--
	}
	line := strings.Join(strings.Fields(strings.Join(lines[first:], " ")), " ")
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
