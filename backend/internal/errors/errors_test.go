package errors

import (
	"context"
	"fmt"
	"testing"

	"github.com/getsentry/sentry-go"
)

func TestStackAndWrapping(t *testing.T) {
	root := New("private root")
	wrapped := Errorf("private wrapper: %w", root)
	if !Is(wrapped, root) {
		t.Fatal("lost matching")
	}
	if Unwrap(wrapped) != root { //nolint:errorlint // Verify direct cause identity rather than transitive matching.
		t.Fatal("lost chain")
	}
	if len(sentry.ExtractStacktrace(root).Frames) == 0 || len(sentry.ExtractStacktrace(wrapped).Frames) == 0 {
		t.Fatal("lost stacks")
	}
	canceled := Errorf("cancel: %w", context.Canceled)
	if !Is(canceled, context.Canceled) {
		t.Fatal("lost sentinel")
	}
	var target interface{ StackTrace() []uintptr }
	if !As(wrapped, &target) {
		t.Fatal("As failed")
	}
	multi := Errorf("both: %w and %w", root, canceled)
	if !Is(multi, root) || !Is(multi, context.Canceled) {
		t.Fatal("multi-wrap lost branch")
	}
	if Join(nil, nil) != nil {
		t.Fatal("nil join became non-nil")
	}
	joined := Join(root, canceled)
	if !Is(joined, context.Canceled) {
		t.Fatal("Join lost chain")
	}
	if got := fmt.Sprint(wrapped); got != "private wrapper: private root" {
		t.Fatal(got)
	}
}
