package lifecycle

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// WithAgentEvents reports each turn that ends, and each stop the user asked
// for, to the notification webhook.
func WithAgentEvents(sink ports.AgentEvents) Option {
	return func(m *Manager) { m.agentEvents = sink }
}

func (m *Manager) reportTurnEnd(rec domain.SessionRecord, event string, failedTurn bool) {
	if m.agentEvents == nil || rec.IsTerminated {
		return
	}
	if ends, failed := turnEnd(event, failedTurn); ends {
		m.agentEvents.TurnEnded(rec, failed)
	}
}

// TurnRecorder hears when an agent turn starts (the session turns active) and
// ends (it turns idle). It must not block for long.
type TurnRecorder interface {
	TurnStarted(rec domain.SessionRecord, at time.Time)
	TurnEnded(rec domain.SessionRecord, at time.Time)
}

// WithTurnRecorder reports every turn start and end to r.
func WithTurnRecorder(r TurnRecorder) Option {
	return func(m *Manager) { m.turnRecorder = r }
}

// turnEnd reports whether an idle transition's event ends a turn the agent
// ran, and whether that turn failed. Interrupts and AO's own settles are not
// turn ends.
func turnEnd(event string, failedTurn bool) (ends, failed bool) {
	switch {
	case failedTurn || event == "stop-failure" || event == "chat.turn.failed":
		return true, true
	case event == "stop" || event == "continuation-stop" || event == "post-agent" || event == "terminal-idle" || event == "chat.turn.completed":
		return true, false
	}
	return false, false
}

// reportTurnEndAndReply reports a turn end and records it as the session's
// latest reply, which the phone shows as unread until someone reads it.
func (m *Manager) reportTurnEndAndReply(ctx context.Context, rec domain.SessionRecord, event string, failedTurn bool) {
	if ends, _ := turnEnd(event, failedTurn); ends && !rec.IsTerminated {
		m.recordReply(ctx, rec.ID, rec.Activity.LastActivityAt)
	}
	m.reportTurnEnd(rec, event, failedTurn)
}
