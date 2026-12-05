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

func (m *Manager) reportTurnEnd(rec domain.SessionRecord, event string) {
	if m.agentEvents == nil || rec.IsTerminated {
		return
	}
	switch event {
	case "stop", "post-agent", "terminal-idle", "chat.turn.completed":
		m.agentEvents.TurnEnded(rec, false)
	case "stop-failure", "chat.turn.failed":
		m.agentEvents.TurnEnded(rec, true)
	}
}
