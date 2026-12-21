package chat

import (
	"errors"
	"fmt"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestAgentSwitchErrorCodeNamesTheCauseOfAnUnavailableRefusal(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnavailable, Cause: ports.ErrChatDriverUnavailable}, "driver_unavailable"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnavailable, Cause: ports.ErrChatAuthRequired}, "auth_required"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnavailable}, "unavailable"},
		{fmt.Errorf("start: %w", errors.Join(ports.ErrChatDriverUnavailable, sourceRestoreError{ports.ErrChatAuthRequired})), "driver_unavailable"},
		{errors.Join(errors.New("target crashed"), sourceRestoreError{ports.ErrChatAuthRequired}), "error"},
		{errors.Join(sourceRestoreError{errors.New("resume failed")}, ports.ErrChatAuthRequired), "auth_required"},
		{errors.Join(ports.ErrChatDriverUnavailable, ports.ErrAgentBinaryNotFound), "not_installed"},
		{errors.Join(sourceRestoreError{ports.ErrChatAuthRequired}, fmt.Errorf("start: %w", ports.ErrChatAuthRequired)), "auth_required"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Cause: ports.ErrChatDriverUnavailable}, "recovery_required"},
	} {
		if got := agentSwitchErrorCode(tc.err); got != tc.want {
			t.Errorf("agentSwitchErrorCode(%v) = %q, want %q", tc.err, got, tc.want)
		}
	}
}
