package sessionmanager

import (
	"errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the cause behind err; nil stays nil. An
// ID a deeper package attached still wins.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, spawnCause(err)), err)
}

// redactedAt redacts err for env and attaches the place's ID. The cause is read
// first: the redacted error keeps the ID but not the sentinels.
func redactedAt(place errid.Causes, err error, env map[string]string) error {
	cause := spawnCause(err)
	return errid.Wrap(errid.ForCause(place, cause), agentlaunch.RedactError(err, env))
}

// spawnCause names why a start step failed: stopped or timed out first, then
// the refusals the manager and ports name, then the typed OS error.
func spawnCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	var setupErr *SetupStepError
	// A step stopped at its time limit holds only the killed process.
	if errors.As(err, &setupErr) && setupErr.TimedOut {
		return errid.CauseTimeout
	}
	switch {
	case errors.Is(err, ErrMissingHarness):
		return errid.SessionManagerCauseHarnessRequired
	case errors.Is(err, ErrHarnessInstallActive):
		return errid.SessionManagerCauseInstallActive
	case errors.Is(err, ErrUnknownHarness):
		return errid.SessionManagerCauseUnknownHarness
	case errors.Is(err, ErrTerminalUnsupported):
		return errid.SessionManagerCauseTerminalUnsupported
	case errors.Is(err, ErrSpawnPermissionExceedsPolicy):
		return errid.SessionManagerCausePermissionExceedsPolicy
	case errors.Is(err, ErrUnsupportedModel):
		return errid.SessionManagerCauseModelUnsupported
	case errors.Is(err, ports.ErrUnsupportedEffort):
		return errid.SessionManagerCauseEffortUnsupported
	case errors.Is(err, ports.ErrModelCapabilitiesUnavailable):
		return errid.SessionManagerCauseModelCatalogUnavailable
	case errors.Is(err, ErrArtifactOutputUnavailable):
		return errid.SessionManagerCauseArtifactOutputUnavailable
	case errors.Is(err, ports.ErrAgentAccountDefaultUnusable):
		return errid.SessionManagerCauseAccountUnusable
	case errors.Is(err, ports.ErrChatAuthRequired), errors.Is(err, ports.ErrAgentAuthRequired), errors.Is(err, ports.ErrAgentAccountSignedOut):
		return errid.CauseNotSignedIn
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return errid.CauseBinaryMissing
	case errors.Is(err, ports.ErrChatUnsupported):
		return errid.SessionManagerCauseChatUnsupported
	case errors.Is(err, ports.ErrChatDriverUnavailable):
		return errid.SessionManagerCauseChatDriverUnavailable
	case errors.Is(err, ports.ErrChatDriverIncompatible):
		return errid.SessionManagerCauseChatDriverIncompatible
	case errors.Is(err, ports.ErrChatPermissionModeUnsupported):
		return errid.SessionManagerCausePermissionModeUnsupported
	case errors.Is(err, ports.ErrRuntimePrerequisite):
		return errid.SessionManagerCauseRuntimePrerequisiteMissing
	case errors.As(err, &setupErr) && typed == 0:
		return errid.SessionManagerCauseSetupStepFailed
	}
	return typed
}
