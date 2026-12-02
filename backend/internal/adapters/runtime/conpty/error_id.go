package conpty

import (
	"errors"
	"io"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for the fact the step recorded, else err's
// typed OS cause; nil stays nil.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	cause := errid.SharedCause(err)
	var fact hostFact
	switch {
	case cause == errid.CauseCancelled || cause == errid.CauseTimeout:
	case errors.As(err, &fact):
		cause = fact.cause
	}
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// hostFact keeps how a PTY host start ended next to its error. Error and
// Unwrap pass through, so the text and errors.Is are unchanged.
type hostFact struct {
	err   error
	cause errid.Cause
}

func (f hostFact) Error() string { return f.err.Error() }
func (f hostFact) Unwrap() error { return f.err }

// A PTY host that fails while it starts only exits; the daemon sees no READY
// line. The host knows which startup step failed, so it leaves that step's ID
// in a file the daemon named for this one launch, and the daemon adopts it as
// the deeper ID. The file holds only a registered ID, never text.
const hostStartFailureEnv = "AO_PTY_HOST_START_FAILURE"

// hostStartPlaces are the places that run inside the PTY host. Only their IDs
// may cross through the file.
var hostStartPlaces = []errid.Causes{errid.RuntimeConptyHostListenCauses, errid.RuntimeConptyHostPTYOpenCauses}

// newHostStartFailurePath names the file for one launch. The name is new for
// every launch, so an earlier host's record can never be read for this one.
func newHostStartFailurePath() string {
	f, err := os.CreateTemp("", "ao-pty-host-start-*")
	if err != nil {
		return ""
	}
	path := f.Name()
	_ = f.Close()
	_ = os.Remove(path)
	return path
}

// recordHostStartFailure is the host's side: it leaves the failed step's ID at
// the path the daemon named. Best effort: a host that cannot write it still
// exits as before.
func recordHostStartFailure(path string, place errid.Causes, err error) {
	if path == "" {
		return
	}
	id := errid.ForCause(place, errid.SharedCause(err))
	_ = os.WriteFile(path, []byte(id.String()+"\n"), 0o600)
}

// takeHostStartFailure reads and removes the host's record, accepting only the
// host's own places.
func takeHostStartFailure(path string) (errid.ID, bool) {
	if path == "" {
		return "", false
	}
	f, err := os.Open(path) //nolint:gosec // G304: a path this daemon named for the launch
	if err != nil {
		return "", false
	}
	b, err := io.ReadAll(io.LimitReader(f, 64))
	_ = f.Close()
	_ = os.Remove(path)
	if err != nil {
		return "", false
	}
	id, ok := errid.Parse(strings.TrimSpace(string(b)))
	if !ok {
		return "", false
	}
	for _, place := range hostStartPlaces {
		for _, known := range place {
			if known == id {
				return id, true
			}
		}
	}
	return "", false
}

// hostExitGrace is how long a host that stopped talking is given to report
// its exit before it counts as still running.
const hostExitGrace = time.Second

// hostStartFailure is the error for a host that never printed READY: how it
// ended (still running, killed, a failure status, or a success status), and,
// deeper, the startup step it recorded. Text and errors.Is are err's.
func hostStartFailure(err error, exited bool, exitErr error, recordPath string) error {
	cause := errid.RuntimeConptyCauseHostStillStarting
	if exited {
		cause = errid.RuntimeConptyCauseHostExitedClean
		if c := errid.SharedCause(exitErr); c == errid.CauseKilled || c == errid.CauseExitedNonZero {
			cause = c
		}
	}
	var out error = hostFact{err: err, cause: cause}
	if id, ok := takeHostStartFailure(recordPath); ok {
		out = errid.Wrap(id, out)
	}
	return out
}

// waitWithin waits up to grace for wait's result, which it reads once.
func waitWithin(waited <-chan error, grace time.Duration) (exited bool, err error) {
	select {
	case err = <-waited:
		return true, err
	case <-time.After(grace):
		return false, nil
	}
}
