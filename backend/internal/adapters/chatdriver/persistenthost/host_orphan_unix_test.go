//go:build !windows

package persistenthost

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// These tests delete a live host's chat-hosts/<session> directory, as a stale
// cleanup script did on a user's machine. The host then has no descriptor, so
// nothing can attach to it or shut it down, yet it keeps its provider: a Codex
// app-server keeps its thread's writer and no new host can resume the thread.

func TestConnectOrStartStopsHostThatLostItsDescriptor(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	oldHost, oldProvider := startDetachedHost(t, dataDir, "lost")
	loseDescriptor(t, dataDir, "lost")

	transport, err := ConnectOrStart(context.Background(), orphanTestConfig(dataDir, "lost"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = Shutdown(context.Background(), dataDir, "lost") })
	awaitGone(t, oldHost, oldProvider)
	if pid := requestProviderPID(t, transport, 1, "pid"); transport.Reconnected || pid == oldProvider {
		t.Fatalf("resume used the unreachable provider (reconnected=%v pid=%d)", transport.Reconnected, pid)
	}
	_ = transport.Stdin.Close()
}

func TestShutdownStopsHostThatLostItsDescriptor(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	host, provider := startDetachedHost(t, dataDir, "archived")
	loseDescriptor(t, dataDir, "archived")

	if err := Shutdown(context.Background(), dataDir, "archived"); err != nil {
		t.Fatal(err)
	}
	awaitGone(t, host, provider)
}

func TestReconcileStopsHostsNoDescriptorNames(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	replaced, replacedProvider := startDetachedHost(t, dataDir, "kept")
	loseDescriptor(t, dataDir, "kept")
	current, currentProvider := startDetachedHost(t, dataDir, "kept")
	deleted, deletedProvider := startDetachedHost(t, dataDir, "deleted")
	loseDescriptor(t, dataDir, "deleted")

	if err := Reconcile(context.Background(), dataDir, map[string]struct{}{"kept": {}}); err != nil {
		t.Fatal(err)
	}
	awaitGone(t, replaced, replacedProvider, deleted, deletedProvider)
	if !processalive.Alive(current) || !processalive.Alive(currentProvider) {
		t.Fatal("reconcile stopped the host the kept session's descriptor names")
	}
	transport := awaitAttach(t, awaitDescriptor(t, dataDir, "kept"))
	_ = transport.Stdin.Close()
}

func TestStopOrphanHostsSparesAHostStillStarting(t *testing.T) {
	dataDir := t.TempDir()
	host, provider := startDetachedHost(t, dataDir, "starting")
	loseDescriptor(t, dataDir, "starting")

	if err := stopOrphanHosts(dataDir, "starting"); err != nil {
		t.Fatal(err)
	}
	if !processalive.Alive(host) || !processalive.Alive(provider) {
		t.Fatal("stopped a host younger than the start window")
	}
}

func TestReconcileStopsHostsWhenChatHostsDirIsGone(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	host, provider := startDetachedHost(t, dataDir, "swept")
	if err := os.RemoveAll(filepath.Join(dataDir, "chat-hosts")); err != nil {
		t.Fatal(err)
	}

	if err := Reconcile(context.Background(), dataDir, map[string]struct{}{"swept": {}}); err != nil {
		t.Fatal(err)
	}
	awaitGone(t, host, provider)
}

func TestStopHostTreeSkipsAReusedPID(t *testing.T) {
	host, provider := startDetachedHost(t, t.TempDir(), "reused")

	// The same pid with another start identity is a later process that reused
	// the listed host's pid: it must not be signalled.
	stale := hostProcess{pid: host, start: processStart(t, host) + "-earlier"}
	if err := stopHostTree(stale); err != nil {
		t.Fatal(err)
	}
	if !processalive.Alive(host) || !processalive.Alive(provider) {
		t.Fatal("signalled a process whose start identity does not match the listed host")
	}
}

