package session

import (
	"errors"
	"testing"

	aoerrors "github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// AO-DAEMON-C5/CB/C9: the API error kept only its code, so Sentry showed the
// handler and never the failure that caused it.
func TestAPIErrorKeepsTheFailureForReports(t *testing.T) {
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
		origin := mapped.ReportOrigin()
		if origin == nil || !errors.Is(origin, tc.sentinel) {
			t.Fatalf("%s lost the failure it was mapped from: %v", tc.code, origin)
		}
		errorstest.RequireOriginStack(t, origin, "service/session")
		// Reports only: matching, error_type and grouping see the API error
		// exactly as before.
		if mapped.Cause != nil || errors.Is(mapped, tc.sentinel) || telemetrymeta.ErrorType(mapped) != "api_error" {
			t.Fatalf("%s: the kept failure changed matching or grouping", tc.code)
		}
	}
}

// A spawn stage error that no session mapping knows still reaches the
// spawn-specific mapping, and a mapped one keeps its failure for reports.
func TestSpawnAPIErrorStillMapsUnknownStageErrors(t *testing.T) {
	var mapped *apierr.Error
	if !errors.As(toSpawnAPIError(aoerrors.Errorf("spawn: %w", errors.New("plain"))), &mapped) || mapped.Code != "SPAWN_INTERNAL" || mapped.ReportOrigin() == nil {
		t.Fatalf("unmapped spawn error = %v", mapped)
	}
	if !errors.As(toSpawnAPIError(aoerrors.Errorf("spawn: %w", ports.ErrChatResumeFailed)), &mapped) || mapped.Code != "CHAT_RESUME_FAILED" || mapped.ReportOrigin() == nil {
		t.Fatalf("mapped spawn error = %v", mapped)
	}
}

// recordRestored maps the restore's API error again through actionErrorText;
// it must not be mapped a second time.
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
