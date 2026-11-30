package opencodev2

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// DeriveActivityState maps normalized events emitted by the managed OpenCode 2
// plugin onto AO activity states.
func DeriveActivityState(event string, _ []byte) (domain.ActivityState, bool) {
	switch event {
	case "session-start", "active", "user-prompt-submit", "permission-resolved", "pre-tool-use", "post-tool-use", "post-tool-use-failure":
		return domain.ActivityActive, true
	case "permission-blocked":
		return domain.ActivityBlocked, true
	// idle ends work reported after a turn's stop without being a turn boundary.
	case "stop", "idle":
		return domain.ActivityIdle, true
	default:
		return "", false
	}
}
