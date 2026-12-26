package cursoracp

import (
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// cursor-agent streams caught runtime errors as one "\n\nError: ..." chunk before end_turn.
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

// Matches the leading "\n\n" chunk boundary so quoted error lines in replies do not match.
func cursorChunkError(chunk string) error {
	for _, prefix := range cursorErrorChunkPrefixes {
		if rest, ok := strings.CutPrefix(chunk, prefix); ok && strings.TrimSpace(rest) != "" {
			detail := strings.TrimSpace(strings.TrimPrefix(chunk, "\n\nError: "))
			return ports.NewChatProviderFailure(detail, "", nil)
		}
	}
	return nil
}

// Cursor's finally block emits a synthetic watch-* status card after an error chunk.
func isCursorWatchToolCall(tc acpsdk.SessionUpdateToolCall) bool {
	if !strings.HasPrefix(string(tc.ToolCallId), "watch-") || tc.Kind != acpsdk.ToolKindOther {
		return false
	}
	return strings.HasPrefix(tc.Title, "Watching: ") ||
		(strings.HasPrefix(tc.Title, "Watching ") && strings.HasSuffix(tc.Title, " shells"))
}
