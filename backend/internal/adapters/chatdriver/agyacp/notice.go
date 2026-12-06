package agyacp

import (
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// agy's ACP server reports a turn it could not run by streaming a notice as
// reply text, "\n⚠ <message>\n", and then answering the prompt with end_turn.
// These are the notices that mean the agent did not finish the work.
const (
	noticeMark = "⚠ "
	// networkNotice is what agy streams after giving up on repeated network
	// failures.
	networkNotice = "There was a network issue connecting to the server, please try again."
	// executorNoticePrefix starts agy's notice for a model request that failed,
	// such as an HTTP error from the model API.
	executorNoticePrefix = "agent executor error: "
)

// trailingNoticeFailure fails a turn whose last assistant message ends on one
// of agy's failure notices. agy appends the notice to whatever the turn had
// already streamed, so it is matched as the message's last line, alone on that
// line, not as the whole message. A reply that only quotes the notice inside a
// sentence or after other text on the line stays a normal reply.
func trailingNoticeFailure(message string) error {
	message = strings.TrimRight(message, " \t\r\n")
	line := message
	if i := strings.LastIndexByte(message, '\n'); i >= 0 {
		line = message[i+1:]
	}
	notice, ok := strings.CutPrefix(line, noticeMark)
	if !ok {
		return nil
	}
	notice = strings.TrimSpace(notice)
	if notice != networkNotice && !strings.HasPrefix(notice, executorNoticePrefix) {
		return nil
	}
	return ports.NewChatProviderFailure(notice, "", nil)
}
