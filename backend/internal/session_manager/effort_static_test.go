package sessionmanager

import (
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestCheckEffortOffline(t *testing.T) {
	for _, tc := range []struct {
		harness domain.AgentHarness
		effort  string
		refused bool
	}{
		{harness: domain.HarnessAider, effort: "high", refused: true},
		{harness: domain.HarnessKiro, effort: "turbo", refused: true},
		{harness: domain.HarnessClaudeCode, effort: "minimal", refused: true},
		{harness: domain.HarnessAider, effort: "  "},
		{harness: "", effort: "turbo"},
		{harness: domain.HarnessGrok, effort: "high"},
		{harness: domain.HarnessKiro, effort: " High "},
		{harness: domain.HarnessClaudeCode, effort: "xhigh"},
		{harness: domain.HarnessCodex, effort: "anything-the-catalog-decides"},
	} {
		err := CheckEffortOffline(tc.harness, tc.effort)
		if refused := errors.Is(err, ports.ErrUnsupportedEffort); refused != tc.refused || (!tc.refused && err != nil) {
			t.Errorf("CheckEffortOffline(%q, %q) = %v, want refused=%t", tc.harness, tc.effort, err, tc.refused)
		}
	}
}
