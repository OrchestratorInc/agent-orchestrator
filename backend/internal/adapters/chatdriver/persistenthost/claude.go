package persistenthost

import (
	"context"
	"encoding/json"
	"io"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

// LiveProtocol reports the protocol of a surviving host.
func LiveProtocol(dataDir, sessionID string) Protocol {
	d, err := readDescriptor(dataDir, sessionID)
	if err != nil || !processalive.Alive(d.PID) {
		return ProtocolRaw
	}
	return d.Protocol
}

// ClaudeState holds the session and replay position for a reconnect.
type ClaudeState struct {
	Session, Inventory json.RawMessage
	Turn, Result       string
	ReplayBytes        int64
}

type claudeRelay struct {
	journal            *acpPromptJournal
	session, inventory []byte
	turn               string
	latest             string
	turnUUIDs          map[string]bool
	inCycle            bool
	skipped            bool
	result             string
	pending            map[string]bool
}

func (r *claudeRelay) replay(ctx context.Context, dst io.Writer) error {
	return r.journal.replayTo(ctx, dst, acpJournalSpan{length: r.journal.size})
}

func (r *claudeRelay) clientFrame(ctx context.Context, frame []byte) ([]byte, []byte, error) {
	var msg struct {
		Type   string
		Turn   string
		ID     string
		Data   json.RawMessage
		Detail json.RawMessage
	}
	if err := json.Unmarshal(frame, &msg); err != nil {
		return nil, nil, err
	}
	switch msg.Type {
	case "ao_session":
		r.session = msg.Data
		return nil, nil, nil
	case "ao_ack":
		if msg.ID != "" && msg.ID == r.result {
			r.turn, r.latest, r.result = "", "", ""
			clear(r.turnUUIDs)
			return nil, nil, r.journal.reset(ctx)
		}
		return nil, nil, nil
	case "ao_prompt":
		if msg.Turn == "" || r.turn != "" {
			return nil, nil, errors.New("Claude already has an active turn")
		}
		r.turn = msg.Turn
		r.latest = msg.Turn
		r.turnUUIDs = map[string]bool{msg.Turn: true}
		return append(msg.Data, '\n'), nil, nil
	case "ao_steer", "ao_interrupt":
		if r.turn != msg.Turn || r.result != "" {
			return nil, refuseClaudeRequest(msg.ID), nil
		}
		if msg.Type == "ao_interrupt" {
			return append(msg.Data, '\n'), nil, nil
		}
		r.latest = msg.ID
		if r.turnUUIDs == nil {
			r.turnUUIDs = make(map[string]bool)
		}
		r.turnUUIDs[msg.ID] = true
		return append(msg.Data, '\n'), nil, nil
	case "ao_answer":
		if !r.pending[msg.ID] {
			return nil, nil, nil
		}
		delete(r.pending, msg.ID)
		receipt, _ := json.Marshal(map[string]any{"type": "ao_resolved", "request_id": msg.ID, "detail": msg.Detail})
		receipt = append(receipt, '\n')
		if r.turn != "" {
			if _, err := r.journal.append(ctx, receipt); err != nil {
				return nil, nil, err
			}
		}
		return append(msg.Data, '\n'), receipt, nil
	}
	return frame, nil, nil
}

func refuseClaudeRequest(id string) []byte {
	frame, _ := json.Marshal(map[string]any{"type": "control_response", "response": map[string]string{"request_id": id, "subtype": "error", "error": "The turn ended."}})
	return append(frame, '\n')
}

func (r *claudeRelay) providerFrame(ctx context.Context, frame []byte) (bool, error) {
	r.skipped = false
	var msg struct {
		Subtype   string
		Type      string
		UUID      string
		State     string
		Parent    string   `json:"parent_tool_use_id"`
		RequestID string   `json:"request_id"`
		Users     []string `json:"user_message_uuids"`
		User      string   `json:"user_message_uuid"`
		Queued    int      `json:"queued_turn_count"`
		Terminal  string   `json:"terminal_reason"`
	}
	if err := json.Unmarshal(frame, &msg); err != nil {
		return false, err
	}
	if msg.Type == "system" && msg.Subtype == "background_tasks_changed" {
		r.inventory = frame
	}
	switch msg.Type {
	case "control_request":
		if msg.RequestID != "" {
			if r.pending == nil {
				r.pending = make(map[string]bool)
			}
			r.pending[msg.RequestID] = true
		}
	case "control_cancel_request":
		delete(r.pending, msg.RequestID)
	}
	if r.turn == "" {
		switch {
		case msg.Type == "stream_event" || msg.Type == "assistant":
			r.inCycle = true
		case msg.Type == "system" && msg.Subtype == "session_state_changed":
			switch msg.State {
			case "running":
				r.inCycle = true
			case "idle":
				r.inCycle = false
			}
		case msg.Type == "result" && msg.Parent == "":
			r.inCycle = false
		}
		return false, nil
	}
	if msg.Parent == "" {
		if msg.Type == "user" && msg.UUID == r.turn {
			r.inCycle = false
		} else if msg.Type == "system" && msg.Subtype == "session_state_changed" && msg.State == "idle" {
			r.inCycle = false
		}
	}
	switch msg.Type {
	case "control_response", "keep_alive":
		return false, nil
	case "result":
		if msg.Parent != "" {
			break
		}
		aborted := msg.Terminal == "aborted_streaming" || msg.Terminal == "aborted_tools" || msg.Terminal == "interrupted"
		hasPrompts := msg.User != "" || len(msg.Users) > 0
		if r.inCycle && !hasPrompts {
			r.inCycle = false
			r.skipped = true
			return true, nil
		}
		matchesLatest := msg.User == r.latest || slices.Contains(msg.Users, r.latest)
		matchesAny := r.turnUUIDs[msg.User] || slices.ContainsFunc(msg.Users, func(u string) bool { return r.turnUUIDs[u] })
		foreign := hasPrompts && ((!aborted && !matchesLatest) || (aborted && !matchesAny))
		superseded := msg.Queued > 0 && !aborted
		if r.result != "" || foreign || superseded {
			r.skipped = true
			return true, nil
		}
		if msg.UUID == "" {
			return false, errors.New("Claude result has no UUID")
		}
		r.inCycle = false
		r.result = msg.UUID
	}
	_, err := r.journal.append(ctx, frame)
	return true, err
}
