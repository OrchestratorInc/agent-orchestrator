package cursoracp

import (
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// cursor-agent's ACP prompt handler (verified in cursor-agent 2026.12.15-99da7c2)
// catches runtime errors, streams "\n\nError: " + String(err) as an ordinary
// agent_message_chunk, and finishes the prompt with stopReason: end_turn.
// Both RetriableError (network resets, timeouts, resource_exhausted, etc.) and
// NonRetriableError (permanent server rejections, context-summarization or
// session-state failures) are Cursor's own error classes formatted this way.
var cursorErrorPrefixes = []string{
	"Error: RetriableError: ",
	"Error: NonRetriableError: ",
}

// trailingCursorError fails a turn whose last assistant message ends on one of
// Cursor's inline RetriableError or NonRetriableError lines. Cursor appends
// "\n\nError: <Kind>: <detail>" to whatever the turn had already streamed, so
// only the final non-empty line is matched, starting at column 0. A reply that
// quotes the error mid-sentence, indents it, wraps it in a closed code block,
// or continues after it stays a normal reply.
func trailingCursorError(message string) error {
	trimmed := strings.TrimRight(message, " \t\r\n")
	line := trimmed
	if i := strings.LastIndexByte(trimmed, '\n'); i >= 0 {
		line = trimmed[i+1:]
	}
	for _, prefix := range cursorErrorPrefixes {
		if rest, ok := strings.CutPrefix(line, prefix); ok && strings.TrimSpace(rest) != "" {
			detail := strings.TrimPrefix(line, "Error: ")
			return ports.NewChatProviderFailure(detail, "", nil)
		}
	}
	return nil
}
