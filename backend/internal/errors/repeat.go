package errors

type repeatError struct{ err error }

func (e *repeatError) Error() string { return e.err.Error() }
func (e *repeatError) Unwrap() error { return e.err }

// Repeat marks err as the same failure state its owner already reported, so
// every capture path skips it. A polled read that keeps failing the same way
// then reports once per state change instead of once per poll (AO-DAEMON-9).
func Repeat(err error) error {
	if err == nil {
		return nil
	}
	return &repeatError{err: err}
}

// IsRepeat reports whether err was marked with Repeat.
func IsRepeat(err error) bool {
	var repeat *repeatError
	return As(err, &repeat)
}
