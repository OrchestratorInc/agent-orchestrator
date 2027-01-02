package lifecycle

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// Copilot CLI reports a tool call that needs a decision twice, and neither
// report is enough on its own. permissionRequest names the tool but fires
// before Copilot's rules engine, so it also fires for calls a "don't ask
// again" answer or a rule then approves without a prompt. The permission_prompt
// notification fires only when the prompt is shown, but names no tool. So
// permissionRequest arrives as the stateless permission-pending event and only
// records the tool's name, and the notification's block borrows that name to
// correlate with the tool's post, when exactly one name is pending.

// copilotPermissionPendingEvent is the AO event Copilot's permissionRequest
// hook is installed as.
const copilotPermissionPendingEvent = "permission-pending"

// noteCopilotPermissionPendingLocked records a pending decision for toolName.
// Caller must hold m.mu.
func (m *Manager) noteCopilotPermissionPendingLocked(id domain.SessionID, toolName string) {
	f := m.flights[id]
	if f == nil {
		f = &toolFlight{inflight: map[string]string{}}
		m.flights[id] = f
	}
	if f.copilotPending == nil || len(f.copilotPending) >= maxInflightTools {
		f.copilotPending = map[string]int{}
	}
	f.copilotPending[toolName]++
}

// settleCopilotPending drops one pending decision for a tool whose call
// finished: it was approved, by the user or by a rule, or it failed.
func (f *toolFlight) settleCopilotPending(toolName string) {
	if f == nil || f.copilotPending[toolName] == 0 {
		return
	}
	if f.copilotPending[toolName] == 1 {
		delete(f.copilotPending, toolName)
		return
	}
	f.copilotPending[toolName]--
}

// takeCopilotPendingName returns the one pending tool name a nameless block
// can be attributed to. With none or several pending it returns false, and the
// block stays uncorrelated: only a turn boundary or the next rendered frame
// lifts it.
func (f *toolFlight) takeCopilotPendingName() (string, bool) {
	if f == nil || len(f.copilotPending) != 1 {
		return "", false
	}
	for name, count := range f.copilotPending {
		if count != 1 {
			return "", false
		}
		delete(f.copilotPending, name)
		return name, true
	}
	return "", false
}
