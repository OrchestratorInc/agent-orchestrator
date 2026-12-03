// Package errors creates errors with call stacks while preserving standard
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
	n := runtime.Callers(3, pcs)
	stack := &stackError{err: err, pcs: pcs[:n]}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		return &joinedError{stackError: stack, causes: joined.Unwrap()}
	}
	return stack
}

// New creates an error recording the caller stack.
func New(text string) error { return withStack(stderrors.New(text)) }

// Errorf formats an error and records the caller stack, preserving %w wrapping.
func Errorf(format string, args ...any) error { return withStack(fmt.Errorf(format, args...)) }

// Join joins errors and records the caller stack.
func Join(errs ...error) error { return withStack(stderrors.Join(errs...)) }

// Is reports whether any error in err's tree matches target.
func Is(err, target error) bool { return stderrors.Is(err, target) }

// As finds the first matching error in err's tree.
func As(err error, target any) bool { return stderrors.As(err, target) }

// Unwrap returns the error wrapped by err, following the standard convention.
func Unwrap(err error) error { return stderrors.Unwrap(err) }
