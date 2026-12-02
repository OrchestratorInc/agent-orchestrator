package persistenthost

import (
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A detached chat host that dies before AO connects to it is invisible to the
// daemon, which only sees that no host became reachable. The host knows which
// startup step failed, so it leaves that step's error ID in this file before it
// exits, and the daemon adopts it as the deeper ID. The file holds only a
// registered ID, never error text.
const startFailureFile = "start-failure"

// hostStartPlaces are the places that run inside the host process. Only their
// IDs may cross through the file.
var hostStartPlaces = []errid.Causes{
	errid.ChatdriverPersistenthostHostLockAcquireCauses,
	errid.ChatdriverPersistenthostHostListenCauses,
	errid.ChatdriverPersistenthostProviderStartCauses,
	errid.ChatdriverPersistenthostDescriptorWriteCauses,
	errid.ChatdriverPersistenthostPromptJournalOpenCauses,
	errid.ChatdriverPersistenthostProviderStartupExitCauses,
}

// handshakeExitPlaces hold the one place the host records after AO connected:
// the agent ended while AO opened its conversation. The ACP driver, not the
// start wait, reads it.
var handshakeExitPlaces = []errid.Causes{errid.ChatdriverPersistenthostProviderHandshakeExitCauses}

func isHostStartID(id errid.ID) bool { return inPlaces(hostStartPlaces, id) }

func inPlaces(places []errid.Causes, id errid.ID) bool {
	for _, place := range places {
		for _, known := range place {
			if known == id {
				return true
			}
		}
	}
	return false
}

func startFailurePath(dataDir, sessionID string) (string, error) {
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, startFailureFile), nil
}

// recordStartFailure leaves err's ID for the daemon when it is a host startup
// ID. Best effort: a host that cannot write it still exits as before.
func recordStartFailure(dataDir, sessionID string, err error) {
	if id, ok := errid.Of(err); ok {
		recordStartFailureID(dataDir, sessionID, id)
	}
}

func recordStartFailureID(dataDir, sessionID string, id errid.ID) {
	if !isHostStartID(id) && !inPlaces(handshakeExitPlaces, id) {
		return
	}
	path, err := startFailurePath(dataDir, sessionID)
	if err != nil {
		return
	}
	tmp := path + ".tmp-" + strconv.Itoa(os.Getpid())
	if err := os.WriteFile(tmp, []byte(id.String()+"\n"), 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
	}
}

// clearStartFailure removes a record left by an earlier host, so a new start
// is never blamed on an old failure.
func clearStartFailure(dataDir, sessionID string) {
	if path, err := startFailurePath(dataDir, sessionID); err == nil {
		_ = os.Remove(path)
	}
}

// takeStartFailure returns and removes the ID a failed host left, if any.
func takeStartFailure(dataDir, sessionID string) (errid.ID, bool) {
	return takeRecorded(dataDir, sessionID, hostStartPlaces)
}

// TakeHandshakeExit returns and removes how the agent ended when it exited
// after AO connected but before its conversation opened. The host writes it
// before it closes AO's connection, so a driver that just saw the agent go
// away during a start reads it once, with no wait.
func TakeHandshakeExit(dataDir, sessionID string) (errid.ID, bool) {
	return takeRecorded(dataDir, sessionID, handshakeExitPlaces)
}

// takeRecorded reads and removes the recorded ID, accepting only IDs of
// allowed places.
func takeRecorded(dataDir, sessionID string, allowed []errid.Causes) (errid.ID, bool) {
	path, err := startFailurePath(dataDir, sessionID)
	if err != nil {
		return "", false
	}
	f, err := openHostFile(path)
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
	if !ok || !inPlaces(allowed, id) {
		return "", false
	}
	return id, true
}

// hostEndCause names how a launched host ended when it never became
// reachable: still running, killed by a signal, exited with a failure status,
// or exited with no failure of its own.
func hostEndCause(exited bool, exitErr error) errid.Cause {
	if !exited {
		return errid.ChatdriverPersistenthostCauseHostStillStarting
	}
	if c := errid.SharedCause(exitErr); c == errid.CauseKilled || c == errid.CauseExitedNonZero {
		return c
	}
	return errid.ChatdriverPersistenthostCauseHostExited
}

// providerExitCause names how the agent process ended during startup: killed,
// a failure status, or a success status. 0 when its exit was not observed.
func providerExitCause(exited bool, exitErr error) errid.Cause {
	if !exited {
		return 0
	}
	if exitErr == nil {
		return errid.ChatdriverPersistenthostCauseAgentExited
	}
	if c := errid.SharedCause(exitErr); c == errid.CauseKilled || c == errid.CauseExitedNonZero {
		return c
	}
	return 0
}
