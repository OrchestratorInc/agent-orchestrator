// Package errors creates errors with runtime call stacks while preserving standard
// wrapping, matching, and joining semantics.
package errors

import (
	stderrors "errors"
	"fmt"
	"runtime"
)

type stackError struct {
	err error
	pcs []uintptr
}

func (e *stackError) Error() string         { return e.err.Error() }
func (e *stackError) Unwrap() error         { return stderrors.Unwrap(e.err) }
func (e *stackError) StackTrace() []uintptr { return append([]uintptr(nil), e.pcs...) }

type joinedError struct {
	*stackError
	causes []error
}

func (e *joinedError) Unwrap() []error { return e.causes }

func withStack(err error) error {
	if err == nil {
		return nil
	}
	pcs := make([]uintptr, 32)
	for {
		n := runtime.Callers(3, pcs)
		if n < len(pcs) {
			pcs = pcs[:n]
			break
		}
		pcs = make([]uintptr, len(pcs)*2)
	}
	// Package initialization is not a runtime failure site. Keep these errors
	// stackless so reporting can use the recorded failure site instead.
	frames := runtime.CallersFrames(pcs)
	for {
		frame, more := frames.Next()
		if frame.Function == "runtime.doInit" || frame.Function == "runtime.doInit1" {
			return err
		}
		if !more {
			break
		}
	}
	stack := &stackError{err: err, pcs: pcs}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		return &joinedError{stackError: stack, causes: joined.Unwrap()}
	}
	return stack
}

// New records the caller stack outside package initialization.
func New(text string) error { return withStack(stderrors.New(text)) }

// Errorf preserves %w wrapping and records stacks outside package initialization.
func Errorf(format string, args ...any) error { return withStack(fmt.Errorf(format, args...)) }

// Join joins errors and records stacks outside package initialization.
func Join(errs ...error) error { return withStack(stderrors.Join(errs...)) }

// Is reports whether any error in err's tree matches target.
func Is(err, target error) bool { return stderrors.Is(err, target) }

// As finds the first matching error in err's tree.
func As(err error, target any) bool { return stderrors.As(err, target) }

// Unwrap returns the error wrapped by err, following the standard convention.
func Unwrap(err error) error { return stderrors.Unwrap(err) }

// ErrUnsupported is the standard library's errors.ErrUnsupported, so converted
// packages can return and match it without importing the standard package.
var ErrUnsupported = stderrors.ErrUnsupported
