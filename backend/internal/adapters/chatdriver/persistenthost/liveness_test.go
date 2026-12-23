package persistenthost

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

func stubBootTime(t *testing.T, boot func() (time.Time, error)) {
	t.Helper()
	old := systemBootTime
	t.Cleanup(func() { systemBootTime = old })
	systemBootTime = boot
}

func TestHostRecordFromEarlierBootNamesNoLiveHost(t *testing.T) {
	now := time.Now()
	stubBootTime(t, func() (time.Time, error) { return now.Add(-10 * time.Minute), nil })
	// This test process is alive, but a record from before the boot cannot be its.
	if hostProcessAlive(os.Getpid(), now.Add(-24*time.Hour)) {
		t.Fatal("a record from an earlier boot must name no live host")
	}
	if !recordedBeforeBoot(now.Add(-time.Hour)) || recordedBeforeBoot(now.Add(-5*time.Minute)) || recordedBeforeBoot(time.Time{}) {
		t.Fatal("recordedBeforeBoot compares the record time with the boot time")
	}
	stubBootTime(t, func() (time.Time, error) { return time.Time{}, errors.New("unknown") })
	if recordedBeforeBoot(now.Add(-24 * time.Hour)) {
		t.Fatal("an unknown boot time must prove nothing")
	}
}

// refusedAddress returns a loopback address with no listener.
func refusedAddress(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	_ = listener.Close()
	return address
}

func writeTestDescriptor(t *testing.T, dataDir, sessionID string, pid int, startedAt time.Time, address string) {
	t.Helper()
	if err := writeDescriptor(dataDir, Descriptor{
		Version: ProtocolVersion, SessionID: sessionID, Protocol: ProtocolACP, OwnershipFingerprint: "fp",
		Address: address, Token: "token", PID: pid, StartedAt: startedAt,
	}); err != nil {
		t.Fatal(err)
	}
}

func ownStartTime(t *testing.T) time.Time {
	t.Helper()
	started, err := processalive.StartTime(os.Getpid())
	if err != nil {
		t.Skipf("process start time is not available: %v", err)
	}
	return started
}

// The incident in T-31: the host was killed, Windows gave its pid to another
// process, and every resume failed with "ownership is inconclusive".
func TestConnectOrStartTreatsReusedPIDAsStoppedHost(t *testing.T) {
	dataDir := t.TempDir()
	// This test process now holds the recorded pid, but it started an hour
	// after the dead host wrote its record.
	writeTestDescriptor(t, dataDir, "s1", os.Getpid(), ownStartTime(t).Add(-time.Hour), refusedAddress(t))

	_, err := ConnectOrStart(context.Background(), Config{
		SessionID: "s1", DataDir: dataDir, Protocol: ProtocolACP, OwnershipFingerprint: "fp", ReconnectOnly: true,
	})
	if !errors.Is(err, ErrNotRunning) {
		t.Fatalf("ConnectOrStart error = %v, want ErrNotRunning", err)
	}
}

func TestConnectOrStartTreatsRecordFromEarlierBootAsStopped(t *testing.T) {
	now := time.Now()
	stubBootTime(t, func() (time.Time, error) { return now.Add(-10 * time.Minute), nil })
	dataDir := t.TempDir()
	writeTestDescriptor(t, dataDir, "s1", 4242, now.Add(-24*time.Hour), refusedAddress(t))

	status, err := Inspect(context.Background(), dataDir, "s1")
	if err != nil || status.State != HostStateStoppedByReboot {
		t.Fatalf("Inspect = %+v, %v; want stopped_by_reboot", status, err)
	}
	_, err = ConnectOrStart(context.Background(), Config{
		SessionID: "s1", DataDir: dataDir, Protocol: ProtocolACP, OwnershipFingerprint: "fp", ReconnectOnly: true,
	})
	if !errors.Is(err, ErrNotRunning) {
		t.Fatalf("ConnectOrStart error = %v, want ErrNotRunning", err)
	}
}

func TestHostLockFromReusedPIDIsReclaimed(t *testing.T) {
	dataDir := t.TempDir()
	dir, err := hostDir(dataDir, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(dir, "host.lock")
	if err := os.WriteFile(lock, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := ownStartTime(t).Add(-time.Hour)
	if err := os.Chtimes(lock, old, old); err != nil {
		t.Fatal(err)
	}
	release, err := acquireHostLock(dataDir, "s1")
	if err != nil {
		t.Fatalf("acquireHostLock error = %v, want a reclaimed lock", err)
	}
	release()
}

// startIdleProcess starts a child that waits on stdin, as a stand-in for a
// host that still runs but has closed its listener. The channel closes on exit.
func startIdleProcess(t *testing.T) (*exec.Cmd, <-chan struct{}) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestProviderHelper$") //nolint:gosec // test binary re-exec.
	cmd.Env = append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1")
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		<-exited
	})
	return cmd, exited
}

func TestUnreachableHostIsReportedAndStoppedOnRequest(t *testing.T) {
	oldGrace := unreachableGrace
	unreachableGrace = 100 * time.Millisecond
	t.Cleanup(func() { unreachableGrace = oldGrace })
	child, exited := startIdleProcess(t)
	dataDir := t.TempDir()
	writeTestDescriptor(t, dataDir, "s1", child.Process.Pid, time.Now().Add(time.Second), refusedAddress(t))
	cfg := Config{SessionID: "s1", DataDir: dataDir, Protocol: ProtocolACP, OwnershipFingerprint: "fp", ReconnectOnly: true}

	_, err := ConnectOrStart(context.Background(), cfg)
	if !errors.Is(err, ErrOwnershipInconclusive) || !errors.Is(err, ErrUnreachable) {
		t.Fatalf("ConnectOrStart error = %v, want inconclusive and unreachable", err)
	}
	status, err := Inspect(context.Background(), dataDir, "s1")
	if err != nil || status.State != HostStateUnreachable || status.PID != child.Process.Pid {
		t.Fatalf("Inspect = %+v, %v; want unreachable pid %d", status, err, child.Process.Pid)
	}

	if err := StopUnreachable(context.Background(), dataDir, "s1"); err != nil {
		t.Fatalf("StopUnreachable: %v", err)
	}
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("unreachable host did not exit")
	}
	if _, err := ConnectOrStart(context.Background(), cfg); !errors.Is(err, ErrNotRunning) {
		t.Fatalf("ConnectOrStart after stop error = %v, want ErrNotRunning", err)
	}
}

func TestStopUnreachableKeepsAHostThatAcceptsConnections(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	dataDir := t.TempDir()
	// This test process is the "host": the record is newer than its start.
	writeTestDescriptor(t, dataDir, "s1", os.Getpid(), time.Now(), listener.Addr().String())

	err = StopUnreachable(context.Background(), dataDir, "s1")
	if !errors.Is(err, ErrOwnershipInconclusive) {
		t.Fatalf("StopUnreachable error = %v, want ErrOwnershipInconclusive", err)
	}
	if status, _ := Inspect(context.Background(), dataDir, "s1"); status.State != HostStateRunning {
		t.Fatalf("Inspect state = %q, want running", status.State)
	}
}
