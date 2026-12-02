package chat

import (
	"errors"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the cause behind err; nil stays nil. An
// ID the driver already attached deeper still wins.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, chatCause(err)), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// chatCause names why a chat start step failed: stopped or timed out first,
// then the fact the step recorded, then the chat refusals ports names, then
// the typed OS error.
func chatCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	if cause := chatFactCause(err); cause != 0 {
		return cause
	}
	var capability *ports.ChatCapabilityError
	var unsettled *ports.ChatHistoryUnsettledError
	switch {
	case errors.Is(err, ports.ErrChatAuthRequired):
		return errid.CauseNotSignedIn
	case errors.Is(err, ports.ErrChatUsageLimited):
		return errid.CauseRateLimited
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return errid.CauseBinaryMissing
	// Before ErrChatUnsupported, which it unwraps to: the missing capability is
	// the fact.
	case errors.As(err, &capability):
		return errid.ServiceChatCauseCapabilityMissing
	case errors.As(err, &unsettled):
		return historyMismatchCause(unsettled.Dimensions)
	case errors.Is(err, ports.ErrChatHistoryLoadFailed):
		return errid.ServiceChatCauseHistoryLoadFailed
	case errors.Is(err, ports.ErrChatHistoryUnavailable):
		return errid.ServiceChatCauseHistoryUnavailable
	case errors.Is(err, ErrConfigOptionsUnsupported):
		return errid.ServiceChatCauseConfigOptionsUnsupported
	case errors.Is(err, ports.ErrChatConfigOptionInvalid):
		return errid.ServiceChatCauseOptionRejected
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

// historyMismatchCause names the strongest reason a stored conversation's
// history could not be trusted: another native thread, then an unsettled last
// turn, then text AO recorded that the agent's history lacks.
func historyMismatchCause(dimensions []ports.ChatHistoryMismatchDimension) errid.Cause {
	switch {
	case slices.Contains(dimensions, ports.ChatHistoryMismatchNativeIdentity):
		return errid.ServiceChatCauseHistoryIdentityMismatch
	case slices.Contains(dimensions, ports.ChatHistoryMismatchUnsettledBoundary),
		slices.Contains(dimensions, ports.ChatHistoryMismatchTrustedTurn):
		return errid.ServiceChatCauseHistoryBoundaryUnsettled
	case len(dimensions) > 0:
		return errid.ServiceChatCauseHistoryTextMismatch
	}
	return 0
}

// chatFact keeps the fact that decided a failure next to its error. Error and
// Unwrap pass through, so the text and errors.Is are unchanged.
type chatFact struct {
	err   error
	cause errid.Cause
}

func (f chatFact) Error() string { return f.err.Error() }
func (f chatFact) Unwrap() error { return f.err }

func withChatFact(cause errid.Cause, err error) error {
	if err == nil {
		return nil
	}
	return chatFact{err: err, cause: cause}
}

// chatFactCause is the outermost fact recorded in err's chain, or 0.
func chatFactCause(err error) errid.Cause {
	var fact chatFact
	if errors.As(err, &fact) {
		return fact.cause
	}
	return 0
}

// firstCause is cause, or fallback when cause is 0.
func firstCause(cause, fallback errid.Cause) errid.Cause {
	if cause != 0 {
		return cause
	}
	return fallback
}
