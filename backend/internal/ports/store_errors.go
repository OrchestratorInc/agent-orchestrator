package ports

import (
	"context"
	"errors"
)

// SQLite primary result codes for a busy/locked database. Extended codes (e.g.
// SQLITE_BUSY_SNAPSHOT) carry these in their low byte. Declared here rather
// than imported so ports does not depend on the DB driver; the
// modernc.org/sqlite error type is matched structurally by its Code() method.
const (
	sqliteBusy   = 5
	sqliteLocked = 6
)

// IsTransientStoreError reports whether err is a retryable contention/timeout
// condition rather than a genuine server fault. It matches the SQLite driver's
// error via a Code() method (no driver import), plus server-side context
// deadlines. Context cancellation (the caller went away) is deliberately
// excluded: it is not retryable.
func IsTransientStoreError(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var coder interface{ Code() int }
	if errors.As(err, &coder) {
		c := coder.Code()
		return c == sqliteBusy || c == sqliteLocked || c&0xFF == sqliteBusy || c&0xFF == sqliteLocked
	}
	return false
}
