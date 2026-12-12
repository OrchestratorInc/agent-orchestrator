package agy

import (
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// DeriveActivityState maps an Agy hook event onto an AO activity state. The
// bool is false when the event carries no activity signal.
//
// event is the AO hook sub-command name installed in the managed AGY hook:
// "pre-invocation", "post-tool-use", or "stop".
func DeriveActivityState(event string, payload []byte) (domain.ActivityState, bool) {
	switch event {
	case "pre-invocation", "post-tool-use":
		return domain.ActivityActive, true
	case "stop":
		var stop struct {
			FullyIdle *bool `json:"fullyIdle"`
		}
		if json.Unmarshal(payload, &stop) == nil && stop.FullyIdle != nil && !*stop.FullyIdle {
			return "", false
		}
		return domain.ActivityIdle, true
	default:
		return "", false
	}
}
