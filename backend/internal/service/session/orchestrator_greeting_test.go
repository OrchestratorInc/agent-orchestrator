package session

import (
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestOrchestratorGreetingPromptUsesNameObjectiveAndQuestionTool(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "orchestrator-3"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "QA Engineer", Objective: "Test every PR I open end to end.", SetUp: true}
	got := orchestratorGreetingPrompt(project)
	for _, want := range []string{"Your name: QA Engineer", "Your objective: Test every PR I open end to end.", "ask-the-user question tool", "Do not start any work"} {
		if !strings.Contains(got, want) {
			t.Fatalf("greeting prompt is missing %q:\n%s", want, got)
		}
	}
}

func TestOrchestratorGreetingPromptWithoutObjectiveAsksWhatToWorkToward(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "orchestrator-3"}
	project.Config.Identity = &domain.OrchestratorIdentity{SetUp: true}
	got := orchestratorGreetingPrompt(project)
	if !strings.Contains(got, "Your name: orchestrator-3") || !strings.Contains(got, "Your objective: none yet.") || !strings.Contains(got, "ask what you should work toward") {
		t.Fatalf("greeting prompt without an objective:\n%s", got)
	}
}
