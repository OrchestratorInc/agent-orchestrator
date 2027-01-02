package errors

import (
	"context"
	stderrors "errors"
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

func TestWithStackKeepsTheErrorAndAddsWhereItWasReturned(t *testing.T) {
	if WithStack(nil) != nil {
		t.Fatal("nil must stay nil")
	}
	bare := context.DeadlineExceeded
	wrapped := WithStack(bare)
	if wrapped.Error() != bare.Error() {
		t.Fatalf("message changed: %q", wrapped.Error())
	}
	if !Is(wrapped, bare) || Unwrap(wrapped) != bare { //nolint:errorlint // Verify direct cause identity.
		t.Fatal("lost the wrapped error")
	}
	if len(sentry.ExtractStacktrace(wrapped).Frames) == 0 {
		t.Fatal("no stack")
	}
	stacked := New("already stacked")
	if WithStack(stacked) != stacked { //nolint:errorlint // Verify the same error comes back.
		t.Fatal("an error that already has a stack must come back unchanged")
	}
	outer := fmt.Errorf("outer: %w", stacked)
	if WithStack(outer) != outer { //nolint:errorlint // Verify the same error comes back.
		t.Fatal("an error whose chain has a stack must come back unchanged")
	}
}

type emptyStack struct{}

func (emptyStack) Error() string         { return "sentinel" }
func (emptyStack) StackTrace() []uintptr { return nil }

func TestWithStackLooksPastAnEmptyStack(t *testing.T) {
	stacked := New("deep")
	joined := stderrors.Join(emptyStack{}, stacked)
	if WithStack(joined) != joined { //nolint:errorlint // Verify the same error comes back.
		t.Fatal("a stack later in the tree must keep the error unchanged")
	}
	if _, ok := WithStack(emptyStack{}).(*returnedError); !ok { //nolint:errorlint // Verify the outermost wrapper.
		t.Fatal("a tree with only an empty stack must still be wrapped")
	}
}
