// Package apierr defines the REST API's error vocabulary: a single structured
// error type every service returns and the controllers render into the locked
// APIError envelope with one errors.As. It is deliberately scoped to the HTTP
// API tree — these services exist to serve the daemon's REST surface — and
// imports only the standard runtime package, so any layer may depend on it
// without an import cycle.
package apierr

import "runtime"

// Kind is a semantic failure category. It is not an HTTP status or word: the
// envelope layer is the only place a Kind is translated into one.
type Kind int

const (
	// KindInternal is an unexpected failure; it maps to 500. As iota's zero
	// value it is also the Kind of a zero-value Error, so an Error built without
	// a Kind safely defaults to a 500.
	KindInternal Kind = iota
	// KindInvalid is malformed or rejected input; it maps to 400.
	KindInvalid
	// KindNotFound is a missing resource; it maps to 404.
	KindNotFound
	// KindConflict is a state/uniqueness clash; it maps to 409.
	KindConflict
	// KindForbidden is an authenticated ownership failure; it maps to 403.
	KindForbidden
	// KindTooManyRequests is a bounded local resource limit; it maps to 429.
	KindTooManyRequests
	// KindNotImplemented is a capability the installed provider does not expose.
	KindNotImplemented
	// KindUnavailable is a transient capability or local resource failure the
	// caller should retry (for example, a temporarily busy database); it maps to
	// 503 rather than reporting the contention as an internal server fault.
	KindUnavailable
)

// Error is the structured error every service returns. Code is a stable machine
// identifier (e.g. "SESSION_NOT_FOUND"); Message is the human-facing text. It
// reaches the controller through fmt.Errorf("...: %w", err) wrapping and is
// matched there with errors.As.
type Error struct {
	Kind    Kind
	Code    string
	Message string
	Details map[string]any
	Cause   error

	// pcs is the stack of the code that built the error, for crash reports.
	pcs []uintptr
	// origin is the failure this error was mapped from, for crash reports
	// only. Unwrap does not return it (see WithOrigin).
	origin error
}

// WithOrigin returns a copy of e that keeps the failure it was mapped from for
// crash reports. Unwrap, errors.Is and errors.As do not see it, so matching,
// error types and report grouping stay those of the API error.
func (e *Error) WithOrigin(origin error) *Error {
	if e == nil {
		return nil
	}
	c := *e
	c.origin = origin
	return &c
}

// ReportOrigin returns the failure kept by WithOrigin, or nil.
func (e *Error) ReportOrigin() error {
	if e == nil {
		return nil
	}
	return e.origin
}

// StackTrace returns where the error was built, in the form internal/errors
// and the Sentry reporter read.
func (e *Error) StackTrace() []uintptr {
	if e == nil || len(e.pcs) == 0 {
		return nil
	}
	return append([]uintptr(nil), e.pcs...)
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

// New builds an Error from its parts.
func New(kind Kind, code, message string, details map[string]any) *Error {
	return build(kind, code, message, details)
}

// Invalid is a 400-class error.
func Invalid(code, message string, details map[string]any) *Error {
	return build(KindInvalid, code, message, details)
}

// NotFound is a 404-class error.
func NotFound(code, message string) *Error {
	return build(KindNotFound, code, message, nil)
}

// Conflict is a 409-class error.
func Conflict(code, message string, details map[string]any) *Error {
	return build(KindConflict, code, message, details)
}

// Forbidden is a 403-class ownership failure.
func Forbidden(code, message string) *Error {
	return build(KindForbidden, code, message, nil)
}

// TooManyRequests is a 429-class local concurrency limit.
func TooManyRequests(code, message string) *Error {
	return build(KindTooManyRequests, code, message, nil)
}

// NotImplemented is a 501-class provider capability failure.
func NotImplemented(code, message string) *Error {
	return build(KindNotImplemented, code, message, nil)
}

// Unavailable is a 503-class transient local capability failure.
func Unavailable(code, message string) *Error {
	return build(KindUnavailable, code, message, nil)
}

// Internal is a 500-class error.
func Internal(code, message string) *Error {
	return build(KindInternal, code, message, nil)
}

// InternalCause keeps an unclassified cause behind a safe internal API error.
func InternalCause(code, message string, cause error) *Error {
	e := build(KindInternal, code, message, nil)
	e.Cause = cause
	return e
}

// build must be called directly by an exported constructor, so the recorded
// stack starts at that constructor's caller.
func build(kind Kind, code, message string, details map[string]any) *Error {
	return &Error{Kind: kind, Code: code, Message: message, Details: details, pcs: callerStack()}
}

// callerStack skips runtime.Callers, callerStack, build and the constructor.
// Errors built during package initialization are sentinels, not failure
// sites, so they stay stackless like internal/errors sentinels.
func callerStack() []uintptr {
	pcs := make([]uintptr, 32)
	for {
		n := runtime.Callers(4, pcs)
		if n < len(pcs) {
			pcs = pcs[:n]
			break
		}
		pcs = make([]uintptr, len(pcs)*2)
	}
	frames := runtime.CallersFrames(pcs)
	for {
		frame, more := frames.Next()
		if frame.Function == "runtime.doInit" || frame.Function == "runtime.doInit1" {
			return nil
		}
		if !more {
			return pcs
		}
	}
}
