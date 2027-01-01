package orchestratorv2

import (
	"regexp"
	"slices"
	"strings"
)

// replyTag is a tag opening a reply, in any case, with any Markdown marks around it.
var replyTag = regexp.MustCompile("(?i)^[\\s\\v\\x{FEFF}\\p{Z}*_>#~`-]*(\\[(?:now|ask|digest|silent)\\])[*_~`]*")

// SplitReplyTag separates the tag a reply opens with, or "", from its text.
func SplitReplyTag(reply string) (tag, text string) {
	at := replyTag.FindStringSubmatchIndex(reply)
	if at == nil {
		return "", strings.TrimSpace(reply)
	}
	if link := strings.HasPrefix(reply[at[3]:], "("); link {
		return "", strings.TrimSpace(reply)
	}
	return strings.ToLower(reply[at[2]:at[3]]), strings.TrimSpace(reply[at[1]:])
}

var (
	sentence = regexp.MustCompile(`[^.?!\n]+[.?!]*`)
	// Emphasis is Markdown marks at the edge of a word; one inside a word, as in user_id, belongs to it.
	emphasisOpen  = regexp.MustCompile("(^|[^\\p{L}\\p{N}*_`])[*_`]+")
	emphasisClose = regexp.MustCompile("[*_`]+([^\\p{L}\\p{N}]|$)")
)

func sentences(text string) []string {
	var out []string
	text = emphasisClose.ReplaceAllString(emphasisOpen.ReplaceAllString(strings.ToLower(text), "$1"), "$1")
	for _, s := range sentence.FindAllString(text, -1) {
		if s = strings.Join(strings.Fields(s), " "); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// RepeatsCard reports whether every sentence of text is on an open question card as written.
func RepeatsCard(text, card string) bool {
	if text == "" || card == "" {
		return false
	}
	known := sentences(card)
	return !slices.ContainsFunc(sentences(text), func(s string) bool { return !slices.Contains(known, s) })
}
