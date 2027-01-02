package domain

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

var userAttachmentSuffix = regexp.MustCompile(`(?:\n\n|^)(?:Attached files \(read these files in the workspace(?: for context)?\)|Attached images \(read these files in the workspace for visual context\)):\n((?:- [^\n]+(?:\n|$))+)$`)
var userStagedAttachmentPath = regexp.MustCompile(`^\.ao/attachments/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*$`)

const userAttachmentBlocksPerMessage = 2

// The bot-settings envelope an earlier build appended to a user's message to a
// bot. Nothing writes it any more; messages stored by that build (the
// 2026-12-04 nightly) still end with it, so readers keep dropping it.
const (
	turnContextOpen  = "<ao-bot-context>"
	turnContextClose = "</ao-bot-context>"
)

// withoutTurnContext drops that legacy envelope from the end of a user's
// message, like the desktop humanVisibleText rule. Read-only: remove it once
// no supported build can have stored one.
func withoutTurnContext(text string) string {
	if !strings.HasSuffix(text, turnContextClose) {
		return text
	}
	if index := strings.LastIndex(text, "\n\n"+turnContextOpen+"\n"); index >= 0 {
		return text[:index]
	}
	return text
}

// ValidAttachmentDisplayName mirrors stagedReference in messageAttachments.ts.
// An unsuitable label must not prevent the generated path from being used.
func ValidAttachmentDisplayName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\") &&
		strings.IndexFunc(name, unicode.IsControl) < 0 &&
		strings.TrimFunc(name, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }) != ""
}

// Hide only references the renderer turns into attachment tiles.
func userStagedReference(line string) bool {
	path, label, named := strings.Cut(line, " (name ")
	if !userStagedAttachmentPath.MatchString(path) {
		return false
	}
	if !named {
		return true
	}
	encoded, closed := strings.CutSuffix(label, ")")
	var name string
	return closed && json.Unmarshal([]byte(encoded), &name) == nil && ValidAttachmentDisplayName(name)
}

// UserVisibleText is the part of a user's message the chat shows as their own:
// without the legacy bot-settings envelope, the worker reports AO folded in, and
// the block of AO-staged attachment paths, as the desktop's humanVisibleText and
// stagedAttachmentParts read it.
func UserVisibleText(text string) string {
	text = withoutTurnContext(text)
	if strings.HasSuffix(text, "</ao-worker-reports>") {
		if index := strings.LastIndex(text, "\n\n<ao-worker-reports>\n"); index >= 0 {
			text = text[:index]
		}
	}
	if !strings.Contains(text, "Attached ") {
		return text
	}
	// A new chat's first message can end in two blocks: the composer's staged
	// images, then the files sent with the spawn.
	for block := 0; block < userAttachmentBlocksPerMessage; block++ {
		match := userAttachmentSuffix.FindStringSubmatchIndex(text)
		if match == nil {
			return text
		}
		for _, line := range strings.Split(strings.TrimRight(text[match[2]:match[3]], "\n"), "\n") {
			if !userStagedReference(strings.TrimPrefix(line, "- ")) {
				return text
			}
		}
		text = text[:match[0]]
	}
	return text
}
