package chat

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// captureChatFault reports a Chat failure that never reaches an HTTP response
// (turn dispatch, event projection, provider errors, hibernation wake) to
// Sentry and counts it as ao.chat.turn_failed. Signed-out agents, usage limits
// and canceled work are expected and stay out.
func captureChatFault(ctx context.Context, err error, harness domain.AgentHarness, operation, reason string) {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, ports.ErrAgentAuthRequired) || errors.Is(err, ports.ErrChatAuthRequired) || errors.Is(err, ports.ErrChatUsageLimited) ||
		domain.ParseConversationUsageLimit(err.Error(), nil) != nil {
		return
	}
	extra := map[string]string{"agent": string(harness)}
	if reason != "" {
		extra["reason"] = reason
	}
	sentryobs.CaptureBackground(context.WithoutCancel(ctx), err, "chat", operation, extra)
	failuretelemetry.ChatFault(ctx, harness, operation, reason, err)
}
