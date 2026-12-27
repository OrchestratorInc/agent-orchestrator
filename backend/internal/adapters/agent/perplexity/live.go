package perplexity

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const maxTranscriptTail = 1 << 20

var _ ports.NativeSessionObserver = (*Plugin)(nil)

type liveTerminal struct {
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd"`
	Pane      string `json:"pane"`
	Status    string `json:"status"`
	UpdatedAt int64  `json:"updatedAt"`
}

// ObserveNativeSessions reads the status Perplexity keeps for each open terminal, because it has no hooks.
func (*Plugin) ObserveNativeSessions(ctx context.Context, _ string) ([]ports.NativeSessionSnapshot, bool, error) {
	files, err := runtimeFiles(nil, "sessions", "*.json")
	if err != nil {
		return nil, false, err
	}
	type observed struct {
		terminal   liveTerminal
		transcript string
	}
	var found []observed
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		data, err := os.ReadFile(file) //nolint:gosec // Perplexity's own state file
		if err != nil {
			continue
		}
		var terminal liveTerminal
		if json.Unmarshal(data, &terminal) != nil || !strings.HasPrefix(terminal.Pane, "custom:"+panePrefix) || !sessionIDPattern.MatchString(terminal.SessionID) {
			continue
		}
		transcript := filepath.Join(filepath.Dir(filepath.Dir(file)), "transcripts", terminal.SessionID+".jsonl")
		found = append(found, observed{terminal: terminal, transcript: transcript})
	}
	// A killed terminal leaves its file behind, so only the newest report of a session counts.
	slices.SortFunc(found, func(a, b observed) int { return cmp.Compare(b.terminal.UpdatedAt, a.terminal.UpdatedAt) })
	snapshots := make([]ports.NativeSessionSnapshot, 0, len(found))
	seen := map[string]bool{}
	for _, item := range found {
		terminal := item.terminal
		if seen[terminal.SessionID] {
			continue
		}
		seen[terminal.SessionID] = true
		// "waiting" is left out: the screen detector reports what the session is blocked on.
		if !slices.Contains([]string{"working", "idle", "ready"}, terminal.Status) {
			continue
		}
		sessionID, launchID := paneOwner(terminal.Pane)
		snapshots = append(snapshots, ports.NativeSessionSnapshot{
			SessionID:      sessionID,
			LaunchID:       launchID,
			WorkspacePath:  terminal.Cwd,
			AgentSessionID: terminal.SessionID,
			TranscriptPath: item.transcript,
			Working:        terminal.Status == "working",
			Messages:       readMessages(item.transcript),
		})
	}
	return snapshots, true, nil
}

func readMessages(path string) []ports.NativeMessage {
	entries := readTranscript(path)
	if len(entries) == 0 {
		return nil
	}
	messages := make([]ports.NativeMessage, 0, len(entries))
	for _, entry := range entries {
		messages = append(messages, ports.NativeMessage{Assistant: entry.Assistant, Text: entry.Text, At: entry.At})
	}
	return messages
}

type transcriptEntry struct {
	ID        string
	Assistant bool
	Text      string
	At        time.Time
}

func readTranscript(path string) []transcriptEntry {
	file, err := os.Open(path) //nolint:gosec // built from a validated session id
	if err != nil {
		return nil
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return nil
	}
	data, err := io.ReadAll(io.NewSectionReader(file, max(info.Size()-maxTranscriptTail, 0), maxTranscriptTail))
	if err != nil {
		return nil
	}
	var entries []transcriptEntry
	seen := map[string]int{}
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		if !bytes.Contains(line, []byte(`"user_message"`)) && !bytes.Contains(line, []byte(`"answer_markdown"`)) {
			continue
		}
		var record struct {
			At   time.Time `json:"ts"`
			Item struct {
				ID        string    `json:"id"`
				Kind      string    `json:"kind"`
				Text      string    `json:"text"`
				Markdown  string    `json:"markdown"`
				CreatedAt time.Time `json:"created_at"`
			} `json:"item"`
		}
		if json.Unmarshal(line, &record) != nil || record.At.IsZero() {
			continue
		}
		item := record.Item
		entry := transcriptEntry{ID: item.ID, At: record.At}
		switch item.Kind {
		case "user_message":
			entry.Text = strings.TrimSpace(strings.TrimPrefix(item.Text, "/"+instructionsSkill+" "))
			// Perplexity rewrites old prompts when a session resumes; only the creation time stays the same.
			if !item.CreatedAt.IsZero() {
				entry.At = item.CreatedAt
			}
		case "answer_markdown":
			entry.Assistant, entry.Text = true, item.Markdown
		}
		if entry.Text == "" {
			continue
		}
		if at, logged := seen[item.ID]; logged {
			// An answer can be logged while it is still growing.
			if entry.Assistant {
				entries[at].Text = entry.Text
			}
			continue
		}
		seen[item.ID] = len(entries)
		entries = append(entries, entry)
	}
	return entries
}
