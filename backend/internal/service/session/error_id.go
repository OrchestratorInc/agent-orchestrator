package session

import "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"

// refuseAt attaches the place's ID for a cause the place decided itself.
func refuseAt(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// storeAt attaches the place's ID to a failed read; a stopped or timed-out
// request is named, anything else is the place's 00.
func storeAt(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, errid.SharedCause(err)), err)
}
