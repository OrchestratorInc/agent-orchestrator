// Package errid attaches a fixed 10-digit ID to an error at the place it is
// created, and reads that ID back anywhere above.
//
// An ID reads left to right: 1 digit for the codebase, 3 for the area, 4 for
// the place and 2 for the cause. The constants are generated from
// contracts/errors/ids.json by cmd/generrid; code never types an ID by hand.
//
// The ID is data, never part of the message: wrapping an error leaves its text
// and its errors.Is and errors.As behaviour exactly as they were.
package errid

import (
	"errors"
	"fmt"
	"strings"
)

//go:generate go run ../../cmd/generrid

// ID is a 10-digit error ID, stored as text.
type ID string

// idLen is the number of digits in an ID.
const idLen = 10

// String returns the plain form, such as "1418000101".
func (id ID) String() string { return string(id) }

// Display returns the grouped form shown to people, such as "1-418-0001-01".
// An ID that is not 10 characters long is returned as it is.
func (id ID) Display() string {
	if len(id) != idLen {
		return string(id)
	}
	return string(id[:1] + "-" + id[1:4] + "-" + id[4:8] + "-" + id[8:])
}

// Parse reads an ID in its plain or grouped form. With the dashes removed the
// value must be 10 digits and must not start with 0.
func Parse(s string) (ID, bool) {
	s = strings.ReplaceAll(s, "-", "")
	if len(s) != idLen || s[0] == '0' {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return "", false
		}
	}
	return ID(s), true
}

// New returns a new error with the given text, created at the place id names.
func New(id ID, text string) error {
	return &idError{id: id, err: errors.New(text)}
}

// Errorf is fmt.Errorf for a place: it formats the error, %w included, and
// attaches id.
func Errorf(id ID, format string, a ...any) error {
	return &idError{id: id, err: fmt.Errorf(format, a...)}
}

// Wrap attaches id to err. A nil err stays nil. Wrap does not look inside err:
// if err already carries an ID, Of still returns that inner one.
func Wrap(id ID, err error) error {
	if err == nil {
		return nil
	}
	return &idError{id: id, err: err}
}

// Of returns the ID of err: the deepest one, so the first place that attached
// an ID wins over every layer above it. When an error has several children
// (fmt.Errorf with more than one %w, errors.Join) they are searched in order,
// each one fully before the next, and only when no child has an ID is the
// error's own returned.
//
// Any error with an ErrorID() ID method that returns a non-empty ID carries
// one, not only the errors this package makes.
func Of(err error) (ID, bool) {
	if err == nil {
		return "", false
	}
	switch parent := err.(type) { //nolint:errorlint // walking the tree by hand is the point: errors.As returns the outermost match
	case interface{ Unwrap() []error }:
		for _, child := range parent.Unwrap() {
			if id, ok := Of(child); ok {
				return id, true
			}
		}
	case interface{ Unwrap() error }:
		if id, ok := Of(parent.Unwrap()); ok {
			return id, true
		}
	}
	if carrier, ok := err.(interface{ ErrorID() ID }); ok { //nolint:errorlint // this node only; its children were searched above
		if id := carrier.ErrorID(); id != "" {
			return id, true
		}
	}
	return "", false
}

// idError is an error with an ID attached. Its text is the wrapped error's.
type idError struct {
	id  ID
	err error
}

func (e *idError) Error() string { return e.err.Error() }
func (e *idError) Unwrap() error { return e.err }
func (e *idError) ErrorID() ID   { return e.id }
