package ports

import (
	"runtime"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := ValidateChatFileReference(ChatFileReference{ReferenceFormat: "numbered-v2"})
	errorstest.RequireOriginStack(t, err, "ports")
	if got, want := err.Error(), "invalid annotation reference format"; got != want {
		t.Fatalf("error text = %q, want %q", got, want)
	}
	for _, sentinel := range []error{ErrSCMNotFound, ErrStyledTerminalOutputUnavailable} {
		errorstest.RequireStackless(t, sentinel)
	}
}

// AO-DAEMON-50: a provider-reported failure reached Sentry with no frames,
// because the failure value recorded no stack where the adapter built it.
func TestChatProviderFailureCarriesOriginStack(t *testing.T) {
	err := NewChatProviderFailure("Provider error", "", ErrChatAuthRequired)
	var stacked interface{ StackTrace() []uintptr }
	if !errors.As(err, &stacked) || len(stacked.StackTrace()) == 0 {
		t.Fatalf("%T carries no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stacked.StackTrace()).Next()
	if !strings.HasSuffix(frame.Function, "ports.TestChatProviderFailureCarriesOriginStack") {
		t.Fatalf("stack starts in %s, want the caller of NewChatProviderFailure", frame.Function)
	}
	if !errors.Is(err, ErrChatAuthRequired) || err.Error() != "Provider error" {
		t.Fatalf("failure = %q, lost its cause or text", err)
	}
}
