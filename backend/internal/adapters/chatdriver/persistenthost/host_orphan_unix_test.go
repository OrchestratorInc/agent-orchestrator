//go:build !windows

package persistenthost

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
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

func TestParseHostProcesses(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const data = "/Users/me/.ao/data"
	processes := []struct {
		pid     int
		elapsed string
		argv    []string
	}{
		{101, "1-02:03:04", []string{"/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao-chat-host", "s-1", data, "/w", "--", "codex", "app-server"}},
		{102, "05:07", []string{exe, "chat-host", "s-2", data, "/w", "acp", "fp", "--", "node", "agent.js"}},
		// Not hosts of data: arguments that only look like a host's, another
		// executable's subcommand, and a data dir that only begins with data,
		// which ps prints the same as data followed by another argument.
		{103, "00:09", []string{"/usr/bin/python3", "tool.py", "chat-host", "s-3", data, "/w"}},
		{104, "00:09", []string{"/usr/local/bin/other", "chat-host", "s-4", data, "/w"}},
		{105, "00:09", []string{"/usr/local/bin/ao-chat-host", "s-5", data + " other", "/w", "--", "codex"}},
		// This process, and pid 1.
		{106, "00:09", []string{"/usr/local/bin/ao-chat-host", "s-6", data, "/w", "--", "codex"}},
		{1, "99:00", []string{"/usr/local/bin/ao-chat-host", "s-7", data, "/w", "--", "codex"}},
	}
	var ps strings.Builder
	argv := map[int][]string{}
	for _, p := range processes {
		_, _ = fmt.Fprintf(&ps, "%5d %10s %s\n", p.pid, p.elapsed, strings.Join(p.argv, " "))
		argv[p.pid] = p.argv
	}
	ps.WriteString("  107      00:09 /bin/zsh -c sleep 5\n")

	got := parseHostProcesses(ps.String(), data, 106, func(pid int) ([]string, error) {
		if args, ok := argv[pid]; ok {
			return args, nil
		}
		return nil, os.ErrNotExist
	})
	want := []hostProcess{
		{pid: 101, sessionID: "s-1", age: 26*time.Hour + 3*time.Minute + 4*time.Second},
		{pid: 102, sessionID: "s-2", age: 5*time.Minute + 7*time.Second},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("hosts = %+v, want %+v", got, want)
	}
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
	t.Cleanup(func() { _ = stopHostTree(d.PID) })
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
