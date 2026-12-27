package codexappserver

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorpolicy/policytest"
)

// AO Cloud runs the same cases, so the two can't drift apart.
func TestOrchestratorPolicyCases(t *testing.T) {
	fixture := policytest.New(t)
	conv := &conversation{noFileEdits: true, workspace: fixture.WorkDir, writableDir: fixture.Artifacts}
	for _, tc := range policytest.Cases {
		params, _ := json.Marshal(map[string]any{"itemId": "cmd-1", "command": policytest.ShellCommand(fixture.Expand(tc.Command))})
		decision, reason := conv.orchestratorDecision(codexproto.MethodItemCommandExecutionRequestApproval, params)
		if want := map[bool]string{true: "accept", false: "decline"}[tc.Refused == ""]; decision != want || !strings.Contains(reason, tc.Refused) {
			t.Errorf("%q: %s (%s), want %s with %q", tc.Command, decision, reason, want, tc.Refused)
		}
	}
}
