package openinterpreteracp

import (
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/nativeconfig"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	recordTail      = 256 << 10
	recordFlushWait = time.Second
	maxErrorRunes   = 400
)

// nativeHomes are the Open Interpreter folders this driver's sessions launched with.
type nativeHomes struct {
	mu      sync.Mutex
	dirs    []string
	settled map[string]string
}

func (h *nativeHomes) add(env map[string]string) {
	dir, err := nativeconfig.Resolve(env, "INTERPRETER_HOME", ".openinterpreter")
	if err != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !slices.Contains(h.dirs, dir) {
		h.dirs = append(h.dirs, dir)
	}
}

func (h *nativeHomes) list() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.dirs)
}

func (h *nativeHomes) settledTurn(sessionID string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.settled[sessionID]
}

func (h *nativeHomes) settle(sessionID, turnID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.settled == nil {
		h.settled = map[string]string{}
	}
	h.settled[sessionID] = turnID
}

// promptFailure reads Open Interpreter's own record: its ACP server reports a failed turn as a normal end_turn.
func (h *nativeHomes) promptFailure(sessionID string, response acpsdk.PromptResponse, answered bool) error {
	if response.StopReason != acpsdk.StopReasonEndTurn {
		return nil
	}
	h.add(nil)
	turnID, message, known := recordedTurnError(h.list(), sessionID, h.settledTurn(sessionID))
	if known {
		h.settle(sessionID, turnID)
	}
	switch {
	case message != "":
		return ports.NewChatProviderFailure("Open Interpreter's model request failed", message, nil)
	case known || answered:
		return nil
	}
	return ports.NewChatProviderFailure("Open Interpreter returned no response",
		"Open Interpreter ended the turn without a reply. Check its provider, model and sign-in, then retry.", nil)
}

func recordedTurnError(homes []string, sessionID, settled string) (turnID, message string, known bool) {
	if sessionID == "" || strings.ContainsAny(sessionID, `/\*?[`) {
		return "", "", false
	}
	var path string
	var newest time.Time
	for _, home := range homes {
		root := filepath.Join(home, "sessions")
		found, _ := fs.Glob(os.DirFS(root), "*/*/*/rollout-*-"+sessionID+".jsonl")
		for _, name := range found {
			candidate := filepath.Join(root, filepath.FromSlash(name))
			// A copied profile holds the same conversation; the live one was written last.
			if info, err := os.Stat(candidate); err == nil && info.ModTime().After(newest) {
				path, newest = candidate, info.ModTime()
			}
		}
	}
	if path == "" {
		return "", "", false
	}
	// The record is written in the background and can land just after the response.
	for deadline := time.Now().Add(recordFlushWait); ; time.Sleep(20 * time.Millisecond) {
		turnID, message, known = lastTurnError(path)
		if known && (turnID == "" || turnID != settled) {
			return turnID, message, true
		}
		if time.Now().After(deadline) {
			return "", "", false
		}
	}
}

func lastTurnError(path string) (turnID, message string, finished bool) {
	file, err := os.Open(path)
	if err != nil {
		return "", "", false
	}
	defer func() { _ = file.Close() }()
	if info, err := file.Stat(); err == nil && info.Size() > recordTail {
		_, _ = file.Seek(info.Size()-recordTail, io.SeekStart)
	}
	raw, _ := io.ReadAll(file)
	lines := strings.Split(string(raw), "\n")
	for _, line := range slices.Backward(lines) {
		var entry struct {
			Type    string `json:"type"`
			Payload struct {
				Type   string `json:"type"`
				TurnID string `json:"turn_id"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"payload"`
		}
		if json.Unmarshal([]byte(line), &entry) != nil || entry.Type != "event_msg" {
			continue
		}
		switch entry.Payload.Type {
		case "task_started":
			return "", "", false
		case "turn_aborted":
			return entry.Payload.TurnID, "", true
		case "task_complete":
			if entry.Payload.Error == nil {
				return entry.Payload.TurnID, "", true
			}
			return entry.Payload.TurnID, readableError(entry.Payload.Error.Message), true
		}
	}
	return "", "", false
}

func readableError(text string) string {
	var body struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if start := strings.Index(text, "{"); start >= 0 && json.Unmarshal([]byte(text[start:]), &body) == nil && body.Error.Message != "" {
		text = body.Error.Message
	}
	if text = strings.TrimSpace(text); text == "" {
		return "Open Interpreter reported a failed turn without a reason."
	}
	if runes := []rune(text); len(runes) > maxErrorRunes {
		text = string(runes[:maxErrorRunes]) + "…"
	}
	return text
}
