package sessionmanager

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestReproWorkerModelIgnoresOrchestrator(t *testing.T) {
	var cfg domain.ProjectConfig
	cfg.Orchestrator.Harness = domain.HarnessClaudeCode
	cfg.Orchestrator.AgentConfig.Model = "claude-opus-5-5"
	got := applySpawnAgentConfig(effectiveAgentConfig(domain.HarnessClaudeCode, domain.KindWorker, cfg), ports.AgentConfig{})
	t.Logf("orchestrator model=%q -> worker model=%q", cfg.Orchestrator.AgentConfig.Model, got.Model)
}
