package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.TerminalMessageQueueReader = (*Plugin)(nil)

const claudeQueueTailWindow = 8 << 20

// QueuedTerminalMessages replays Claude Code's "queue-operation" records (verified against 2.1.358): enqueue adds a
// message, dequeue takes the oldest, remove takes the one with that text and popAll empties the queue.
func (p *Plugin) QueuedTerminalMessages(ctx context.Context, transcriptPath string) ([]ports.QueuedTerminalMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	path := strings.TrimSpace(transcriptPath)
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".jsonl" {
		return nil, nil
	}
	tail, err := hookutil.ReadJSONLTail(path, claudeQueueTailWindow)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return claudeQueue(tail), nil
}

func claudeQueue(records []byte) []ports.QueuedTerminalMessage {
	var queue []ports.QueuedTerminalMessage
	for line := range bytes.Lines(records) {
		if !bytes.Contains(line, []byte(`"queue-operation"`)) {
			continue
		}
		var record struct {
			Type      string `json:"type"`
			Operation string `json:"operation"`
			Timestamp string `json:"timestamp"`
			Content   string `json:"content"`
		}
		if json.Unmarshal(line, &record) != nil || record.Type != "queue-operation" {
			continue
		}
		switch record.Operation {
		case "enqueue":
			queue = append(queue, ports.QueuedTerminalMessage{ID: record.Timestamp, Text: record.Content})
		case "dequeue":
			if len(queue) > 0 {
				queue = queue[1:]
			}
		case "remove":
			if at := slices.IndexFunc(queue, func(m ports.QueuedTerminalMessage) bool { return m.Text == record.Content }); at >= 0 {
				queue = slices.Delete(queue, at, at+1)
			}
		case "popAll":
			queue = nil
		}
	}
	// Claude Code queues its own notes the same way, such as a background task that ended.
	return slices.DeleteFunc(queue, func(m ports.QueuedTerminalMessage) bool {
		text := strings.TrimSpace(m.Text)
		return text == "" || strings.HasPrefix(text, "<task-notification>")
	})
}
