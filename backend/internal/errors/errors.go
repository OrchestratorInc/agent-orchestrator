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
	pcs, ok := callerStack(4)
	if !ok {
		return err
	}
	stack := &stackError{err: err, pcs: pcs}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		return &joinedError{stackError: stack, causes: joined.Unwrap()}
	}
	return stack
}

// callerStack records the stack skip frames up, counting runtime.Callers as 0.
// Package initialization is not a runtime failure site, so it reports false
// there and the error stays stackless; reporting then uses the failure site.
func callerStack(skip int) ([]uintptr, bool) {
	pcs := make([]uintptr, 32)
	for {
		n := runtime.Callers(skip, pcs)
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
			return nil, false
		}
		if !more {
			return pcs, true
		}
	}
}

// hasStack reports whether any error in err's tree records a non-empty stack.
// A stackless sentinel that implements StackTrace does not end the search.
func hasStack(err error) bool {
	if err == nil {
		return false
	}
	if stacked, ok := err.(interface{ StackTrace() []uintptr }); ok && len(stacked.StackTrace()) > 0 {
		return true
	}
	switch u := err.(type) { //nolint:errorlint // Walks the tree one node at a time.
	case interface{ Unwrap() error }:
		return hasStack(u.Unwrap())
	case interface{ Unwrap() []error }:
		for _, e := range u.Unwrap() {
			if hasStack(e) {
				return true
			}
		}
	}
	return false
}

// returnedError marks where an error without a stack was returned. Unlike
// stackError it unwraps to the error itself, so Is and As still match it.
type returnedError struct {
	err error
	pcs []uintptr
}

func (e *returnedError) Error() string         { return e.err.Error() }
func (e *returnedError) Unwrap() error         { return e.err }
func (e *returnedError) StackTrace() []uintptr { return append([]uintptr(nil), e.pcs...) }

// WithStack records the caller's stack on an error that has none, such as a
// standard library error or a package sentinel returned as it is. The message
// and Is/As matching are unchanged. An error whose chain already carries a
// stack comes back unchanged, so the origin stays the one reported.
func WithStack(err error) error {
	if err == nil {
		return nil
	}
	if hasStack(err) {
		return err
	}
	pcs, ok := callerStack(3)
	if !ok {
		return err
	}
	return &returnedError{err: err, pcs: pcs}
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
