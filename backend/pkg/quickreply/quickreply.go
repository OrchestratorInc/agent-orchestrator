// Package quickreply is the suggest_replies tool Orchestrator's "ao" tool
// server offers an Orchestrator V2 orchestrator, on this computer and on AO
// Cloud: its arguments, their limits, and what the agent gets back. The chat
// shows the replies under the orchestrator's message; picking one sends its
// text as the user's own message.
package quickreply

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

// ToolName is the tool's name, and the limits are what one call may offer.
const (
	ToolName      = "suggest_replies"
	MinReplies    = 2
	MaxReplies    = 4
	MaxLabelRunes = 60
	MaxTextRunes  = 200
)

// ActivityKind is the kind of the chat.activity event AO Cloud records the
// replies as, for the turn that offered them.
const ActivityKind = "quick_replies"

// Description is the tool's description.
const Description = "Offers the user 2 to 4 one-click replies under your message, for a question your work is not waiting on: a yes/no offer or a choice of next step. " +
	"Returns at once: it does not pause you or notify the user. " +
	"Call it last, right before you write the reply that asks the question, and never after that reply. " +
	"Put the reply you recommend first. Never use it for a decision you cannot go on without (ask the user with a question card), or for an open-ended or subjective question (ask in plain text only)."

// AskUserNote ends the ask_user tool's description where this tool is offered too.
const AskUserNote = " That is for a decision you cannot go on without: for a question that can wait, use suggest_replies when it has 2 to 4 concrete answers, and plain text otherwise."

// ResultText is what the tool tells the agent.
const ResultText = "The replies will show under your message when this turn ends. Now write that message, with the question in it and without listing the replies, and end your turn. " +
	"A pick arrives as the user's next message; they may also write something else or not answer."

// CallSummaries are the summaries the coding agents record a call of the tool under.
var CallSummaries = []string{
	ToolName, "mcp__ao__" + ToolName, "Called ao/" + ToolName, "Run mcp_ao_" + ToolName,
	"ao: " + ToolName, "ao/" + ToolName, "ao." + ToolName, "ao_" + ToolName, "ao__" + ToolName,
}

// IsCall reports whether an mcp_tool activity's summary is a call of the tool,
// not a step that only mentions it.
func IsCall(summary string) bool {
	return slices.Contains(CallSummaries, strings.TrimSpace(summary))
}

// Reply is one suggestion: the words on the button, and the message it sends.
type Reply struct {
	Label       string `json:"label"`
	Text        string `json:"text"`
	Recommended bool   `json:"recommended,omitempty"`
}

// Request is the tool's arguments.
type Request struct {
	Replies []Reply `json:"replies"`
}

// InputSchema is the tool's argument schema.
func InputSchema() map[string]any {
	reply := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"label":       map[string]any{"type": "string", "maxLength": MaxLabelRunes, "description": "The button's words, two to five, such as \"Merge it\"."},
			"text":        map[string]any{"type": "string", "maxLength": MaxTextRunes, "description": "The message it sends you as the user's own words. It says what the button says, clear on its own, such as \"Yes, merge the date filter PR.\""},
			"recommended": map[string]any{"type": "boolean", "description": "Marks the one reply you recommend."},
		},
		"required": []string{"label", "text"},
	}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"replies": map[string]any{"type": "array", "minItems": MinReplies, "maxItems": MaxReplies, "items": reply, "description": "The replies, the recommended one first."},
		},
		"required": []string{"replies"},
	}
}

// Validate cleans the replies up as the chat shows them: trimmed, without
// repeats, one recommended at most and first, and MaxReplies at most. It
// refuses a call with fewer than MinReplies left or a message too long to send.
func Validate(replies []Reply) ([]Reply, error) {
	out := make([]Reply, 0, min(len(replies), MaxReplies))
	seen := map[string]bool{}
	recommended := -1
	for index, reply := range replies {
		label := strings.Join(strings.Fields(reply.Label), " ")
		text := strings.TrimSpace(reply.Text)
		if label == "" {
			return nil, fmt.Errorf("reply %d has no label", index+1)
		}
		if text == "" {
			text = label
		}
		if utf8.RuneCountInString(text) > MaxTextRunes {
			return nil, fmt.Errorf("reply %d has a text over %d characters", index+1, MaxTextRunes)
		}
		if strings.HasPrefix(text, "/") {
			return nil, fmt.Errorf("reply %d has a text that starts with /, which would run as a command", index+1)
		}
		if runes := []rune(label); len(runes) > MaxLabelRunes {
			label = strings.TrimSpace(string(runes[:MaxLabelRunes-1])) + "…"
		}
		key := strings.ToLower(label)
		if seen[key] {
			continue
		}
		seen[key] = true
		if reply.Recommended && recommended < 0 {
			recommended = len(out)
		}
		out = append(out, Reply{Label: label, Text: text})
	}
	if len(out) < MinReplies {
		return nil, errors.New("offer 2 to 4 different replies")
	}
	if recommended >= 0 {
		first := out[recommended]
		first.Recommended = true
		out = slices.Insert(slices.Delete(out, recommended, recommended+1), 0, first)
	}
	return out[:min(len(out), MaxReplies)], nil
}
