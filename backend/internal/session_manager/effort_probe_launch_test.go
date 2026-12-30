package sessionmanager

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Regression for #12060: the task composer probes a non-default OpenCode model
// and sends the probed level at launch. OpenCode discovery reads effort levels
// for the default model only, so nil Efforts on another model means unknown,
// not none supported, and the launch must reach OpenCode, which checks it.
func TestResolveAgentConfigAcceptsFreshlyProbedOpenCodeEffort(t *testing.T) {
	const modelID = "opencode-go/muse-ember-1.1-free"
	m := &Manager{
		backgroundContext: context.Background(),
		modelCatalog: tuningCatalog{catalog: ports.AgentModelCatalog{
			SelectionMode: ports.ModelSelectionCatalog,
			Models: []ports.AgentModelInfo{
				{ID: "opencode-go/big-pickle", Label: "Big Pickle", IsDefault: true},
				{ID: modelID, Label: "Muse Ember 1.1"},
			},
			AllowCustom: false,
			Source:      "acp",
		}},
	}
	resolved, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenCodeV2,
		RequestedMode:  domain.SessionModeChat,
		AgentConfig:    ports.AgentConfig{Model: modelID, Effort: "medium"},
		EffortOverride: true,
	}, domain.ProjectConfig{})
	if err != nil {
		t.Fatalf("launch with freshly probed effort = %v, want accepted", err)
	}
	if resolved.Model != modelID || resolved.Effort != "medium" {
		t.Fatalf("resolved = %#v, want model %q with effort %q", resolved, modelID, "medium")
	}
}
