package acp

import (
	"errors"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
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
// AO's own refusals, then what the agent's protocol answer says, then the
// typed OS error.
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
	switch {
	case errors.Is(err, ports.ErrChatAuthRequired):
		return errid.CauseNotSignedIn
	case errors.Is(err, ports.ErrChatUsageLimited), isACPUsageLimit(err):
		return errid.CauseRateLimited
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return errid.CauseBinaryMissing
	// Before Incompatible: initialize marks every failed handshake
	// incompatible, but an agent that went away did not refuse the protocol.
	case isACPPeerDisconnected(err):
		return errid.ChatdriverAcpCauseAgentExited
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
	case isRequest && !sdkMadeRequestError(requestErr):
		return errid.ChatdriverAcpCauseAgentError
	}
	return typed
}
