package lifecycle

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/copilot"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// copilotHook applies a Copilot hook with the state Copilot's own deriver gives
// it. permission-pending derives no state and arrives as metadata, the way the
// hook ingress forwards it with Copilot's session id.
func copilotHook(t *testing.T, m *Manager, id domain.SessionID, event, payload, tool, callID string) {
	t.Helper()
	state, ok := copilot.DeriveActivityState(event, []byte(payload))
	mustApply(t, m, id, ports.ActivitySignal{Valid: ok, State: state, Event: event, ToolName: tool, ToolUseID: callID,
		AgentSessionID: "copilot-native-1"})
}

func seedCopilot(st *fakeStore, id domain.SessionID) {
	seedSignaled(st, id, domain.ActivityActive)
	rec := st.sessions[id]
	rec.Harness = domain.HarnessCopilot
	st.sessions[id] = rec
}

const copilotPermissionPrompt = `{"notification_type":"permission_prompt","title":"Permission needed"}`

// The hooks Copilot CLI 1.0.118 sent for one prompted call: permissionRequest
// names the tool, the permission_prompt notification blocks, and the tool's
// postToolUse lifts the block.
func TestToolPrecedence_CopilotPromptBlocksUntilItsToolPosts(t *testing.T) {
	m, st, _ := newManager()
	seedCopilot(st, "mer-1")
	for _, step := range []struct {
		event, payload, tool, id string
		want                     domain.ActivityState
	}{
		{"pre-tool-use", "", "view", "call_view", domain.ActivityActive},
		{"post-tool-use", "", "view", "call_view", domain.ActivityActive},
		{"pre-tool-use", "", "bash", "call_bash", domain.ActivityActive},
		{"permission-pending", "", "bash", "", domain.ActivityActive},
		{"notification", copilotPermissionPrompt, "", "", domain.ActivityBlocked},
		{"post-tool-use", "", "bash", "call_bash", domain.ActivityActive},
		{"stop", "", "", "", domain.ActivityIdle},
	} {
		copilotHook(t, m, "mer-1", step.event, step.payload, step.tool, step.id)
		if got := stateOf(st, "mer-1"); got != step.want {
			t.Fatalf("after %s %s: state = %q, want %q", step.event, step.tool, got, step.want)
		}
	}
}

// A call approved without a prompt ("Yes, and don't ask again", or a rule)
// still fires permissionRequest but no notification: it must read active for
// its whole run, and leave nothing behind that a later prompt could borrow.
func TestToolPrecedence_CopilotApprovedCallNeverBlocks(t *testing.T) {
	m, st, _ := newManager()
	seedCopilot(st, "mer-1")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "bash", "call_1")
	copilotHook(t, m, "mer-1", "permission-pending", "", "bash", "")
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("approved call while running: state = %q, want active", got)
	}
	copilotHook(t, m, "mer-1", "post-tool-use", "", "bash", "call_1")
	if pending := m.flights["mer-1"].copilotPending; len(pending) != 0 {
		t.Fatalf("pending after the call finished = %v, want none", pending)
	}
}

// Two different tools awaiting a decision: a nameless prompt cannot say which
// one it shows, so neither tool's post may lift it. Only a turn boundary does.
func TestToolPrecedence_CopilotPromptWithTwoPendingToolsFailsClosed(t *testing.T) {
	m, st, _ := newManager()
	seedCopilot(st, "mer-1")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "bash", "call_bash")
	copilotHook(t, m, "mer-1", "permission-pending", "", "bash", "")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "edit", "call_edit")
	copilotHook(t, m, "mer-1", "permission-pending", "", "edit", "")
	copilotHook(t, m, "mer-1", "notification", copilotPermissionPrompt, "", "")
	for _, post := range []struct{ tool, id string }{{"bash", "call_bash"}, {"edit", "call_edit"}} {
		copilotHook(t, m, "mer-1", "post-tool-use", "", post.tool, post.id)
		if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
			t.Fatalf("after %s's post: state = %q, want blocked (fail closed)", post.tool, got)
		}
	}
	copilotHook(t, m, "mer-1", "stop", "", "", "")
	if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
		t.Fatalf("after stop: state = %q, want idle", got)
	}
}

// A block whose postToolUse never arrives (a lost hook, or a denial) is
// resolved by the next busy frame the activity observer reads.
func TestToolPrecedence_CopilotBlockResolvesOnTheNextBusyFrame(t *testing.T) {
	m, st, _ := newManager()
	seedCopilot(st, "mer-1")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "bash", "call_bash")
	copilotHook(t, m, "mer-1", "permission-pending", "", "bash", "")
	copilotHook(t, m, "mer-1", "notification", copilotPermissionPrompt, "", "")
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "permission-resolved", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after the observer's busy frame = %q, want active", got)
	}
}

// A prompt for tool A was answered and A is still running when another,
// unattributable prompt appears (two tools pending). A's post must not lift the
// new prompt's block: it was A's dialog that closed, not this one.
func TestToolPrecedence_CopilotUnattributedPromptOutlivesAnEarlierToolsPost(t *testing.T) {
	m, st, _ := newManager()
	seedCopilot(st, "mer-1")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "bash", "call_bash")
	copilotHook(t, m, "mer-1", "permission-pending", "", "bash", "")
	copilotHook(t, m, "mer-1", "notification", copilotPermissionPrompt, "", "")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "edit", "call_edit")
	copilotHook(t, m, "mer-1", "permission-pending", "", "edit", "")
	copilotHook(t, m, "mer-1", "pre-tool-use", "", "create", "call_create")
	copilotHook(t, m, "mer-1", "permission-pending", "", "create", "")
	copilotHook(t, m, "mer-1", "notification", copilotPermissionPrompt, "", "")
	copilotHook(t, m, "mer-1", "post-tool-use", "", "bash", "call_bash")
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("after the earlier tool's post: state = %q, want blocked while the new prompt is open", got)
	}
	copilotHook(t, m, "mer-1", "stop", "", "", "")
	if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
		t.Fatalf("after stop: state = %q, want idle", got)
	}
}
