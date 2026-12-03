package deliverytelemetry

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ao.sessions.first_output measures the start a person actually waits
// through: from the session service accepting a spawn that carried an opening
// prompt to the agent's first output in reply. Two owners report the halves:
// the session service says a spawn was accepted (SpawnAccepted, once it is
// usable), and the lifecycle reduction says the agent produced output
// (AgentOutput, from a terminal agent's hooks or a Chat controller's stream).
// Either can arrive first, so both are kept in memory until they meet.
//
// In memory only, like the asynchronous start observer: a daemon restart
// between the two reports nothing rather than an invented duration.

const (
	// firstOutputWindow bounds how long a usable session waits for its first
	// output. Longer is not a start any more, and the entry is dropped.
	firstOutputWindow = 30 * time.Minute
	// earlyOutputWindow keeps an output that arrived before its spawn was
	// reported usable. A synchronous start can deliver its prompt, and the
	// agent can act, before the start returns.
	earlyOutputWindow = 10 * time.Minute
	// maxFirstOutputEntries caps each map, so a daemon that never hears one
	// half cannot grow without bound.
	maxFirstOutputEntries = 1024
)

// FirstOutputFacts are the ao.sessions.spawned facts the first output event
// repeats, so a dashboard can split it the same way.
type FirstOutputFacts struct {
	// Kind is standalone, worker or orchestrator.
	Kind string
	// Harness is the agent harness id.
	Harness string
	// Mode is chat or terminal, as ao.sessions.spawned reports it.
	Mode string
	// CreatedBy is who started the session, when known.
	CreatedBy string
}

type pendingFirstOutput struct {
	acceptedAt time.Time
	projectID  domain.ProjectID
	facts      FirstOutputFacts
}

type firstOutputTracker struct {
	mu      sync.Mutex
	pending map[domain.SessionID]pendingFirstOutput
	// outputs is when each session's first output this process saw arrived;
	// it also keeps later outputs of a session from reaching the maps again.
	outputs  map[domain.SessionID]time.Time
	prunedAt time.Time
}

// SpawnAccepted starts timing a session that became usable after a spawn
// with an opening prompt. sinceAccepted is how long ago the spawn request was
// accepted. A session reports at most one first output per process.
func (r *Recorder) SpawnAccepted(rec domain.SessionRecord, facts FirstOutputFacts, sinceAccepted time.Duration) {
	if r == nil || r.sink == nil || rec.ID == "" {
		return
	}
	now := r.now()
	acceptedAt := now.Add(-sinceAccepted)
	t := &r.firstOutput
	t.mu.Lock()
	if t.pending == nil {
		t.pending = map[domain.SessionID]pendingFirstOutput{}
		t.outputs = map[domain.SessionID]time.Time{}
	}
	t.prune(now)
	entry := pendingFirstOutput{acceptedAt: acceptedAt, projectID: rec.ProjectID, facts: facts}
	outputAt, early := t.outputs[rec.ID]
	if early && !outputAt.Before(acceptedAt) && now.Sub(outputAt) <= earlyOutputWindow {
		t.mu.Unlock()
		// The window holds here too: an output later than it after acceptance
		// is not a start any more, as in AgentOutput.
		if outputAt.Sub(acceptedAt) <= firstOutputWindow {
			r.emitFirstOutput(rec.ID, entry, outputAt)
		}
		return
	}
	// An output older than this spawn belonged to an earlier attempt.
	delete(t.outputs, rec.ID)
	// A start already past the window has no first output left to time.
	if len(t.pending) < maxFirstOutputEntries && now.Sub(acceptedAt) <= firstOutputWindow {
		t.pending[rec.ID] = entry
	}
	t.mu.Unlock()
}

// AgentOutput notes that a session's agent produced output: a Chat message,
// reasoning, tool step or question, or a terminal agent's tool step,
// permission request or finished turn. Only the first one per session counts.
func (r *Recorder) AgentOutput(id domain.SessionID) {
	if r == nil || r.sink == nil || id == "" {
		return
	}
	now := r.now()
	t := &r.firstOutput
	t.mu.Lock()
	if t.pending == nil {
		t.pending = map[domain.SessionID]pendingFirstOutput{}
		t.outputs = map[domain.SessionID]time.Time{}
	}
	if _, seen := t.outputs[id]; seen {
		t.mu.Unlock()
		return
	}
	t.prune(now)
	entry, waiting := t.pending[id]
	delete(t.pending, id)
	if waiting || len(t.outputs) < maxFirstOutputEntries {
		t.outputs[id] = now
	}
	t.mu.Unlock()
	if waiting && now.Sub(entry.acceptedAt) <= firstOutputWindow {
		r.emitFirstOutput(id, entry, now)
	}
}

// forgetFirstOutput drops a session that ended before its first output.
func (r *Recorder) forgetFirstOutput(id domain.SessionID) {
	t := &r.firstOutput
	t.mu.Lock()
	delete(t.pending, id)
	t.mu.Unlock()
}

// prune drops entries past their window, at most once a minute unless a map
// is full. Tool steps call AgentOutput often. Caller holds t.mu.
func (t *firstOutputTracker) prune(now time.Time) {
	full := len(t.pending) >= maxFirstOutputEntries || len(t.outputs) >= maxFirstOutputEntries
	if !full && now.Sub(t.prunedAt) < time.Minute {
		return
	}
	t.prunedAt = now
	for id, entry := range t.pending {
		if now.Sub(entry.acceptedAt) > firstOutputWindow {
			delete(t.pending, id)
		}
	}
	for id, at := range t.outputs {
		if now.Sub(at) > earlyOutputWindow {
			delete(t.outputs, id)
		}
	}
}

func (r *Recorder) emitFirstOutput(id domain.SessionID, entry pendingFirstOutput, outputAt time.Time) {
	payload := map[string]any{
		"first_output_ms": nonNegative(outputAt.Sub(entry.acceptedAt).Milliseconds()),
		"kind":            entry.facts.Kind,
		"harness":         entry.facts.Harness,
	}
	if entry.facts.Mode != "" {
		payload["mode"] = entry.facts.Mode
	}
	if entry.facts.CreatedBy != "" {
		payload["created_by"] = entry.facts.CreatedBy
	}
	sessionID := id
	ev := ports.TelemetryEvent{
		Name:       "ao.sessions.first_output",
		Source:     "delivery_telemetry",
		OccurredAt: r.now().UTC(),
		Level:      ports.TelemetryLevelInfo,
		SessionID:  &sessionID,
		Payload:    payload,
	}
	if entry.projectID != "" {
		projectID := entry.projectID
		ev.ProjectID = &projectID
	}
	r.sink.Emit(context.Background(), ev)
}
