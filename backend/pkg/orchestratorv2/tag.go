package orchestratorv2

import (
	"regexp"
	"strings"
)

// replyTag is a tag opening a reply, in any case, with any Markdown marks around it.
var replyTag = regexp.MustCompile("(?i)^[\\s\\v\\x{FEFF}\\p{Z}*_>#~`-]*(\\[(?:now|ask|digest|silent)\\])[*_~`]*")

// SplitTag separates the tag a reply opens with, or "", from its text.
func SplitTag(reply string) (tag, text string) {
	at := replyTag.FindStringSubmatchIndex(reply)
	if at == nil {
		return "", strings.TrimSpace(reply)
	}
	if link := strings.HasPrefix(reply[at[3]:], "("); link {
		return "", strings.TrimSpace(reply)
	}
	return strings.ToLower(reply[at[2]:at[3]]), strings.TrimSpace(reply[at[1]:])
}
