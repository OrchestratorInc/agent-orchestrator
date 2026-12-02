package agentlaunch

import (
	"errors"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID to err for the fact the operation recorded,
// else its typed OS cause; nil stays nil. Deferred by each of the package's
// operations, so every return carries it.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	cause := errid.SharedCause(err)
	var fact launchFact
	if errors.As(err, &fact) {
		cause = fact.cause
	}
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// launchFact keeps the fact that decided a failure next to its error. Error
// and Unwrap pass through, so the text and errors.Is are unchanged.
type launchFact struct {
	err   error
	cause errid.Cause
}

func (f launchFact) Error() string { return f.err.Error() }
func (f launchFact) Unwrap() error { return f.err }
