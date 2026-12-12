package lifecycle

import (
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
	switch {
	case failedTurn || event == "stop-failure" || event == "chat.turn.failed":
		m.agentEvents.TurnEnded(rec, true)
	case event == "stop" || event == "continuation-stop" || event == "post-agent" || event == "terminal-idle" || event == "chat.turn.completed":
		m.agentEvents.TurnEnded(rec, false)
	}
}
