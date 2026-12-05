package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.TranscriptContinuationDetector = (*Plugin)(nil)

const (
	maxClaudeContinuationHops = 8
	maxContinuationReplyLen   = 16 << 10
)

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
		// If main-conversation activity occurred after an earlier continued-in,
		// this transcript is no longer handed off.
		if isMainConversationTurnRecord(line) {
			return ContinuationHandoff{}, false, nil
		}
	}
	return ContinuationHandoff{}, false, nil
}

func isSafeClaudeContinuationID(id string) bool {
	if id == "" || id == "." || id == ".." || len(id) > 128 {
		return false
	}
	if strings.ContainsAny(id, `/\`) {
		return false
	}
	return filepath.Base(id) == id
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
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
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
// determine whether its newest main-conversation turn has ended. It fails safe:
// any active work marker (user prompt/tool_result, assistant tool_use,
// api-request, or stop_hook_summary with preventedContinuation) leaves
// TargetCompleted and TargetEndTurnAt unset.
func classifyContinuationTargetTail(records []byte, cont *ports.TranscriptContinuation) {
	seenCompletion := false
	seenCompletedStopSummary := false
	seenAssistant := false
	var completedAt time.Time
	var finalReply string

	finish := func() {
		cont.TargetCompleted = true
		cont.TargetCompletedAt = completedAt
		cont.TargetFinalReply = finalReply
	}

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
				StopReason string          `json:"stop_reason"`
				Content    json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &env) != nil || env.IsSidechain {
			continue
		}
		switch env.Type {
		case "system":
			switch env.Subtype {
			case "stop_hook_summary":
				if env.PreventedContinuation {
					if seenCompletion && (seenCompletedStopSummary || seenAssistant) {
						// This preventedContinuation belongs to an earlier
						// attempt before the newer turn completed.
						finish()
						return
					}
					// A Stop hook kept the newest turn running; never treat it as idle.
					return
				}
				seenCompletedStopSummary = true
				if !seenCompletion {
					if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
						seenCompletion = true
						completedAt = at
					}
				}
			case "turn_duration":
				if !seenCompletion {
					if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
						seenCompletion = true
						completedAt = at
					}
				}
			}
		case "api-request":
			if !seenCompletion {
				// An API request was issued with no completion after it.
				return
			}
		case "user":
			if seenCompletion {
				finish()
				return
			}
			if IsInterruptMarker(env.Message.Content) {
				if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
					cont.TargetCompleted = true
					cont.TargetCompletedAt = at
					cont.TargetInterrupted = true
				}
			}
			// Either an interrupt (recorded above) or an active prompt / tool_result.
			return
		case "assistant":
			if seenCompletion {
				seenAssistant = true
				if finalReply == "" {
					finalReply = extractClaudeAssistantText(env.Message.Content)
				}
				if finalReply != "" {
					finish()
					return
				}
				continue
			}
			if env.Message.StopReason == "end_turn" && !assistantHasToolUse(env.Message.Content) {
				if at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(env.Timestamp)); err == nil {
					cont.TargetEndTurnAt = at
					cont.TargetFinalReply = extractClaudeAssistantText(env.Message.Content)
				}
			}
			// Assistant tool_use, streaming message, or provisional end_turn:
			// stop walking (end_turn waits for the observer's settle window).
			return
		}
	}
	if seenCompletion {
		finish()
	}
}

func assistantHasToolUse(content json.RawMessage) bool {
	var blocks []struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(content, &blocks) != nil {
		return false
	}
	for _, b := range blocks {
		if b.Type == "tool_use" || b.Type == "server_tool_use" {
			return true
		}
	}
	return false
}

func extractClaudeAssistantText(content json.RawMessage) string {
	var plain string
	if json.Unmarshal(content, &plain) == nil {
		return capContinuationReply(plain)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(content, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			if trimmed := strings.TrimSpace(b.Text); trimmed != "" {
				parts = append(parts, trimmed)
			}
		}
	}
	return capContinuationReply(strings.Join(parts, "\n\n"))
}

func capContinuationReply(value string) string {
	value = domain.SanitizeControlChars(strings.TrimSpace(value))
	if len(value) <= maxContinuationReplyLen {
		return value
	}
	return strings.ToValidUTF8(value[:maxContinuationReplyLen], "")
}
