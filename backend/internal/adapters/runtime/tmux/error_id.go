package tmux

import (
	"errors"
	"io"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's ID for what tmux said, else err's typed OS
// cause; nil stays nil.
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, tmuxCause(err)), err)
}

// atCause attaches the place's ID for a cause the place decided itself.
func atCause(place errid.Causes, cause errid.Cause, err error) error {
	return errid.Wrap(errid.ForCause(place, cause), err)
}

// tmuxCause names why a tmux command failed: stopped or timed out first, then
// tmux's own report of why (it reports only text), then the typed OS error.
func tmuxCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	var cmd commandError
	if errors.As(err, &cmd) {
		text := strings.ToLower(cmd.output)
		has := func(fragments ...string) bool {
			for _, fragment := range fragments {
				if strings.Contains(text, fragment) {
					return true
				}
			}
			return false
		}
		switch {
		case has("duplicate session"):
			return errid.RuntimeTmuxCauseDuplicateSession
		case has("can't find session", "can't find pane", "can't find window", "no such session", "session not found"):
			return errid.RuntimeTmuxCauseSessionGone
		case has("no server running", "error connecting to", "server exited unexpectedly", "lost server"):
			return errid.RuntimeTmuxCauseServerUnreachable
		}
	}
	return typed
}

// The launch shell in a new pane knows why it stopped before the session was
// ready: it could not enter the workspace, could not load the env file, or a
// run-to-completion command ended. It leaves that step's ID in a file beside
// its env file before it exits. The file holds only a registered ID.
func launchEndPath(envFile string) string { return envFile + ".end" }

// launchEndPlaces are the places the launch shell records. Only their IDs may
// cross through the file.
var launchEndPlaces = []errid.Causes{
	errid.RuntimeTmuxPaneWorkdirEnterCauses, errid.RuntimeTmuxPaneEnvLoadCauses, errid.RuntimeTmuxCommandExitCauses,
}

// takeLaunchEnd reads and removes the launch shell's record, accepting only
// its places.
func takeLaunchEnd(envFile string) (errid.ID, bool) {
	path := launchEndPath(envFile)
	f, err := os.Open(path) //nolint:gosec // G304: the path this runtime named for the launch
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
	for _, place := range launchEndPlaces {
		for _, known := range place {
			if known == id {
				return id, true
			}
		}
	}
	return "", false
}

// recordLaunchEnd is the shell text that writes id to end.
func recordLaunchEnd(id errid.ID, end string) string {
	return "printf '%s\\n' " + id.String() + " > " + end
}
