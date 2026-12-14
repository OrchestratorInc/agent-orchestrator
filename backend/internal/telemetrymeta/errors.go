package telemetrymeta

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"

	sqlite3 "modernc.org/sqlite"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

// ErrorKindAndCode extracts a telemetry-safe error category and optional code.
func ErrorKindAndCode(err error) (kind, code string) {
	kind = "internal"
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		return ErrorKind(apiErr.Kind), apiErr.Code
	}
	return kind, ""
}

// ErrorType returns a fixed diagnostic type from the wrapped cause chain.
func ErrorType(err error) string {
	if err == nil {
		return "unknown"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "context_deadline"
	}
	if errors.Is(err, context.Canceled) {
		return "context_canceled"
	}
	var sqliteErr *sqlite3.Error
	if errors.As(err, &sqliteErr) {
		return "sqlite"
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return "exec_exit"
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return "filesystem"
	}
	var netErr *net.OpError
	if errors.As(err, &netErr) {
		return "network"
	}
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		if apiErr.Cause != nil {
			return "unknown"
		}
		return "api_error"
	}
	return "unknown"
}

var errorKinds = map[apierr.Kind]string{
	apierr.KindInternal:        "internal",
	apierr.KindInvalid:         "invalid",
	apierr.KindNotFound:        "not_found",
	apierr.KindConflict:        "conflict",
	apierr.KindForbidden:       "forbidden",
	apierr.KindTooManyRequests: "too_many_requests",
	apierr.KindNotImplemented:  "not_implemented",
	apierr.KindUnavailable:     "unavailable",
}

// ErrorKind maps API error kinds to coarse telemetry-safe categories.
func ErrorKind(kind apierr.Kind) string {
	if value, ok := errorKinds[kind]; ok {
		return value
	}
	return "internal"
}

// IsErrorKind accepts only the categories produced by ErrorKind.
func IsErrorKind(kind string) bool {
	for _, value := range errorKinds {
		if kind == value {
			return true
		}
	}
	return false
}

// PanicKind classifies panic payloads without exporting their raw contents.
func PanicKind(rec any) string {
	switch rec.(type) {
	case error:
		return "error"
	case string:
		return "string"
	default:
		return "other"
	}
}

// IsPanicKind accepts only the categories produced by PanicKind.
func IsPanicKind(kind string) bool {
	return kind == "error" || kind == "string" || kind == "other"
}

// StatusFamily returns a telemetry-friendly HTTP status bucket like 5xx.
func StatusFamily(status int) string {
	if status < 100 || status > 999 {
		return "unknown"
	}
	return fmt.Sprintf("%dxx", status/100)
}

// SafeRoute is a registered route template or a fixed fallback. Its value cannot
// be built from a request URL path, which may contain user-provided names.
type SafeRoute struct{ pattern string }

// FailureSite records a function and caller stack from the running AO binary.
// Request and error strings cannot construct one.
type FailureSite struct {
	function string
	pcs      []uintptr
	line     int
}

func (site FailureSite) String() string { return site.function }

// Line returns the source line in the running AO binary.
func (site FailureSite) Line() int { return site.line }

// CurrentFailureSite finds the first application frame outside observability
// wrappers. For an HTTP error this is the controller recording the failure;
// during panic recovery it is the interrupted handler frame.
func CurrentFailureSite() FailureSite {
	pcs := make([]uintptr, 32)
	n := runtime.Callers(2, pcs)
	frames := runtime.CallersFrames(pcs[:n])
	for {
		frame, more := frames.Next()
		name := frame.Function
		if strings.Contains(name, "github.com/OrchestratorInc/agent-orchestrator/backend/internal/") &&
			!strings.Contains(name, "/telemetrymeta.") &&
			!strings.Contains(name, "/observe/sentryobs.RecoverBackground") &&
			!strings.Contains(name, "/httpd/envelope.") &&
			!strings.Contains(name, "/httpd.recoverTelemetry") {
			return FailureSite{function: name, line: frame.Line, pcs: append([]uintptr(nil), pcs[:n]...)}
		}
		if !more {
			return FailureSite{}
		}
	}
}

// CallerFailureSite records the stack of whoever called the function that
// calls it. A background report uses it when its error carries no stack of
// its own, so the event still shows the code that reported the failure.
func CallerFailureSite() FailureSite {
	pcs := make([]uintptr, 32)
	n := runtime.Callers(3, pcs)
	if n == 0 {
		return FailureSite{}
	}
	frame, _ := runtime.CallersFrames(pcs[:n]).Next()
	return FailureSite{function: frame.Function, line: frame.Line, pcs: append([]uintptr(nil), pcs[:n]...)}
}

func (route SafeRoute) String() string {
	if route.pattern == "" {
		return "unmatched"
	}
	return route.pattern
}

// RoutePattern returns the chi route template when available, else "unmatched".
func RoutePattern(r *http.Request) SafeRoute {
	if r == nil {
		return SafeRoute{}
	}
	if rc := chi.RouteContext(r.Context()); rc != nil {
		if pattern := strings.TrimSpace(rc.RoutePattern()); pattern != "" {
			return SafeRoute{pattern: pattern}
		}
	}
	return SafeRoute{}
}

// Fingerprint returns a short stable digest for grouping similar failures.
func Fingerprint(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		_, _ = h.Write([]byte(part))
		_, _ = h.Write([]byte{0})
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if len(sum) > 16 {
		return sum[:16]
	}
	return sum
}

// Frames returns the recorded failure stack from the caller outward.
func (site FailureSite) Frames() []runtime.Frame {
	if len(site.pcs) == 0 {
		return nil
	}
	frames := runtime.CallersFrames(site.pcs)
	var out []runtime.Frame
	for {
		frame, more := frames.Next()
		if len(out) > 0 || frame.Function == site.function {
			out = append(out, frame)
		}
		if !more {
			return out
		}
	}
}
