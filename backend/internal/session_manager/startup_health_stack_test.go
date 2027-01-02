package sessionmanager

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A sentinel the health check returned as it was reached Sentry with no stack
// (AO-DAEMON-5J). The check now records where it returned it.
func TestStartupHealthSentinelFailuresCarryAStack(t *testing.T) {
	rec := domain.SessionRecord{ID: "mer-chat", ProjectID: "mer", Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, Metadata: domain.SessionMetadata{WorkspacePath: "/ws/chat", Branch: "ao/chat/root", ProviderConversationID: "thread-1"}, Activity: domain.Activity{State: domain.ActivityActive}}

	t.Run("probe sentinel", func(t *testing.T) {
		m, st, _, _ := newLifecycleManager()
		m.chat = &healthCheckLauncher{err: ports.ErrChatRecoveryInconclusive}
		st.sessions[rec.ID] = rec
		err := m.checkSessionHealth(context.Background(), rec)
		if !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
			t.Fatalf("error = %v", err)
		}
		errorstest.RequireOriginStack(t, err, "session_manager")
	})
	t.Run("no chat service", func(t *testing.T) {
		m, st, _, _ := newLifecycleManager()
		m.chat = nil
		st.sessions[rec.ID] = rec
		err := m.checkSessionHealth(context.Background(), rec)
		if !errors.Is(err, ports.ErrChatUnsupported) {
			t.Fatalf("error = %v", err)
		}
		errorstest.RequireOriginStack(t, err, "session_manager")
	})
}
