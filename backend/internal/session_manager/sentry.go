package sessionmanager

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// captureBackgroundFault reports a session-manager failure that happens off
// the request path to Sentry. Expected user state stays out: a signed-out
// agent, the user's own setup script failing, and canceled work.
func captureBackgroundFault(ctx context.Context, err error, operation, reason string) {
	captureBackgroundFaultFor(ctx, err, operation, reason, "")
}

// captureBackgroundFaultFor is captureBackgroundFault for a failure that
// belongs to one agent. The agent's harness id (claude-code, codex...) is a
// fixed registry name, never user text; it splits "the start failed" by which
// agent failed to start, which the cause alone did not say.
func captureBackgroundFaultFor(ctx context.Context, err error, operation, reason string, agent domain.AgentHarness) {
	if isExpectedSessionFailure(err) {
		return
	}
	extra := map[string]string{}
	if reason != "" {
		extra["reason"] = reason
	}
	if agent != "" {
		extra["agent"] = string(agent)
	}
	sentryobs.CaptureBackground(ctx, err, "session_manager", operation, extra)
}

func isExpectedSessionFailure(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return true
	}
	if errors.Is(err, ports.ErrAgentAuthRequired) || errors.Is(err, ports.ErrChatAuthRequired) || errors.Is(err, ports.ErrChatUsageLimited) ||
		errors.Is(err, ports.ErrAgentModelDiscoverySignInRequired) ||
		// A repository with no remote and no recorded default branch: the API
		// already answers this as an invalid request, with the command that fixes it.
		errors.Is(err, ports.ErrWorkspaceDefaultBranchUnresolved) {
		return true
	}
	var setupErr *SetupStepError
	return errors.As(err, &setupErr)
}
