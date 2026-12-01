package chat

import (
	"errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the cause behind err; nil stays nil. An
// ID the driver already attached deeper still wins.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, chatCause(err)), err)
}

// chatCause names why a chat start step failed: stopped or timed out first,
// then the chat refusals ports names, then the typed OS error.
func chatCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	switch {
	case errors.Is(err, ports.ErrChatAuthRequired):
		return errid.CauseNotSignedIn
	case errors.Is(err, ports.ErrChatUsageLimited):
		return errid.CauseRateLimited
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return errid.CauseBinaryMissing
	case errors.Is(err, ports.ErrChatUnsupported):
		return errid.ServiceChatCauseNotSupported
	case errors.Is(err, ports.ErrChatDriverUnavailable):
		return errid.ServiceChatCauseDriverUnavailable
	case errors.Is(err, ports.ErrChatDriverIncompatible):
		return errid.ServiceChatCauseIncompatible
	case errors.Is(err, ports.ErrChatPermissionModeUnsupported):
		return errid.ServiceChatCausePermissionModeUnsupported
	case errors.Is(err, ports.ErrChatRecoveryInconclusive):
		return errid.ServiceChatCauseRecoveryInconclusive
	case errors.Is(err, ports.ErrChatResumeFailed):
		return errid.ServiceChatCauseResumeFailed
	case errors.Is(err, ports.ErrChatHostNotRunning):
		return errid.ServiceChatCauseHostNotRunning
	case errors.Is(err, ports.ErrSessionNotFound):
		return errid.ServiceChatCauseSessionNotFound
	}
	return typed
}
