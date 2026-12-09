package mcpserver

import (
	"context"
	"os"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// new_message lets a bot send one reply as several chat messages. It does
// nothing in the daemon: an agent's text ends at a tool call, so what it
// writes after the call is recorded as a new message, and the chat reads the
// call as "these two belong to one reply" and draws no row for it. The call
// also carries the message it ends: Claude often writes the text before a tool
// call as thinking, which the chat never shows, so the chat draws `message`
// whenever no reply text came before the call.
var newMessageTool = &mcp.Tool{
	Name:  "new_message",
	Title: "Start a new message",
	Description: "Ends the chat message you are writing, so what you write next reaches the user as a separate message. " +
		"Use it to send one reply as a few short messages, the way a person texts: call it between two messages, " +
		"never before the first or after the last. Write the message before it as your visible reply, not in your thinking, " +
		"and pass that same message, word for word, as `message`: the user never sees your thinking, so the chat shows " +
		"`message` when the reply text is missing. It shows nothing else to the user and does nothing else.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"message": map[string]any{"type": "string", "description": "The message this call ends, word for word."},
		},
		"required": []string{"message"},
	},
	Annotations: &mcp.ToolAnnotations{
		Title: "Start a new message", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false),
	},
}

// newMessageAnswer is what the agent reads back: a nudge to keep writing, since
// the call ended its message but not its turn.
const newMessageAnswer = "Message sent. Write the next message now, as your visible reply."

// messageSplitOffered reports whether this server runs for a bot's session,
// the only chat that draws replies as messages.
func messageSplitOffered() bool {
	return strings.TrimSpace(os.Getenv(sessionenv.EnvBotID)) != ""
}

func (s *server) addMessageTools() {
	if !messageSplitOffered() {
		return
	}
	s.mcp.AddTool(newMessageTool, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{mcpText(newMessageAnswer)}}, nil
	})
}
