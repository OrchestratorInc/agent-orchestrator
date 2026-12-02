package acp

import (
	"errors"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the cause behind err; nil stays nil.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, acpCause(err)), err)
}

// acpCause names why a start step failed: stopped or timed out first (a
// deadline that ends the agent is the deadline's fault, not the agent's), then
// the fact AO recorded where it decided the failure, then what the agent's
// protocol answer says, then AO's own refusals, then the typed OS error.
func acpCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	var requestErr *acpsdk.RequestError
	isRequest := errors.As(err, &requestErr)
	if isRequest && sdkMadeRequestError(requestErr) {
		// The SDK ends a request its caller's context ended; the reason is text.
		reason, _ := requestErr.Data.(map[string]any)["error"].(string)
		switch {
		case strings.Contains(reason, "context deadline exceeded"):
			return errid.CauseTimeout
		case strings.Contains(reason, "context canceled"):
			return errid.CauseCancelled
		}
	}
	if cause := acpFactCause(err); cause != 0 {
		return cause
	}
	switch {
	case errors.Is(err, ports.ErrChatAuthRequired):
		return errid.CauseNotSignedIn
	case errors.Is(err, ports.ErrChatUsageLimited), isACPUsageLimit(err):
		return errid.CauseRateLimited
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return errid.CauseBinaryMissing
	// Before any code: an agent that went away answered nothing.
	case isACPPeerDisconnected(err):
		return errid.ChatdriverAcpCauseAgentExited
	case errors.Is(err, ports.ErrChatHistoryLoadFailed):
		return errid.ChatdriverAcpCauseHistoryLoadFailed
	// Before the sentinels a failed step wraps it in: the agent's own answer is
	// the more specific fact.
	case isRequest && !sdkMadeRequestError(requestErr):
		return agentCodeCause(requestErr.Code)
	case errors.Is(err, ErrACPSetterUnsupported):
		return errid.ChatdriverAcpCauseSetterUnsupported
	case errors.Is(err, ports.ErrChatConfigOptionInvalid):
		return errid.ChatdriverAcpCauseModelRejected
	case errors.Is(err, ports.ErrChatDriverIncompatible):
		return errid.ChatdriverAcpCauseIncompatible
	case errors.Is(err, ports.ErrChatHostNotRunning):
		return errid.ChatdriverAcpCauseHostNotRunning
	case errors.Is(err, ports.ErrChatRecoveryInconclusive):
		return errid.ChatdriverAcpCauseRecoveryInconclusive
	case errors.Is(err, ports.ErrChatDriverUnavailable):
		return errid.ChatdriverAcpCauseDriverUnavailable
	case errors.Is(err, ports.ErrChatCapabilityUnavailable):
		return errid.ChatdriverAcpCauseCapabilityUnavailable
	case errors.Is(err, ports.ErrChatPermissionModeUnsupported):
		return errid.ChatdriverAcpCausePermissionModeUnsupported
	case errors.Is(err, ports.ErrUnsupportedEffort):
		return errid.ChatdriverAcpCauseEffortUnsupported
	}
	return typed
}

// agentCodeCause names a JSON-RPC error the agent itself answered with. -32000
// (sign in) and a 429 usage limit are named before this, by their sentinels.
func agentCodeCause(code int) errid.Cause {
	switch code {
	case -32601:
		return errid.ChatdriverAcpCauseAgentMethodNotFound
	case -32602:
		return errid.ChatdriverAcpCauseAgentInvalidParams
	case -32603:
		return errid.ChatdriverAcpCauseAgentInternalError
	case acpResourceNotFound:
		return errid.ChatdriverAcpCauseAgentResourceNotFound
	}
	return errid.ChatdriverAcpCauseAgentErrorOtherCode
}

// acpFact keeps the fact that decided a failure next to its error. Error and
// Unwrap pass through, so the text and errors.Is are unchanged.
type acpFact struct {
	err   error
	cause errid.Cause
}

func (f acpFact) Error() string { return f.err.Error() }
func (f acpFact) Unwrap() error { return f.err }

func withACPFact(cause errid.Cause, err error) error {
	if err == nil {
		return nil
	}
	return acpFact{err: err, cause: cause}
}

// acpFactCause is the outermost fact recorded in err's chain, or 0.
func acpFactCause(err error) errid.Cause {
	var fact acpFact
	if errors.As(err, &fact) {
		return fact.cause
	}
	return 0
}

// adoptAgentExit carries how the agent ended when it went away while AO was
// opening its conversation. The chat host records that before it closes AO's
// connection; its ID is deeper than this driver's, so errid.Of reports it.
// Any other failure is returned unchanged.
func adoptAgentExit(cfg LaunchConfig, err error) error {
	if err == nil || !isACPPeerDisconnected(err) || cfg.DataDir == "" || cfg.SessionID == "" {
		return err
	}
	if id, ok := persistenthost.TakeHandshakeExit(cfg.DataDir, string(cfg.SessionID)); ok {
		return errid.Wrap(id, err)
	}
	return err
}
