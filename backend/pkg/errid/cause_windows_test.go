package errid

import (
	"errors"
	"testing"
)

// Every Windows code in a tree counts, in the shared order, wherever it sits.
func TestSharedCauseReadsEveryWindowsCode(t *testing.T) {
	for _, err := range []error{errors.Join(errorDiskFull, wsaETimedOut), errors.Join(wsaETimedOut, errorDiskFull)} {
		if got := SharedCause(err); got != CauseTimeout {
			t.Errorf("SharedCause(%v) = %d, want timeout", err, got)
		}
	}
	if got := SharedCause(errorDiskFull); got != CauseDiskFull {
		t.Errorf("disk full alone = %d", got)
	}
}
