package chat

import (
	"crypto/sha256"
	"encoding/json"
	"regexp"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

var findAttachmentSuffix = regexp.MustCompile(`(?:\n\n|^)(?:Attached files \(read these files in the workspace(?: for context)?\)|Attached images \(read these files in the workspace for visual context\)):\n((?:- [^\n]+(?:\n|$))+)$`)

const findReferenceBlocksPerMessage = 2

var findStagedPath = regexp.MustCompile(`^\.ao/attachments/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*$`)
var findInlineImage = regexp.MustCompile(`\.ao/attachments/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*\.(?i:png|jpe?g|gif|webp|bmp)`)

const maxFindBlockCacheBytes = 16 << 20

// findBlockCache keeps parsed settled messages, so a re-search of a long
// transcript does not run Markdown over all of it again. Blocks depend only on
// the text, so its hash is the key. Cached slices are shared and read-only.
var findBlockCache = struct {
	sync.Mutex
	blocks map[[sha256.Size]byte][]string
	bytes  int
}{blocks: map[[sha256.Size]byte][]string{}}

// remoteControlNoticeOnly reports a reply that is only the Remote Control
// notices claude-agent-acp 0.118.0 wrote on each wake (#11676). The chat hides
// those replies, so find skips them. Keep in step with isRemoteControlNoticeOnly
// in frontend/src/renderer/lib/remote-control-notice.ts.
func remoteControlNoticeOnly(text string) bool {
	if !strings.Contains(text, "Remote Control") {
		return false
	}
	notices, inNotice := 0, false
	for _, line := range strings.Split(text, "\n") {
		switch {
		case strings.TrimSpace(line) == "":
			inNotice = false
		case strings.HasPrefix(line, "> **Remote Control connected:** "),
			strings.HasPrefix(line, "> **Could not start Remote Control:** "):
			notices++
			inNotice = true
		case !inNotice || !strings.HasPrefix(line, ">"):
			return false
		}
	}
	return notices > 0
}

func findMessageBlocks(message domain.ConversationMessage) []string {
	if message.Role == domain.MessageRoleAssistant && remoteControlNoticeOnly(message.Text) {
		return nil
	}
	source := findMessageText(message)
	var parse func(string) []string
	switch message.Role {
	case domain.MessageRoleAssistant:
		parse = func(source string) []string { return FindBlocks(source, true) }
	case domain.MessageRoleUser:
		parse = FindUserBlocks
	default:
		return FindBlocks(source, false)
	}
	if message.Streaming {
		return parse(source)
	}
	// The same text splits differently as a reply and as a person's message.
	key := sha256.Sum256([]byte(string(message.Role) + "\x00" + source))
	findBlockCache.Lock()
	blocks, ok := findBlockCache.blocks[key]
	findBlockCache.Unlock()
	if ok {
		return blocks
	}
	blocks = parse(source)
	size := 0
	for _, block := range blocks {
		size += len(block)
	}
	if size <= maxFindBlockCacheBytes {
		findBlockCache.Lock()
		if findBlockCache.bytes+size > maxFindBlockCacheBytes {
			findBlockCache.blocks, findBlockCache.bytes = map[[sha256.Size]byte][]string{}, 0
		}
		if _, exists := findBlockCache.blocks[key]; !exists {
			findBlockCache.blocks[key] = blocks
			findBlockCache.bytes += size
		}
		findBlockCache.Unlock()
	}
	return blocks
}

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

// Hide only references the renderer turns into attachment tiles.
func findStagedReference(line string) bool {
	path, label, named := strings.Cut(line, " (name ")
	if !findStagedPath.MatchString(path) {
		return false
	}
	if !named {
		return true
	}
	encoded, closed := strings.CutSuffix(label, ")")
	var name string
	return closed && json.Unmarshal([]byte(encoded), &name) == nil && attachmentstore.ValidDisplayName(name)
}

func findMessageText(message domain.ConversationMessage) string {
	source := message.Text
	if message.Role != domain.MessageRoleUser {
		return source
	}
	source = withoutTurnContext(source)
	if strings.HasSuffix(source, "</ao-worker-reports>") {
		if index := strings.LastIndex(source, "\n\n<ao-worker-reports>\n"); index >= 0 {
			source = source[:index]
		}
	}
	for block := 0; block < findReferenceBlocksPerMessage; block++ {
		match := findAttachmentSuffix.FindStringSubmatchIndex(source)
		if match == nil {
			break
		}
		valid := true
		for _, line := range strings.Split(strings.TrimRight(source[match[2]:match[3]], "\n"), "\n") {
			if !findStagedReference(strings.TrimPrefix(line, "- ")) {
				valid = false
				break
			}
		}
		if !valid {
			break
		}
		source = source[:match[0]]
	}
	// Inline image paths are removed per block by FindUserBlocks, which knows
	// which ones the bubble draws as image chips and which it shows as code.
	return source
}

// stripInlineImages removes staged image paths the bubble draws as image chips.
// A path that overlaps a [start, end) range in literal is shown as written (in
// a code span or a link label), so it stays.
func stripInlineImages(source string, literal [][2]int) string {
	var visible strings.Builder
	from := 0
	for _, match := range findInlineImage.FindAllStringIndex(source, -1) {
		if match[0] > 0 && source[match[0]-1] == '/' {
			continue
		}
		if match[1] < len(source) {
			next := source[match[1]]
			if next >= 'a' && next <= 'z' || next >= 'A' && next <= 'Z' || next >= '0' && next <= '9' || next == '_' || next == '-' {
				continue
			}
		}
		shown := false
		for _, span := range literal {
			if match[0] < span[1] && span[0] < match[1] {
				shown = true
				break
			}
		}
		if shown {
			continue
		}
		visible.WriteString(source[from:match[0]])
		from = match[1]
	}
	if from == 0 {
		return source
	}
	visible.WriteString(source[from:])
	return visible.String()
}
