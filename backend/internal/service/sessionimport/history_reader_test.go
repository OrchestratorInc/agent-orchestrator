package sessionimport

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type importAgents map[domain.AgentHarness]ports.Agent

func (a importAgents) Agent(harness domain.AgentHarness) (ports.Agent, bool) {
	agent, ok := a[harness]
	return agent, ok
}
