package persistenthost

import (
	"bytes"
	"encoding/json"
	"io"
	"strconv"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const maxHistoryErrorBytes = 64 << 10

// CodexHistoryBusyMessage distinguishes host queue pressure from other -32000 errors.
const CodexHistoryBusyMessage = "another large history response is still queued"

type codexCall struct {
	session *pooledSession
	id      json.RawMessage
	method  string
	thread  string
}

func (p *providerPool) releaseThreads(s *pooledSession) []byte {
	for id, call := range p.calls {
		if call.session == s && call.method != "thread/start" && call.method != "thread/fork" {
			delete(p.calls, id)
		}
	}
	var frames bytes.Buffer
	for thread, owner := range p.threads {
		if owner == s {
			if turn := p.active[thread]; turn != "" {
				p.next++
				_ = json.NewEncoder(&frames).Encode(map[string]any{"id": p.next, "method": "turn/interrupt", "params": map[string]string{"threadId": thread, "turnId": turn}})
				delete(p.active, thread)
			}
			p.unsubscribe(&frames, thread)
		}
	}
	return frames.Bytes()
}

func (p *providerPool) unsubscribe(w io.Writer, id string) {
	p.next++
	_ = json.NewEncoder(w).Encode(map[string]any{"id": p.next, "method": "thread/unsubscribe", "params": map[string]string{"threadId": id}})
}

type codexFrame struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
}

func (s *pooledSession) writeCodex(data []byte) (int, error) {
	var f codexFrame
	if err := json.Unmarshal(data, &f); err != nil {
		return 0, err
	}
	if f.Method == "" {
		s.host.mu.Lock()
		_, ok := s.host.pendingRequests[string(f.ID)]
		s.host.mu.Unlock()
		if !ok {
			return 0, errors.New("unknown Codex request")
		}
	}
	p := s.pool
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closing || p.sessions[s.host.token] != s {
		return 0, io.ErrClosedPipe
	}
	if f.Method != "" && len(f.ID) > 0 {
		var params struct {
			ThreadID string `json:"threadId"`
		}
		if len(f.Params) > 0 {
			if err := json.Unmarshal(f.Params, &params); err != nil {
				return 0, err
			}
		}
		id := params.ThreadID
		if id != "" && p.threads[id] != nil && p.threads[id] != s {
			msg, _ := json.Marshal(map[string]any{"id": f.ID, "error": map[string]any{"code": -32600, "message": "thread " + id + " already has an active writer"}})
			s.send(append(msg, '\n'))
			return len(data), nil
		}
		if f.Method == "thread/resume" && id != "" {
			p.threads[id] = s
		}
		p.next++
		p.calls[p.next] = codexCall{session: s, id: f.ID, method: f.Method, thread: id}
		f.ID = json.RawMessage(strconv.FormatInt(p.next, 10))
	}
	if err := json.NewEncoder(p.owner.stdin).Encode(f); err != nil {
		return 0, err
	}
	return len(data), nil
}

func (p *providerPool) dispatchCodex(data []byte) {
	var f codexFrame
	if json.Unmarshal(data, &f) != nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if f.Method == "" {
		id, err := strconv.ParseInt(string(f.ID), 10, 64)
		if err != nil {
			return
		}
		call, ok := p.calls[id]
		if !ok {
			return
		}
		delete(p.calls, id)
		if call.method == "thread/resume" && len(f.Error) > 0 && p.threads[call.thread] == call.session {
			delete(p.threads, call.thread)
		}
		if call.method == "thread/start" || call.method == "thread/fork" {
			var result struct {
				Thread struct {
					ID string `json:"id"`
				} `json:"thread"`
			}
			if json.Unmarshal(f.Result, &result) == nil && result.Thread.ID != "" {
				if call.method == "thread/fork" || p.sessions[call.session.host.token] != call.session {
					p.unsubscribe(p.owner.stdin, result.Thread.ID)
				} else {
					p.threads[result.Thread.ID] = call.session
				}
			}
		}
		f.ID = call.id
		msg, _ := json.Marshal(f)
		msg = append(msg, '\n')
		switch call.method {
		case "thread/resume", "thread/read", "thread/turns/list", "thread/items/list":
			s := call.session
			if s.historyBytes == 0 || s.historyBytes+len(msg) <= maxDetachedBytes {
				s.enqueue(msg, &s.historyBytes)
				return
			}
			remaining := maxHistoryErrorBytes - s.historyErrorBytes
			if len(f.Error) == 0 || len(msg) > remaining {
				msg, _ = json.Marshal(map[string]any{"id": call.id, "error": map[string]any{"code": -32000, "message": CodexHistoryBusyMessage}})
				msg = append(msg, '\n')
			}
			if len(msg) > remaining {
				s.closeForBacklog("history_errors", len(msg), maxHistoryErrorBytes)
				return
			}
			s.enqueue(msg, &s.historyErrorBytes)
			return
		}
		call.session.send(msg)
		return
	}
	var params struct {
		ThreadID string `json:"threadId"`
		Turn     struct {
			ID string `json:"id"`
		} `json:"turn"`
		Thread struct {
			ID     string `json:"id"`
			Parent string `json:"parentThreadId"`
		} `json:"thread"`
	}
	if json.Unmarshal(f.Params, &params) != nil {
		return
	}
	id := params.ThreadID
	if f.Method == "thread/started" {
		id = params.Thread.ID
		if owner := p.threads[params.Thread.Parent]; owner != nil && id != "" && p.threads[id] == nil {
			p.threads[id] = owner
		}
	}
	if owner := p.threads[id]; owner != nil {
		switch f.Method {
		case "turn/started":
			p.active[id] = params.Turn.ID
		case "turn/completed", "thread/closed":
			delete(p.active, id)
		}
		owner.send(data)
		if f.Method == "thread/closed" {
			delete(p.threads, id)
			for _, remaining := range p.threads {
				if remaining == owner {
					return
				}
			}
			select {
			case owner.drained <- struct{}{}:
			default:
			}
		}
	} else if len(f.ID) > 0 {
		_ = json.NewEncoder(p.owner.stdin).Encode(map[string]any{"id": f.ID, "error": map[string]any{"code": -32603, "message": "No session owns this request"}})
	} else if id == "" && (f.Method == "account/updated" || f.Method == "account/rateLimits/updated") {
		for _, s := range p.sessions {
			s.send(data)
		}
	}
}
