package lifecycle

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// WithAgentEvents reports each turn that ends to the notification webhook.
func WithAgentEvents(sink ports.AgentEvents) Option {
	return func(m *Manager) { m.agentEvents = sink }
}

// AgentEvents returns the sink services report session stops to, or nil.
func (m *Manager) AgentEvents() ports.AgentEvents { return m.agentEvents }

func (m *Manager) reportTurnEnd(rec domain.SessionRecord, event string, failedTurn bool) {
	if m.agentEvents == nil || rec.IsTerminated {
		return
	}
	switch {
	case failedTurn || event == "stop-failure" || event == "chat.turn.failed":
		m.agentEvents.TurnEnded(rec, true)
	case event == "stop" || event == "post-agent" || event == "terminal-idle" || event == "subagent-stop" || event == "chat.turn.completed":
		m.agentEvents.TurnEnded(rec, false)
	}
}
