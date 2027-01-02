package acp

import (
	"context"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorpolicy/policytest"
)

// AO Cloud runs the same cases, so the two can't drift apart.
func TestOrchestratorPolicyCases(t *testing.T) {
	fixture := policytest.New(t)
	conv := &conversation{noFileEdits: true, workDir: fixture.WorkDir, writableDir: fixture.Artifacts,
		permissionMode: ports.PermissionModeBypassPermissions, tools: map[string]*toolState{}, events: make(chan ports.ChatEvent, 2*len(policytest.Cases)), closing: make(chan struct{})}
	for _, tc := range policytest.Cases {
		response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute),
				RawInput: map[string]any{"command": fixture.Expand(tc.Command)}},
			Options: []acpsdk.PermissionOption{
				{OptionId: "once", Kind: acpsdk.PermissionOptionKindAllowOnce}, {OptionId: "no", Kind: acpsdk.PermissionOptionKindRejectOnce},
			},
		})
		if err != nil || response.Outcome.Selected == nil {
			t.Fatalf("%q: %#v, %v", tc.Command, response, err)
		}
		reason, _ := response.Meta[denyReasonMeta].(string)
		if want := map[bool]string{true: "once", false: "no"}[tc.Refused == ""]; string(response.Outcome.Selected.OptionId) != want || !strings.Contains(reason, tc.Refused) {
			t.Errorf("%q: %s (%s), want %s with %q", tc.Command, response.Outcome.Selected.OptionId, reason, want, tc.Refused)
		}
	}
}
