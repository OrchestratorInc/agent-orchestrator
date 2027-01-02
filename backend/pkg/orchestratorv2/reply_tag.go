package orchestratorv2

import (
	"regexp"
	"slices"
	"strings"
)

const (
	openingMarks = "^[\\s\\v\\x{FEFF}\\p{Z}*_>#~`-]*"
	closingMarks = "[*_~`]*"
)

var (
	// replyTag is a tag opening a reply, in any case, with any Markdown marks around it. It takes misspellings of the
	// hidden tags that are no real word, such as [silit]; packages/shared/chat/wake-tags.ts reads the same ones.
	replyTag = regexp.MustCompile("(?i)" + openingMarks + "(\\[(?:now|ask|dig[a-z]{0,2}st|sil[a-z]{1,4}t)\\])" + closingMarks)
	// openingWord is any bracketed word opening a reply.
	openingWord = regexp.MustCompile(openingMarks + "\\[([A-Za-z]+)\\]" + closingMarks)
)

// SplitReplyTag separates the tag a reply opens with, or "", from its text.
func SplitReplyTag(reply string) (tag, text string) {
	at := replyTag.FindStringSubmatchIndex(reply)
	if at == nil {
		return "", strings.TrimSpace(reply)
	}
	if link := strings.HasPrefix(reply[at[3]:], "("); link {
		return "", strings.TrimSpace(reply)
	}
	tag = strings.ToLower(reply[at[2]:at[3]])
	switch {
	case strings.HasPrefix(tag, "[sil"):
		tag = SilentTag
	case strings.HasPrefix(tag, "[dig"):
		tag = DigestMarker
	}
	return tag, strings.TrimSpace(reply[at[1]:])
}

// CorrectWakeReply reads a misspelled tag in the reply to an automatic wake: a bracketed word alone says nothing, and
// one close to a tag is taken off text that then shows now. Any other word is part of what the reply says.
func CorrectWakeReply(reply string) string {
	if tag, _ := SplitReplyTag(reply); tag != "" {
		return reply
	}
	at := openingWord.FindStringSubmatchIndex(reply)
	if at == nil {
		return reply
	}
	if link := strings.HasPrefix(reply[at[3]+1:], "("); link {
		return reply
	}
	word, text := strings.ToLower(reply[at[2]:at[3]]), strings.TrimSpace(reply[at[1]:])
	switch {
	case text == "":
		return "…"
	case misspells(word, "ask", 1):
		return AskTag + " " + text
	case misspells(word, "now", 1), misspells(word, "digest", 2), misspells(word, "silent", 2):
		return NowTag + " " + text
	}
	return reply
}

// misspells reports a word with tag's first letter that is at most limit edits from it; swapped neighbors are one edit.
func misspells(word, tag string, limit int) bool {
	if word[0] != tag[0] {
		return false
	}
	edits := make([][]int, len(word)+1)
	for i := range edits {
		edits[i] = make([]int, len(tag)+1)
		for j := range edits[i] {
			if i == 0 || j == 0 {
				edits[i][j] = i + j
				continue
			}
			changed := 1
			if word[i-1] == tag[j-1] {
				changed = 0
			}
			edits[i][j] = min(edits[i-1][j]+1, edits[i][j-1]+1, edits[i-1][j-1]+changed)
			if i > 1 && j > 1 && word[i-1] == tag[j-2] && word[i-2] == tag[j-1] {
				edits[i][j] = min(edits[i][j], edits[i-2][j-2]+1)
			}
		}
	}
	return edits[len(word)][len(tag)] <= limit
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
