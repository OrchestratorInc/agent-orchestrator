package orchestratorv2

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

// MaxTellCharacters sets the ordinary opening-reply text limit.
const MaxTellCharacters = 240

// listOrHeading matches the marker that opens a Markdown heading or list line.
var listOrHeading = regexp.MustCompile(`^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+`)

// splitLead separates the heading and list lines a message opens with from its first line of prose, which makes
// the better headline. A message with no prose keeps its first line, without the marker.
func splitLead(message string) (lead, body string) {
	for at := 0; at < len(message); {
		line, _, _ := strings.Cut(message[at:], "\n")
		if strings.TrimSpace(line) != "" && !listOrHeading.MatchString(line) {
			return strings.TrimSpace(message[:at]), message[at:]
		}
		at += len(line) + 1
	}
	return "", message[len(listOrHeading.FindString(message)):]
}

// SplitTell keeps the first two sentences, up to MaxTellCharacters, as the tell and returns the rest as detail.
// Headings and list items the message opens with go to the detail. A Markdown link counts as its text and is
// never cut, so it still draws as a link.
func SplitTell(message string) (string, string) {
	lead, message := splitLead(strings.TrimSpace(message))
	message = strings.TrimSpace(message)
	links := markdownLink.FindAllStringSubmatchIndex(message, -1)
	// linkOver is the link that byte at is inside, or that starts there.
	linkOver := func(at int) []int {
		for _, link := range links {
			if link[0] <= at && at < link[1] {
				return link
			}
		}
		return nil
	}
	cut := len(message)
	sentences := 0
	for i, r := range message {
		if linkOver(i) != nil {
			continue
		}
		if r == '\n' && i > 0 {
			cut = i
			break
		}
		if r == '.' || r == '!' || r == '?' {
			next := i + utf8.RuneLen(r)
			if next >= len(message) || message[next] == ' ' || message[next] == '\n' {
				sentences++
				if sentences == 2 {
					cut = next
					break
				}
			}
		}
	}
	truncated := false
	for at, shown := 0, 0; at < cut; {
		var size int
		width := 1
		if link := linkOver(at); link != nil {
			size, width = link[1]-at, utf8.RuneCountInString(message[link[2]:link[3]])
		} else {
			_, size = utf8.DecodeRuneInString(message[at:])
		}
		// A link too long to fit that opens the message is kept whole.
		if shown+width > MaxTellCharacters && at > 0 {
			cut, truncated = at, true
			break
		}
		at, shown = at+size, shown+width
	}
	if truncated {
		if i := strings.LastIndex(message[:cut], " "); i > MaxTellCharacters/2 {
			if link := linkOver(i); link != nil {
				i = link[0]
			}
			// A link that opens the message stays in the tell.
			if i > 0 {
				cut = i
			}
		}
	}
	tell := strings.TrimSpace(message[:cut])
	rest := strings.TrimSpace(lead + "\n\n" + strings.TrimSpace(message[cut:]))
	if truncated {
		tell += "…"
	}
	return tell, rest
}
