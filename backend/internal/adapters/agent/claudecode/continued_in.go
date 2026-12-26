package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.TranscriptContinuationDetector = (*Plugin)(nil)

const maxClaudeContinuationHops = 8

// ContinuationHandoff describes a Claude Code "continued-in" record linking an
// original transcript to the successor session that took over the conversation.
type ContinuationHandoff struct {
	TargetSessionID string
	TargetPath      string
	At              time.Time
}

// ReadContinuationHandoff inspects the tail of a Claude JSONL transcript for an
// active "continued-in" record. If a main-conversation user or assistant record
// appears after "continued-in", the original transcript resumed and the earlier
// handoff is treated as inactive.
func ReadContinuationHandoff(transcriptPath string) (ContinuationHandoff, bool, error) {
	path := strings.TrimSpace(transcriptPath)
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".jsonl" {
		return ContinuationHandoff{}, false, nil
	}
	tail, err := hookutil.ReadJSONLTail(path, claudeTurnTailWindow)
	if errors.Is(err, fs.ErrNotExist) {
		return ContinuationHandoff{}, false, nil
	}
	if err != nil {
		return ContinuationHandoff{}, false, err
	}
	return parseContinuationHandoff(path, tail)
}

// FollowContinuationChain follows chained "continued-in" records starting from
// transcriptPath up to maxClaudeContinuationHops, returning the final target
// when at least one handoff exists.
func FollowContinuationChain(transcriptPath string) (ContinuationHandoff, bool, error) {
	current := strings.TrimSpace(transcriptPath)
	if current == "" {
		return ContinuationHandoff{}, false, nil
	}
	visited := map[string]bool{filepath.Clean(current): true}
	var last ContinuationHandoff
	foundAny := false
	for range maxClaudeContinuationHops {
		hop, ok, err := ReadContinuationHandoff(current)
		if err != nil {
			if foundAny {
				return last, true, nil
			}
			return ContinuationHandoff{}, false, err
		}
		if !ok {
			break
		}
		cleanTarget := filepath.Clean(hop.TargetPath)
		if visited[cleanTarget] {
			break
		}
		visited[cleanTarget] = true
		last = hop
		foundAny = true
		current = hop.TargetPath
	}
	return last, foundAny, nil
}

// DetectTranscriptContinuation implements ports.TranscriptContinuationDetector.
func (p *Plugin) DetectTranscriptContinuation(ctx context.Context, transcriptPath string) (ports.TranscriptContinuation, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.TranscriptContinuation{}, false, err
	}
	handoff, ok, err := FollowContinuationChain(transcriptPath)
	if err != nil || !ok {
		return ports.TranscriptContinuation{}, false, err
	}
	cont := ports.TranscriptContinuation{
		TargetSessionID: handoff.TargetSessionID,
		TargetPath:      handoff.TargetPath,
		At:              handoff.At,
	}
	if err := inspectContinuationTarget(ctx, &cont); err != nil {
		return ports.TranscriptContinuation{}, false, err
	}
	return cont, true, nil
}

func parseContinuationHandoff(path string, records []byte) (ContinuationHandoff, bool, error) {
	baseID := strings.TrimSuffix(filepath.Base(path), ".jsonl")
	for len(records) > 0 {
		records = bytes.TrimRight(records, "\n")
		start := bytes.LastIndexByte(records, '\n') + 1
		line := bytes.TrimSpace(records[start:])
		records = records[:start]
		if len(line) == 0 {
			continue
		}
		if bytes.Contains(line, []byte(`"continued-in"`)) {
			var rec struct {
				Type                 string `json:"type"`
				Timestamp            string `json:"timestamp"`
				SessionID            string `json:"sessionId"`
				ContinuedInSessionID string `json:"continuedInSessionId"`
			}
			if json.Unmarshal(line, &rec) == nil && rec.Type == "continued-in" {
				targetID := strings.TrimSpace(rec.ContinuedInSessionID)
				if !isSafeClaudeContinuationID(targetID) || targetID == baseID || targetID == strings.TrimSpace(rec.SessionID) {
					return ContinuationHandoff{}, false, nil
				}
				var at time.Time
				if parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(rec.Timestamp)); err == nil {
					at = parsed
				}
				return ContinuationHandoff{
					TargetSessionID: targetID,
					TargetPath:      filepath.Join(filepath.Dir(path), targetID+".jsonl"),
					At:              at,
				}, true, nil
			}
		}
		if isMainConversationTurnRecord(line) {
			return ContinuationHandoff{}, false, nil
		}
	}
	return ContinuationHandoff{}, false, nil
}

