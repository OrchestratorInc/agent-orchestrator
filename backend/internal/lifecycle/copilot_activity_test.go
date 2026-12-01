package lifecycle

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/copilot"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// The hook sequence Copilot CLI 1.0.118 sent for one approval: a read that
// needs no approval, then a shell command whose permissionRequest names the
// tool but carries no call id. The session reads blocked from the request
// until that command's postToolUse, and active while tools run.
func TestToolPrecedence_CopilotPermissionRequestBlocksUntilItsToolPosts(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	for _, step := range []struct {
		event, tool, id string
		want            domain.ActivityState
	}{
		{"pre-tool-use", "view", "call_view", domain.ActivityActive},
		{"post-tool-use", "view", "call_view", domain.ActivityActive},
		{"pre-tool-use", "bash", "call_bash", domain.ActivityActive},
		{"permission-request", "bash", "", domain.ActivityBlocked},
		{"post-tool-use", "bash", "call_bash", domain.ActivityActive},
		{"stop", "", "", domain.ActivityIdle},
	} {
		state, ok := copilot.DeriveActivityState(step.event, nil)
		if !ok {
			t.Fatalf("copilot.DeriveActivityState(%q) derived nothing", step.event)
		}
		mustApply(t, m, "mer-1", sig(state, step.event, step.tool, step.id))
		if got := stateOf(st, "mer-1"); got != step.want {
			t.Fatalf("after %s %s: state = %q, want %q", step.event, step.tool, got, step.want)
		}
	}
}

// A block whose postToolUse never arrives (a lost hook) is resolved by the
// next busy frame the activity observer reads.
func TestToolPrecedence_CopilotBlockResolvesOnTheNextBusyFrame(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "bash", "call_bash"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "bash", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "permission-resolved", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after the observer's busy frame = %q, want active", got)
	}
}
