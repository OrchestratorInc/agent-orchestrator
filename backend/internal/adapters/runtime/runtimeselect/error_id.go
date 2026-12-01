package runtimeselect

import "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"

// atPlace attaches the place's ID for err's typed OS cause; nil stays nil.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, errid.SharedCause(err)), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}
