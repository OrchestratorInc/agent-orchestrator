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

var initializationSentinel = New("private sentinel")
var initializationWrappedSentinel = Errorf("private initialization wrap: %w", initializationSentinel)
var deepInitializationSentinel = sentinelFromInitializationHelper(64)

func sentinelFromInitializationHelper(depth int) error {
	if depth == 0 {
		return New("private helper sentinel")
	}
	return sentinelFromInitializationHelper(depth - 1)
}

func TestInitializationSentinelsHaveNoStack(t *testing.T) {
	if sentry.ExtractStacktrace(sentinelFromInitializationHelper(64)) == nil {
		t.Fatal("deep runtime error lost its failure stack")
	}
	for name, sentinel := range map[string]error{
		"direct":      initializationSentinel,
		"wrapped":     initializationWrappedSentinel,
		"deep helper": deepInitializationSentinel,
	} {
		t.Run(name, func(t *testing.T) {
			if sentry.ExtractStacktrace(sentinel) != nil {
				t.Fatal("initialization sentinel carries an initialization stack")
			}
			wrapped := Errorf("runtime wrap: %w", sentinel)
			if !Is(wrapped, sentinel) {
				t.Fatal("runtime wrap lost sentinel matching")
			}
			if sentry.ExtractStacktrace(wrapped) == nil {
				t.Fatal("runtime wrap lost its failure stack")
			}
		})
	}
}
