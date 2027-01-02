package sessionmanager

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// launchSource is what a launch takes from the project its session belongs
// to: the env config merged under AO's own variables. The launch paths
// (Terminal UI, interface and agent switches) read it.
type launchSource struct {
	env map[string]string
}

// sourceRuntimeEnv is runtimeEnvForHarness for rec's launch source.
func (m *Manager) sourceRuntimeEnv(rec domain.SessionRecord, l launchSource, harness domain.AgentHarness) (map[string]string, error) {
	return m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, l.env, harness)
}

// launchSystemPrompt is rec's standing instructions from its project.
func (m *Manager) launchSystemPrompt(ctx context.Context, rec domain.SessionRecord, _ launchSource, chat bool) (string, error) {
	return m.buildSystemPrompt(withPromptHarness(ctx, rec.Harness), rec.Kind, rec.ProjectID, rec.ID, rec.RequestedOutput, chat)
}
