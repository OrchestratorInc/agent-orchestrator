package sessionmanager

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/bridgeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestChatPromptNamesOnlyBrowserToolsTheAgentHas(t *testing.T) {
	m, _, _, _ := newManager()
	prompt := func(harness domain.AgentHarness) string {
		t.Helper()
		got, err := m.buildSystemPrompt(withPromptHarness(context.Background(), harness), domain.KindWorker, "mer", "mer-1", "", true)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessCursor, domain.HarnessOpenCode, domain.HarnessAgy, domain.HarnessPi} {
		if !strings.Contains(prompt(harness), "`browser_run`") {
			t.Errorf("%s is not told about browser_run", harness)
		}
	}
	without := []domain.AgentHarness{domain.HarnessUnreal}
	for harness := range bridgeacp.Recipes() {
		without = append(without, harness)
	}
	for _, harness := range without {
		got := prompt(harness)
		if strings.Contains(got, "browser_run") || strings.Contains(got, "The `browser` tool") {
			t.Errorf("%s is told about browser tools its chat does not have", harness)
		}
		if named := strings.Contains(got, "Use `ao browser` directly"); named == (harness == domain.HarnessAider) {
			t.Errorf("%s: told to use ao browser = %v", harness, named)
		}
	}
}
