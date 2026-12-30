// Package errorstest checks that converted packages report where an error was created.
package errorstest

import (
	"runtime"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const modulePrefix = "github.com/OrchestratorInc/agent-orchestrator/backend/internal/"

// RequireOriginStack fails t unless err's outermost recorded stack starts in pkg,
// a path relative to backend/internal such as "service/chat".
func RequireOriginStack(t testing.TB, err error, pkg string) {
	t.Helper()
	if err == nil {
		t.Fatal("expected an error")
	}
	var stacked interface{ StackTrace() []uintptr }
	if !errors.As(err, &stacked) {
		t.Fatalf("%T carries no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stacked.StackTrace()).Next()
	want := modulePrefix + pkg + "."
	if strings.HasPrefix(pkg, "pkg/") {
		want = strings.TrimSuffix(modulePrefix, "internal/") + pkg + "."
	}
	if !strings.HasPrefix(frame.Function, want) {
		t.Fatalf("stack starts in %s, want a %s function", frame.Function, want)
	}
}

// RequireStackless fails t if a package-initialization sentinel carries a stack,
// which would point reports at package init instead of the failure site.
func RequireStackless(t testing.TB, sentinel error) {
	t.Helper()
	var stacked interface{ StackTrace() []uintptr }
	if errors.As(sentinel, &stacked) && len(stacked.StackTrace()) > 0 {
		t.Fatalf("sentinel %q carries an initialization stack", sentinel)
	}
}