func isSafeClaudeContinuationID(id string) bool {
	return id != "" && id != "." && id != ".." && len(id) <= 128 &&
		!strings.ContainsAny(id, `/\`) && filepath.Base(id) == id
}

func isMainConversationTurnRecord(line []byte) bool {
	if !bytes.Contains(line, []byte(`"user"`)) && !bytes.Contains(line, []byte(`"assistant"`)) {
		return false
	}
	var rec struct {
		Type        string `json:"type"`
		IsSidechain bool   `json:"isSidechain"`
	}
	if json.Unmarshal(line, &rec) != nil || rec.IsSidechain {
		return false
	}
	return rec.Type == "user" || rec.Type == "assistant"
}

func inspectContinuationTarget(ctx context.Context, cont *ports.TranscriptContinuation) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := os.Stat(cont.TargetPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return err
	}
	cont.TargetExists = true
	tail, err := hookutil.ReadJSONLTail(cont.TargetPath, claudeTurnTailWindow)
	if errors.Is(err, fs.ErrNotExist) {
		cont.TargetExists = false
		return nil
	}
	if err != nil {
		return err
	}
	classifyContinuationTargetTail(tail, cont)
	return nil
}

// classifyContinuationTargetTail walks the successor transcript newest first to
// report explicit turn completion (stop_hook_summary without
// preventedContinuation, turn_duration, or Esc interrupt). Any active work
// marker (user prompt/tool_result, assistant, api-request, or
// preventedContinuation) fails safe and leaves TargetCompleted false.
func classifyContinuationTargetTail(records []byte, cont *ports.TranscriptContinuation) {
	var turnDurationAt time.Time
	for len(records) > 0 {
		records = bytes.TrimRight(records, "\n")
		start := bytes.LastIndexByte(records, '\n') + 1
		line := bytes.TrimSpace(records[start:])
		records = records[:start]
		if len(line) == 0 {
			continue
		}
		var env struct {
			Type                  string `json:"type"`
			Subtype               string `json:"subtype"`
			Timestamp             string `json:"timestamp"`
			IsSidechain           bool   `json:"isSidechain"`
			PreventedContinuation bool   `json:"preventedContinuation"`
			Message               struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &env) != nil || env.IsSidechain {
			continue
		}
		switch env.Type {
		case "system":
			switch env.Subtype {
			case "turn_duration":
				if turnDurationAt.IsZero() {
					if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
						turnDurationAt = at
					}
				}
			case "stop_hook_summary":
				if env.PreventedContinuation {
					return
				}
				at := turnDurationAt
				if at.IsZero() {
					parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp))
					if err != nil {
						return
					}
					at = parsed
				}
				cont.TargetCompleted = true
				cont.TargetCompletedAt = at
				cont.FinalAssistantMessage = lastAssistantText(records)
				return
			}
		case "user":
			if !turnDurationAt.IsZero() {
				cont.TargetCompleted = true
				cont.TargetCompletedAt = turnDurationAt
				return
			}
			if IsInterruptMarker(env.Message.Content) {
				if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
					cont.TargetCompleted = true
					cont.TargetCompletedAt = at
					cont.TargetInterrupted = true
				}
			}
			return
		case "assistant", "api-request":
			if !turnDurationAt.IsZero() {
				cont.TargetCompleted = true
				cont.TargetCompletedAt = turnDurationAt
				if env.Type == "assistant" {
					if text := extractAssistantText(env.Message.Content); text != "" {
						cont.FinalAssistantMessage = text
						return
					}
				}
				cont.FinalAssistantMessage = lastAssistantText(records)
			}
			return
		}
	}
	if !turnDurationAt.IsZero() {
		cont.TargetCompleted = true
		cont.TargetCompletedAt = turnDurationAt
	}
}

// lastAssistantText scans backwards within the completed turn (stopping at any
// user record or earlier turn-boundary system record) for the newest non-empty
// main-thread assistant text reply.
func lastAssistantText(records []byte) string {
	for len(records) > 0 {
		records = bytes.TrimRight(records, "\n")
		start := bytes.LastIndexByte(records, '\n') + 1
		line := bytes.TrimSpace(records[start:])
		records = records[:start]
		if len(line) == 0 {
			continue
		}
		var env struct {
			Type        string `json:"type"`
			Subtype     string `json:"subtype"`
			IsSidechain bool   `json:"isSidechain"`
			Message     struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &env) != nil || env.IsSidechain {
			continue
		}
		switch env.Type {
		case "assistant":
			if text := extractAssistantText(env.Message.Content); text != "" {
				return text
			}
		case "user":
			return ""
		case "system":
			if env.Subtype == "turn_duration" || env.Subtype == "stop_hook_summary" {
				return ""
			}
		}
	}
	return ""
}

func extractAssistantText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			return strings.TrimSpace(s)
		}
		return ""
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(trimmed, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			if t := strings.TrimSpace(b.Text); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.Join(parts, "\n")
}
