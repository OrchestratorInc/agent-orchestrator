package persistenthost

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// Only a host startup ID crosses the file, it is read once, and anything else
// in the file is ignored.
func TestStartFailureFileCarriesOnlyHostStartupIDs(t *testing.T) {
	dataDir := t.TempDir()
	if err := os.MkdirAll(mustHostDir(t, dataDir), 0o700); err != nil {
		t.Fatal(err)
	}

	recordStartFailureID(dataDir, "s1", errid.ChatdriverPersistenthostProviderStartBinaryMissing)
	if id, ok := takeStartFailure(dataDir, "s1"); !ok || id != errid.ChatdriverPersistenthostProviderStartBinaryMissing {
		t.Fatalf("take = %q %v, want the recorded ID", id, ok)
	}
	if _, ok := takeStartFailure(dataDir, "s1"); ok {
		t.Fatal("the record was read twice")
	}

	// A daemon-side ID is not a host startup step.
	recordStartFailureID(dataDir, "s1", errid.ChatdriverPersistenthostHostStartWaitTimeout)
	if _, ok := takeStartFailure(dataDir, "s1"); ok {
		t.Fatal("a daemon-side ID crossed the file")
	}

	path, _ := startFailurePath(dataDir, "s1")
	for _, junk := range []string{"not an id", "1211000421", "9999999999"} {
		if err := os.WriteFile(path, []byte(junk), 0o600); err != nil {
			t.Fatal(err)
		}
		if id, ok := takeStartFailure(dataDir, "s1"); ok {
			t.Fatalf("file %q was read as %s", junk, id)
		}
	}

	recordStartFailureID(dataDir, "s1", errid.ChatdriverPersistenthostHostListenInUse)
	clearStartFailure(dataDir, "s1")
	if _, ok := takeStartFailure(dataDir, "s1"); ok {
		t.Fatal("clear left an old record behind")
	}
}

// A host that never became reachable is named by how it ended, unless it
// recorded the startup step that failed inside it.
func TestHostNeverReachableNamesTheRootCause(t *testing.T) {
	lastErr := os.ErrNotExist
	// Each case builds its exit channel inside its own subtest, so a delayed
	// exit starts its clock when that subtest starts.
	exitedWith := func(err error) func() <-chan error {
		return func() <-chan error {
			ch := make(chan error, 1)
			ch <- err
			return ch
		}
	}
	running := func() <-chan error { return make(chan error) }
	// The Wait goroutine delivers the exit a moment after the window closed.
	exitsLate := func(err error) func() <-chan error {
		return func() <-chan error {
			ch := make(chan error, 1)
			go func() {
				time.Sleep(hostExitGrace / 4)
				ch <- err
			}()
			return ch
		}
	}

	for name, tc := range map[string]struct {
		stopped  errid.Cause
		exited   func() <-chan error
		reported errid.ID
		want     errid.ID
	}{
		"still running":           {exited: running, want: errid.ChatdriverPersistenthostHostStartWaitHostStillStarting},
		"exited with no failure":  {exited: exitedWith(nil), want: errid.ChatdriverPersistenthostHostStartWaitHostExited},
		"exit delivered late":     {exited: exitsLate(nil), want: errid.ChatdriverPersistenthostHostStartWaitHostExited},
		"exited, unknown status":  {exited: exitedWith(errors.New("wait failed")), want: errid.ChatdriverPersistenthostHostStartWaitHostExited},
		"caller deadline first":   {stopped: errid.CauseTimeout, exited: running, want: errid.ChatdriverPersistenthostHostStartWaitTimeout},
		"host recorded its step":  {exited: exitedWith(nil), reported: errid.ChatdriverPersistenthostProviderStartBinaryMissing, want: errid.ChatdriverPersistenthostProviderStartBinaryMissing},
		"recorded beats deadline": {stopped: errid.CauseTimeout, exited: running, reported: errid.ChatdriverPersistenthostProviderStartupExitExitedNonZero, want: errid.ChatdriverPersistenthostProviderStartupExitExitedNonZero},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := Config{SessionID: "s1", DataDir: t.TempDir()}
			if err := os.MkdirAll(mustHostDir(t, cfg.DataDir), 0o700); err != nil {
				t.Fatal(err)
			}
			if tc.reported != "" {
				recordStartFailureID(cfg.DataDir, cfg.SessionID, tc.reported)
			}
			err := hostNeverReachable(cfg, tc.stopped, tc.exited(), lastErr)
			requireID(t, name, err, tc.want)
			if got, want := err.Error(), "start chat host: "+lastErr.Error(); got != want {
				t.Fatalf("error text = %q, want %q unchanged", got, want)
			}
			if !errors.Is(err, os.ErrNotExist) {
				t.Fatal("the last attempt's error is no longer reachable")
			}
			var started interface{ FailureCause() string }
			if !errors.As(err, &started) || started.FailureCause() != "host_failed" {
				t.Fatal("the host_failed start error was lost")
			}
		})
	}
}

// A host that never started its agent records which step failed, and the
// failure still returns the same error as before.
func TestRunRecordsTheFailedStartupStep(t *testing.T) {
	cfg := Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Argv: []string{"ao-test-no-such-agent-binary"}}
	err := Run(context.Background(), cfg)
	requireID(t, "missing agent", err, errid.ChatdriverPersistenthostProviderStartBinaryMissing)
	if id, ok := takeStartFailure(cfg.DataDir, cfg.SessionID); !ok || id != errid.ChatdriverPersistenthostProviderStartBinaryMissing {
		t.Fatalf("recorded = %q %v, want the provider start ID", id, ok)
	}
}

// Another live host holding the session's lock is Locked.
func TestRunNamesAHeldLock(t *testing.T) {
	cfg := Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Argv: []string{"true"}}
	release, err := acquireHostLock(cfg.DataDir, cfg.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	err = Run(context.Background(), cfg)
	if !errors.Is(err, ErrHostExists) {
		t.Fatalf("err = %v, want ErrHostExists", err)
	}
	requireID(t, "held lock", err, errid.ChatdriverPersistenthostHostLockAcquireLocked)
}

func mustHostDir(t *testing.T, dataDir string) string {
	t.Helper()
	dir, err := hostDir(dataDir, "s1")
	if err != nil {
		t.Fatal(err)
	}
	return dir
}
