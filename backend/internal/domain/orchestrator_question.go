package domain

import (
	"cmp"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// askClosers may follow a question mark that still ends its question.
const askClosers = `[*_)\]"'”’` + "`" + `」』）】》〉»›]*`

var (
	markdownLink = regexp.MustCompile(`!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)`)
	starEmphasis = regexp.MustCompile(`(^|[^\w*])\*([^*\s](?:[^*]*[^*\s])?)\*([^\w*]|$)`)
	lowEmphasis  = regexp.MustCompile(`(^|\W)_([^_\s](?:[^_]*[^_\s])?)_(\W|$)`)
	lineMarker   = regexp.MustCompile(`^(?:#{1,6}|[-*+>]|\d+[.)])\s+`)
	listItem     = regexp.MustCompile(`^(?:[-*+]|\d+[.)])\s+`)
	listIntro    = regexp.MustCompile(`[:：][*_]*$`)
	lineStart    = regexp.MustCompile("^(?:#{1,6}\\s|[-*+>]\\s|\\d+[.)]\\s|\\||```)")
	anyQuestion  = regexp.MustCompile(`？|\?` + askClosers + `(?:[”’」』）】》〉»›]|\s|$)`)
	sentenceEnd  = regexp.MustCompile(`[.!?](?:[*_)\]"'”’]*)\s+`)
)

// MentionsQuestion reports a reply with a question anywhere in it.
func MentionsQuestion(reply string) bool {
	return anyQuestion.MatchString(markdownLink.ReplaceAllString(reply, "$1"))
}

// NotificationLine is the last paragraph or list item of what an orchestrator said, where its question is, as plain
// text on one line. A list item keeps the line that introduces its list. A long one keeps its last sentences.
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
	line = cmp.Or(introducedList(lines[:first], line), plainLine(line))
	for utf8.RuneCountInString(line) > MaxTellCharacters {
		next := sentenceEnd.FindStringIndex(line)
		if len(next) == 0 || next[1] >= len(line) {
			return strings.TrimSpace(string([]rune(line)[:MaxTellCharacters])) + "…"
		}
		line = line[next[1]:]
	}
	return line
}

// PlainText is Markdown as plain text on one line, as a notification shows it.
func PlainText(text string) string {
	var lines []string
	for _, line := range strings.Split(text, "\n") {
		if line = strings.TrimSpace(line); !strings.HasPrefix(line, "```") {
			lines = append(lines, plainLine(line))
		}
	}
	return strings.Join(strings.Fields(strings.Join(lines, " ")), " ")
}

func plainLine(line string) string {
	parts := strings.Split(markdownLink.ReplaceAllString(lineMarker.ReplaceAllString(line, ""), "$1"), "`")
	for i, part := range parts {
		if i%2 == 0 || i == len(parts)-1 {
			part = strings.NewReplacer("**", "", "__", "").Replace(part)
			parts[i] = lowEmphasis.ReplaceAllString(starEmphasis.ReplaceAllString(part, "$1$2$3"), "$1$2$3")
		}
	}
	return strings.Join(parts, "")
}

// introducedList is the list that last ends, on one line after the line that introduces it, or "" when last is not a
// list item or nothing introduces it. A list too long to show leaves out the items before last.
func introducedList(before []string, last string) string {
	if !listItem.MatchString(last) {
		return ""
	}
	items := []string{listItem.ReplaceAllString(last, "")}
	wrapped := ""
	for i := len(before) - 1; i >= 0; i-- {
		raw := before[i]
		line := strings.TrimSpace(raw)
		switch {
		case line == "":
		case listItem.MatchString(line):
			items = append(items, strings.TrimSpace(listItem.ReplaceAllString(line, "")+" "+wrapped))
			wrapped = ""
		case listIntro.MatchString(line) && wrapped == "":
			slices.Reverse(items)
			intro, end := plainLine(line), plainLine(last)
			for _, list := range []string{plainLine(strings.Join(items, "; ")), "…; " + end} {
				if full := intro + " " + list; utf8.RuneCountInString(full) <= MaxTellCharacters {
					return full
				}
			}
			return ""
		case strings.TrimLeft(raw, " \t") != raw:
			wrapped = strings.TrimSpace(line + " " + wrapped)
		default:
			return ""
		}
	}
	return ""
}
