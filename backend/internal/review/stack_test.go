package review

import (
	"strings"
	"testing"

	"runtime"

	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		_, err := extendTree(nil, map[int]procmem.Identity{5: {PPID: procmem.UnknownPPID}})
		return err
	}()
	stack, ok := err.(interface{ StackTrace() []uintptr })
	if !ok || len(stack.StackTrace()) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stack.StackTrace()).Next()
	if got := frame.Function; !strings.HasSuffix(got, "extendTree") {
		t.Fatalf("innermost frame = %q, want extendTree", got)
	}
}
