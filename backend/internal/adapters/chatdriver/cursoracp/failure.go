package cursoracp

import (
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// cursor-agent's ACP prompt handler (verified in cursor-agent 2026.12.15-99da7c2,
// 6661.index.js) catches runtime errors, streams "\n\nError: " + String(err) as
// one agent_message_chunk notification, runs its background-work finally block
// (which can emit a synthetic "Watching: ..." tool call if a watched shell is
// still running), and finishes the prompt with stopReason: end_turn.
// Both RetriableError (network resets, timeouts, resource_exhausted, etc.) and
// NonRetriableError (permanent server rejections, context-summarization or
// session-state failures, including multiline messages) are formatted this way.
var cursorErrorChunkPrefixes = []string{
	"\n\nError: RetriableError: ",
	"\n\nError: NonRetriableError: ",
}

func cursorFinalChunkFailure() *acpdriver.FinalChunkFailure {
	return &acpdriver.FinalChunkFailure{
		Match:          cursorChunkError,
		IgnoreToolCall: isCursorWatchToolCall,
	}
}

// cursorChunkError fails a turn whose final top-level agent_message_chunk is
// Cursor's single-notification "\n\nError: <Kind>: <detail>" runtime notice.
// Matching the notification boundary preserves multiline error details while
// preventing streamed assistant replies that quote an unindented error line
// from tripping failure.
func cursorChunkError(chunk string) error {
	for _, prefix := range cursorErrorChunkPrefixes {
		if rest, ok := strings.CutPrefix(chunk, prefix); ok && strings.TrimSpace(rest) != "" {
			detail := strings.TrimSpace(strings.TrimPrefix(chunk, "\n\nError: "))
			return ports.NewChatProviderFailure(detail, "", nil)
		}
	}
	return nil
}

// isCursorWatchToolCall identifies Cursor's synthetic watched-shell status card
// emitted by watchToolCalls() in handlePrompt's finally block (toolCallId
// "watch-<uuid>", kind "other", title "Watching: <reason>" or "Watching N shells").
// Preserving the pending error chunk across this status card ensures a runtime
// error is not erased if the watch finishes without a follow-up assistant turn.
func isCursorWatchToolCall(tc acpsdk.SessionUpdateToolCall) bool {
	if !strings.HasPrefix(string(tc.ToolCallId), "watch-") || tc.Kind != acpsdk.ToolKindOther {
		return false
	}
	return strings.HasPrefix(tc.Title, "Watching: ") ||
		(strings.HasPrefix(tc.Title, "Watching ") && strings.HasSuffix(tc.Title, " shells"))
}
