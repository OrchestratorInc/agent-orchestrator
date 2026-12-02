package session

import "github.com/aoagents/agent-orchestrator/backend/pkg/errid"

// refuseAt attaches the place's ID for a cause the place decided itself.
func refuseAt(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// storeAt attaches the place's ID to a failed read: a stopped or timed-out
// request, or the store's own fact (SharedCause reads SQLite result codes),
// is named; anything else is the place's 00.
func storeAt(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, errid.SharedCause(err)), err)
}
