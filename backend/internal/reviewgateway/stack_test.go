package reviewgateway

import (
	"strings"
	"testing"

	"runtime"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		_, err := PrepareHostTrustedEnvironment("", "reviewer")
		return err
	}()
	stack, ok := err.(interface{ StackTrace() []uintptr })
	if !ok || len(stack.StackTrace()) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stack.StackTrace()).Next()
	if got := frame.Function; !strings.HasSuffix(got, "PrepareHostTrustedEnvironment") {
		t.Fatalf("innermost frame = %q, want PrepareHostTrustedEnvironment", got)
	}
}
