package gitdefault

import (
	"context"
	"errors"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// errNoSymbolicHead is a remote that answered without naming its default.
var errNoSymbolicHead = errors.New("remote did not advertise a symbolic HEAD")

// atPlace attaches the place's ID for the cause behind err; nil stays nil.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, gitCause(err)), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// invalidBranchCause is InvalidBranch, unless the name check was stopped or
// timed out before git could judge the name. A context that ended kills the
// check, which then reports only "signal: killed", so ctx is read first.
func invalidBranchCause(ctx context.Context, err error) errid.Cause {
	for _, stop := range []error{ctx.Err(), err} {
		if typed := errid.SharedCause(stop); typed == errid.CauseCancelled || typed == errid.CauseTimeout {
			return typed
		}
	}
	return errid.GitdefaultCauseInvalidBranch
}

// gitCause names why a git command failed: stopped or timed out first, then
// what git printed (the runner keeps it in the error text, and a remote's
// answer has no type), then the typed OS error.
func gitCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	if errors.Is(err, errNoSymbolicHead) {
		return errid.GitdefaultCauseNoRemoteHead
	}
	// git's own output only: the error text also names the command and its
	// paths, and a repository folder called "timeout" is not a timeout.
	text := strings.ToLower(err.Error())
	var command interface{ Output() string }
	if errors.As(err, &command) {
		text = strings.ToLower(command.Output())
	}
	has := func(fragments ...string) bool {
		for _, fragment := range fragments {
			if strings.Contains(text, fragment) {
				return true
			}
		}
		return false
	}
	switch {
	case has("not a git repository"):
		return errid.GitdefaultCauseNotARepo
	case has("repository not found", "does not appear to be a git repository"):
		return errid.GitdefaultCauseRemoteNotFound
	case has("authentication failed", "could not read username", "could not read password", "permission denied (publickey)",
		"terminal prompts disabled", "invalid username or password", "host key verification failed"):
		return errid.CauseNotSignedIn
	case has("timed out", "timeout"):
		return errid.CauseTimeout
	case has("could not resolve host", "could not resolve hostname", "connection refused", "connection reset",
		"network is unreachable", "failed to connect", "unable to access", "no route to host", "could not read from remote repository"):
		return errid.CauseNetwork
	// git reports the OS's refusal of a write in its own output, so the typed
	// error holds only its exit status. Same fragments as gitworktree's
	// classifyGitFailure, which also survive the user's locale.
	case has("no space left on device", "disk quota exceeded", "not enough space on the disk"):
		return errid.CauseDiskFull
	case has("read-only file system"):
		return errid.CauseReadOnly
	case has("permission denied", "operation not permitted", "access is denied"):
		return errid.CausePermissionDenied
	case has(" is corrupt", "index file corrupt", "bad object ", "bad signature"):
		return errid.CauseDataCorrupt
	case has(".lock", "is locked", "could not lock"):
		return errid.CauseLocked
	}
	return typed
}
