package controllers

import (
	"strings"
	"testing"

	"runtime"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		_, err := optionalPositiveInt64("0")
		return err
	}()
	stack, ok := err.(interface{ StackTrace() []uintptr })
	if !ok || len(stack.StackTrace()) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stack.StackTrace()).Next()
	if got := frame.Function; !strings.HasSuffix(got, "optionalPositiveInt64") {
		t.Fatalf("innermost frame = %q, want optionalPositiveInt64", got)
	}
}
