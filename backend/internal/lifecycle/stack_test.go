package lifecycle

import (
	"context"
	"strings"
	"testing"

	"runtime"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		err := New(newFakeStore(), nil).ApplyActivitySignal(context.Background(), "missing", ports.ActivitySignal{Valid: true, State: domain.ActivityActive})
		if !errors.Is(err, ports.ErrSessionNotFound) {
			t.Fatalf("lost sentinel identity: %v", err)
		}
		return err
	}()
	stack, ok := err.(interface{ StackTrace() []uintptr })
	if !ok || len(stack.StackTrace()) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stack.StackTrace()).Next()
	if got := frame.Function; !strings.HasSuffix(got, "(*Manager).ApplyActivitySignal") {
		t.Fatalf("innermost frame = %q, want (*Manager).ApplyActivitySignal", got)
	}
}
