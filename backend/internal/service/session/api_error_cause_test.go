package session

import (
	"errors"
	"testing"

	aoerrors "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// AO-DAEMON-C5/CB/C9: the API error kept only its code, so Sentry showed the
// handler and never the failure that caused it.
func TestAPIErrorKeepsTheFailureAsItsCause(t *testing.T) {
	for _, tc := range []struct {
		sentinel error
		code     string
	}{
		{ports.ErrChatResumeFailed, "CHAT_RESUME_FAILED"},
		{ports.ErrChatDriverUnavailable, "CHAT_DRIVER_UNAVAILABLE"},
		{ports.ErrChatRecoveryInconclusive, "CHAT_RECOVERY_INCONCLUSIVE"},
	} {
		failure := aoerrors.Errorf("resume chat: %w", tc.sentinel)
		var mapped *apierr.Error
		if !errors.As(toAPIError(failure), &mapped) || mapped.Code != tc.code {
			t.Fatalf("toAPIError(%v) = %v, want code %s", failure, mapped, tc.code)
		}
		if mapped.Cause == nil || !errors.Is(mapped.Cause, tc.sentinel) {
			t.Fatalf("%s lost its cause: %v", tc.code, mapped.Cause)
		}
		errorstest.RequireOriginStack(t, mapped.Cause, "service/session")
	}
}

// A spawn stage error that no session mapping knows must still reach the
// spawn-specific mapping once mapped errors carry their cause.
func TestSpawnAPIErrorStillMapsUnknownStageErrors(t *testing.T) {
	var mapped *apierr.Error
	if !errors.As(toSpawnAPIError(aoerrors.Errorf("spawn: %w", errors.New("plain"))), &mapped) {
		t.Fatal("unmapped spawn error did not become an API error")
	}
	if !errors.As(toSpawnAPIError(aoerrors.Errorf("spawn: %w", ports.ErrChatResumeFailed)), &mapped) || mapped.Code != "CHAT_RESUME_FAILED" || mapped.Cause == nil {
		t.Fatalf("mapped spawn error = %v", mapped)
	}
}

// recordRestored maps the restore's API error again through actionErrorText;
// its retained cause must not be mapped a second time.
func TestAPIErrorIsNotMappedAgain(t *testing.T) {
	first := toAPIError(aoerrors.Errorf("resume chat: %w", ports.ErrChatRecoveryInconclusive))
	var once, twice *apierr.Error
	if !errors.As(first, &once) || !errors.As(toAPIError(first), &twice) || twice.Message != once.Message {
		t.Fatalf("second mapping changed the message: %q -> %q", once.Message, twice.Message)
	}
	if got := actionErrorText(first); got != once.Message {
		t.Fatalf("actionErrorText = %q, want %q", got, once.Message)
	}
}
