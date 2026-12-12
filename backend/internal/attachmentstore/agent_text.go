package attachmentstore

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// AgentTextLimit is the most AO-generated text (PR feedback relayed to an
// agent) sent inline in one message. Longer text goes to a file the agent is
// asked to read.
const AgentTextLimit = 4000

// OverflowName is the attachment name FitAgentText writes for id, a
// caller-chosen token of letters, digits, '-' or '_'.
func OverflowName(id string) string { return "attachment-pr-updates-" + id + ".md" }

// FitAgentText returns text unchanged when it fits AgentTextLimit. Otherwise it
// writes text to the session's attachment name and returns a short message
// pointing the agent at that file, with the first line of each item so the
// agent knows what is there before opening it.
func (s *Store) FitAgentText(ctx context.Context, id domain.SessionID, workspacePath, name, text string, items []string) (string, error) {
	if len(text) <= AgentTextLimit {
		return text, nil
	}
	// The name is per batch, so an existing file already holds this text: a
	// batch is rendered once to validate it and again to send it.
	if exists, err := s.Exists(ctx, id, name); err != nil {
		return "", err
	} else if !exists {
		if err := s.Put(ctx, id, workspacePath, name, []byte(text)); err != nil {
			return "", err
		}
	}
	return overflowPointer(path.Join(WorkspaceDir, name), items), nil
}

// overflowPointer lists each item's first line, stopping before the limit with
// a count of the rest.
func overflowPointer(file string, items []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d updates are too long to send inline. Read %s for the full text:", len(items), file)
	for i, item := range items {
		first, _, _ := strings.Cut(strings.TrimSpace(item), "\n")
		line := "\n- " + first
		if b.Len()+len(line) > AgentTextLimit-64 {
			fmt.Fprintf(&b, "\n- and %d more in the file", len(items)-i)
			break
		}
		b.WriteString(line)
	}
	return b.String()
}