func TestShutdownStopsAProviderWhoseWrapperExited(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	// The wrapper exits at once, but its child keeps the host's output pipe
	// open, so the host never reaps the wrapper: a zombie that still leads its
	// child's process group, while the child is reparented away from the host.
	cfg := Config{SessionID: "wrapped", DataDir: dataDir, Workdir: os.TempDir(), Env: os.Environ(),
		Argv: []string{"/bin/sh", "-c", "/bin/sleep 300 & exit 0"}}
	if err := spawnDetached(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	host := awaitDescriptor(t, dataDir, "wrapped").PID
	start := processStart(t, host)
	t.Cleanup(func() { _ = stopHostTree(hostProcess{pid: host, start: start}) })
	sleeper := awaitReparentedSessionMember(t, host)
	loseDescriptor(t, dataDir, "wrapped")

	if err := Shutdown(context.Background(), dataDir, "wrapped"); err != nil {
		t.Fatal(err)
	}
	awaitGone(t, host, sleeper)
}

// awaitReparentedSessionMember returns a live process in host's session whose
// parent is no longer host.
func awaitReparentedSessionMember(t *testing.T, host int) int {
	t.Helper()
	deadline := time.Now().Add(startupTimeout)
	for time.Now().Before(deadline) {
		ids, err := procmem.Identities(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		for pid, id := range ids {
			if sid, err := unix.Getsid(pid); err == nil && sid == host && pid != host && id.PPID != host {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("no reparented process in the host's session")
	return 0
}

func TestShutdownKeepsFailingWhileAProviderOutlivesTheWait(t *testing.T) {
	withoutOrphanGrace(t)
	dataDir := t.TempDir()
	host, _ := startDetachedHost(t, dataDir, "stuck")
	loseDescriptor(t, dataDir, "stuck")
	wait := awaitProviders
	t.Cleanup(func() { awaitProviders = wait })
	awaitProviders = func(map[int]string, time.Duration) error { return errors.New("provider still running") }

	// The host is the only record of a provider that outlived the wait, so a
	// retry must find it again and fail again, not start a second provider.
	for range 2 {
		if err := Shutdown(context.Background(), dataDir, "stuck"); err == nil {
			t.Fatal("shutdown succeeded while a provider was still running")
		}
		if !processalive.Alive(host) {
			t.Fatal("killed the host while its provider was still running")
		}
	}
	awaitProviders = wait
	if err := Shutdown(context.Background(), dataDir, "stuck"); err != nil {
		t.Fatal(err)
	}
	awaitGone(t, host)
}

func TestSharedPoolHostSurvivesLosingItsOwnDescriptor(t *testing.T) {
	withoutOrphanGrace(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cfg := Config{ShareCodex: true, DataDir: t.TempDir(), Workdir: t.TempDir(),
		Env: append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"), Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	open := func(id string) *Transport {
		cfg.SessionID = id
		tr, err := ConnectOrStart(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tr.Stdin.Close(); _ = Shutdown(context.Background(), cfg.DataDir, id) })
		return tr
	}
	a := open("chat-a")
	sendFrame(t, a, `{"id":1,"method":"thread/resume","params":{"threadId":"a"}}`)
	readFrame(t, a.Stdout.(*bufio.Reader))
	provider := requestProviderPID(t, a, 2, "pid")

	// Chat A still reaches the pool's host through its own descriptor, so the
	// pool's descriptor going missing must not make the host an orphan.
	if err := os.RemoveAll(filepath.Join(cfg.DataDir, "codex-servers", "chat-hosts")); err != nil {
		t.Fatal(err)
	}
	open("chat-b")
	if got := requestProviderPID(t, a, 3, "pid"); got != provider {
		t.Fatalf("chat A's provider changed from %d to %d", provider, got)
	}
}

func TestAwaitProvidersExitWaitsForTheProviderToExit(t *testing.T) {
	cmd := aoprocess.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	providers := map[int]string{cmd.Process.Pid: processStart(t, cmd.Process.Pid)}

	if err := awaitProvidersExit(providers, 50*time.Millisecond); err == nil {
		t.Fatal("reported a running provider as exited")
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	if err := awaitProvidersExit(providers, 2*time.Second); err != nil {
		t.Fatal(err)
	}
}

// processStart returns pid's procmem start identity.
func processStart(t *testing.T, pid int) string {
	t.Helper()
	ids, err := procmem.Identities(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	id, ok := ids[pid]
	if !ok || !id.Known() {
		t.Fatalf("no start identity for pid %d", pid)
	}
	return id.Start
}

func withoutOrphanGrace(t *testing.T) {
	old := orphanHostMinAge
	orphanHostMinAge = 0
	t.Cleanup(func() { orphanHostMinAge = old })
}

func orphanTestConfig(dataDir, sessionID string) Config {
	return Config{SessionID: sessionID, DataDir: dataDir, Workdir: os.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
}

// startDetachedHost starts a host the way a daemon does, learns its provider's
// pid, and detaches, leaving the host running as a daemon restart would.
func startDetachedHost(t *testing.T, dataDir, sessionID string) (host, provider int) {
	t.Helper()
	if err := spawnDetached(context.Background(), orphanTestConfig(dataDir, sessionID)); err != nil {
		t.Fatal(err)
	}
	// A loaded machine can take longer than awaitDescriptor's 3 s to start a
	// host from the test binary; ConnectOrStart allows startupTimeout.
	deadline := time.Now().Add(startupTimeout)
	d, err := readDescriptor(dataDir, sessionID)
	for ; err != nil && time.Now().Before(deadline); d, err = readDescriptor(dataDir, sessionID) {
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("chat host descriptor not published: %v", err)
	}
	start := processStart(t, d.PID)
	t.Cleanup(func() { _ = stopHostTree(hostProcess{pid: d.PID, start: start}) })
	transport := awaitAttach(t, d)
	provider = requestProviderPID(t, transport, 1, "pid")
	_ = transport.Stdin.Close()
	return d.PID, provider
}

func loseDescriptor(t *testing.T, dataDir, sessionID string) {
	t.Helper()
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
}

func awaitGone(t *testing.T, pids ...int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for _, pid := range pids {
		for processalive.Alive(pid) {
			if time.Now().After(deadline) {
				t.Fatalf("process %d still running", pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}
