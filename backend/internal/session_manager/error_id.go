package sessionmanager

import (
	"context"
	"errors"
	"os/exec"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the cause behind err; nil stays nil. An
// ID a deeper package attached still wins.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, spawnCause(err)), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// redactedAt redacts err for env and attaches the place's ID. The cause is read
// first: the redacted error keeps the ID but not the sentinels.
func redactedAt(place errid.Causes, err error, env map[string]string) error {
	cause := spawnCause(err)
	return errid.Wrap(errid.ForCause(place, cause), agentlaunch.RedactError(err, env))
}

// spawnCause names why a start step failed: a fact the step observed itself
// first (it is more specific than the deadline that noticed it), then stopped
// or timed out, then the refusals the manager and ports name, then the typed
// OS error.
func spawnCause(err error) errid.Cause {
	if cause := spawnFactCause(err); cause != 0 {
		return cause
	}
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
	case errors.Is(err, ports.ErrAgentAccountUnknown):
		return errid.SessionManagerCauseAccountUnknown
	case errors.Is(err, ports.ErrAgentAccountProviderMismatch):
		return errid.SessionManagerCauseAccountProviderMismatch
	case errors.Is(err, harnessendpoint.ErrIncompleteOverride):
		return errid.SessionManagerCauseEndpointOverrideIncomplete
	case harnessendpoint.IsCleartextKey(err):
		return errid.SessionManagerCauseEndpointCleartextKey
	case errors.Is(err, errPromptBlockedByDialog):
		return errid.SessionManagerCausePromptBlockedByDialog
	case errors.Is(err, ports.ErrChatPromptStalled):
		return errid.SessionManagerCausePromptStalled
	case errors.Is(err, ports.ErrChatUsageLimited):
		return errid.CauseRateLimited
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
	case errors.As(err, &setupErr):
		if cause := setupExitCause(setupErr.Err); cause != 0 {
			return cause
		}
	}
	return typed
}

// setupExitCause names the shell's own exit statuses for a command it could
// not run: 127 not found, 126 found but not runnable. 0 for any other ending.
func setupExitCause(err error) errid.Cause {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ProcessState == nil || !exitErr.Exited() {
		return 0
	}
	switch exitErr.ExitCode() {
	case 127:
		return errid.SessionManagerCauseSetupCommandNotFound
	case 126:
		return errid.SessionManagerCauseSetupCommandNotExecutable
	}
	return 0
}

// spawnFact keeps a fact a start step observed next to its error. Error and
// Unwrap pass through, so the text and errors.Is are unchanged.
type spawnFact struct {
	err   error
	cause errid.Cause
}

func (f spawnFact) Error() string { return f.err.Error() }
func (f spawnFact) Unwrap() error { return f.err }

func withSpawnFact(cause errid.Cause, err error) error {
	if err == nil {
		return nil
	}
	return spawnFact{err: err, cause: cause}
}

// spawnFactCause is the outermost fact recorded in err's chain, or 0.
func spawnFactCause(err error) errid.Cause {
	var fact spawnFact
	if errors.As(err, &fact) {
		return fact.cause
	}
	return 0
}

// endpointFact names why the agent's custom endpoint environment failed: a
// project override without its key, a key that would go over plain HTTP, the
// OS's own error, or else an endpoint record that cannot be read.
func endpointFact(err error) error {
	switch {
	case errors.Is(err, harnessendpoint.ErrIncompleteOverride), harnessendpoint.IsCleartextKey(err), errid.SharedCause(err) != 0:
		return err
	}
	return withSpawnFact(errid.SessionManagerCauseEndpointUnreadable, err)
}

// sessionDeletedFact names a store write that failed because the session was
// deleted while it started. The store and lifecycle report that only as text,
// so the session is looked up; a store failure keeps its own cause.
func (m *Manager) sessionDeletedFact(ctx context.Context, id domain.SessionID, err error) error {
	if err == nil || errid.SharedCause(err) != 0 {
		return err
	}
	if _, found, readErr := m.store.GetSession(ctx, id); readErr == nil && !found {
		return withSpawnFact(errid.SessionManagerCauseSessionDeleted, err)
	}
	return err
}
