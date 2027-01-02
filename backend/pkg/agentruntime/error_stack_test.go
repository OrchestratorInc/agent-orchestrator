package agentruntime

import (
	"errors"
	"runtime"
	"strings"
	"testing"
)

// errorstest.RequireOriginStack only names packages under internal/, so this
// checks the same thing for a pkg/ package.
func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := BuildLaunchCommand(LaunchConfig{})
	var stacked interface{ StackTrace() []uintptr }
	if !errors.As(err, &stacked) {
		t.Fatalf("%T carries no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stacked.StackTrace()).Next()
	if want := "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/agentruntime."; !strings.HasPrefix(frame.Function, want) {
		t.Fatalf("stack starts in %s, want a %s function", frame.Function, want)
	}
}
