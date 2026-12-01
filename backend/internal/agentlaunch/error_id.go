package agentlaunch

import "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"

// atPlace attaches the place's ID to err for its typed OS cause; nil stays nil.
// Deferred by each of the package's operations, so every return carries it.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, errid.SharedCause(err)), err)
}
