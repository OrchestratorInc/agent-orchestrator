//go:build darwin || linux

package conpty

import (
	"context"
	"errors"
	"os/exec"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A real PTY host (this test binary) that cannot start the agent's command
// records that step, and the daemon adopts its ID over how the host ended.
func TestSpawnAdoptsThePTYHostsFailedStep(t *testing.T) {
	_, _, err := defaultSpawnHost(context.Background(), "s1", t.TempDir(), []string{"ao-no-such-agent-513"}, nil, HostOptions{})
	if err == nil {
		t.Fatal("the host started a command that does not exist")
	}
	placed := atPlace(errid.RuntimeConptyHostSpawnCauses, err)
	if got, _ := errid.Of(placed); got != errid.RuntimeConptyHostPTYOpenBinaryMissing {
		t.Fatalf("error %q has ID %q, want %s", err, got, errid.RuntimeConptyHostPTYOpenBinaryMissing)
	}
	// Without the host's record, how it ended is the cause.
	var fact hostFact
	if !errors.As(err, &fact) || fact.cause != errid.CauseExitedNonZero {
		t.Fatalf("host ending = %+v, want ExitedNonZero", fact)
	}
}

// How a host that never printed READY ended, from real exit statuses.
func TestHostStartFailureNamesHowTheHostEnded(t *testing.T) {
	run := func(script string) error { return exec.Command("sh", "-c", script).Run() }
	for name, tc := range map[string]struct {
		exited bool
		err    error
		want   errid.ID
	}{
		"still running":  {false, nil, errid.RuntimeConptyHostSpawnHostStillStarting},
		"success status": {true, nil, errid.RuntimeConptyHostSpawnHostExitedClean},
		"failure status": {true, run("exit 1"), errid.RuntimeConptyHostSpawnExitedNonZero},
		"killed":         {true, run("kill -KILL $$"), errid.RuntimeConptyHostSpawnKilled},
	} {
		err := atPlace(errid.RuntimeConptyHostSpawnCauses, hostStartFailure(errors.New("no READY"), tc.exited, tc.err, ""))
		if got, _ := errid.Of(err); got != tc.want {
			t.Errorf("%s: ID %q, want %s", name, got, tc.want)
		}
	}
}

// A record from anything but the host's own places is never adopted.
func TestHostStartFailureAcceptsOnlyHostPlaces(t *testing.T) {
	path := newHostStartFailurePath()
	recordHostStartFailure(path, errid.RuntimeConptyHostSpawnCauses, errors.New("x"))
	if _, ok := takeHostStartFailure(path); ok {
		t.Fatal("adopted an ID from outside the host")
	}
}
