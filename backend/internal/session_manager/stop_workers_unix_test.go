//go:build !windows

package sessionmanager

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/processalive"
)

type treeStopChatLauncher struct {
	mu      sync.Mutex
	cmdByID map[domain.SessionID]*exec.Cmd
	stopped []domain.SessionID
	recordingLauncher
}

func (l *treeStopChatLauncher) StopChat(_ context.Context, id domain.SessionID) error {
	l.mu.Lock()
	cmd := l.cmdByID[id]
	l.stopped = append(l.stopped, id)
	l.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = aoprocess.TerminateGroup(cmd.Process.Pid, time.Second)
		_ = cmd.Wait()
	}
	return nil
}

func spawnTestProcessTree(t *testing.T, dir string) (*exec.Cmd, int) {
	t.Helper()
	pidFile := filepath.Join(dir, "grandchild.pid")
	cmd := exec.CommandContext(context.Background(), "sh", "-c", `sleep 60 & echo $! > "$1"; wait`, "_", pidFile)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start process tree: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = aoprocess.TerminateGroup(cmd.Process.Pid, 500*time.Millisecond)
			_ = cmd.Wait()
		}
	})
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(pidFile); err == nil {
			if n, convErr := strconv.Atoi(strings.TrimSpace(string(data))); convErr == nil && n > 0 {
				return cmd, n
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("grandchild PID was not written")
	return nil, 0
}

func TestForceStopWorkersForShutdownTerminatesTreeWritesReceiptAndMarksExited(t *testing.T) {
	dataDir := t.TempDir()
	treeDir := t.TempDir()
	workerCmd, grandchildPID := spawnTestProcessTree(t, treeDir)
	workerPID := workerCmd.Process.Pid

	unrelated := exec.CommandContext(context.Background(), "sleep", "60")
	unrelated.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := unrelated.Start(); err != nil {
		t.Fatalf("start unrelated process: %v", err)
	}
	t.Cleanup(func() {
		_ = aoprocess.TerminateGroup(unrelated.Process.Pid, 500*time.Millisecond)
		_ = unrelated.Wait()
	})

	st := newFakeStore()
	st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
	st.sessions["demo-1"] = domain.SessionRecord{
		ID: "demo-1", ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-1", Branch: "ao/demo-1"},
	}
	st.sessions["demo-orch"] = domain.SessionRecord{
		ID: "demo-orch", ProjectID: "demo", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-orch", Branch: "ao/demo-orch"},
	}

	chat := &treeStopChatLauncher{cmdByID: map[domain.SessionID]*exec.Cmd{"demo-1": workerCmd}}
	manager := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: chat,
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})

	active, err := manager.ActiveWorkerIDs(context.Background())
	if err != nil {
		t.Fatalf("ActiveWorkerIDs: %v", err)
	}
	if !slices.Equal(active, []domain.SessionID{"demo-1"}) {
		t.Fatalf("ActiveWorkerIDs = %v, want [demo-1]", active)
	}

	receipts, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, func(id domain.SessionID) (ports.ProcessRoot, bool) {
		if id == "demo-1" {
			return ports.ProcessRoot{PID: workerPID}, true
		}
		return ports.ProcessRoot{}, false
	})
	if err != nil {
		t.Fatalf("ForceStopWorkersForShutdown: %v", err)
	}
	if len(receipts) != 1 {
		t.Fatalf("receipts len = %d, want 1", len(receipts))
	}

	// Worker process tree must be dead; unrelated process must still be alive.
	if processalive.Alive(workerPID) {
		t.Fatalf("worker host PID %d survived force stop", workerPID)
	}
	if processalive.Alive(grandchildPID) {
		t.Fatalf("worker grandchild PID %d survived force stop", grandchildPID)
	}
	if !processalive.Alive(unrelated.Process.Pid) {
		t.Fatalf("unrelated user process PID %d was unexpectedly terminated", unrelated.Process.Pid)
	}

	// Session state in store must be exited so a restarted daemon does not report working.
	if got := st.sessions["demo-1"].Activity.State; got != domain.ActivityExited {
		t.Fatalf("demo-1 activity state = %q, want exited", got)
	}

	// Structured termination receipt must be written on disk with terminated PIDs.
	raw, err := os.ReadFile(TerminationReceiptPath(dataDir, "demo-1"))
	if err != nil {
		t.Fatalf("read termination receipt: %v", err)
	}
	var receipt TerminationReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil {
		t.Fatalf("unmarshal termination receipt: %v", err)
	}
	if receipt.SessionID != "demo-1" || receipt.Reason != "daemon_force_stop" {
		t.Fatalf("unexpected receipt header: %+v", receipt)
	}
	if !slices.Contains(receipt.TerminatedPIDs, workerPID) || !slices.Contains(receipt.TerminatedPIDs, grandchildPID) {
		t.Fatalf("receipt terminatedPids = %v, want both %d and %d", receipt.TerminatedPIDs, workerPID, grandchildPID)
	}
	if slices.Contains(receipt.TerminatedPIDs, unrelated.Process.Pid) {
		t.Fatalf("receipt terminatedPids = %v, must not include unrelated PID %d", receipt.TerminatedPIDs, unrelated.Process.Pid)
	}
}

func TestRepeatedStopServeCyclesLeaveNoOrphanedChatHosts(t *testing.T) {
	dataDir := t.TempDir()
	for cycle := range 5 {
		sessionID := domain.SessionID("demo-cycle-" + strconv.Itoa(cycle))
		cmd, grandchildPID := spawnTestProcessTree(t, t.TempDir())
		hostPID := cmd.Process.Pid

		st := newFakeStore()
		st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
		st.sessions[sessionID] = domain.SessionRecord{
			ID: sessionID, ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityActive},
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/" + string(sessionID), Branch: "ao/" + string(sessionID)},
		}
		chat := &treeStopChatLauncher{cmdByID: map[domain.SessionID]*exec.Cmd{sessionID: cmd}}
		manager := New(Deps{
			Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
			Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: chat,
			LookPath: func(string) (string, error) { return "/bin/true", nil },
		})

		if _, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, func(id domain.SessionID) (ports.ProcessRoot, bool) {
			if id == sessionID {
				return ports.ProcessRoot{PID: hostPID}, true
			}
			return ports.ProcessRoot{}, false
		}); err != nil {
			t.Fatalf("cycle %d: ForceStopWorkersForShutdown: %v", cycle, err)
		}
		if processalive.Alive(hostPID) || processalive.Alive(grandchildPID) {
			t.Fatalf("cycle %d: orphaned process survived (host=%d alive=%v, grandchild=%d alive=%v)",
				cycle, hostPID, processalive.Alive(hostPID), grandchildPID, processalive.Alive(grandchildPID))
		}
		if st.sessions[sessionID].Activity.State != domain.ActivityExited {
			t.Fatalf("cycle %d: session state = %q, want exited", cycle, st.sessions[sessionID].Activity.State)
		}
	}
}

func TestForceStopWorkersDoesNotWriteReceiptWhenProcessSurvives(t *testing.T) {
	dataDir := t.TempDir()
	cmd, _ := spawnTestProcessTree(t, t.TempDir())
	hostPID := cmd.Process.Pid

	st := newFakeStore()
	st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
	st.sessions["demo-stuck"] = domain.SessionRecord{
		ID: "demo-stuck", ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-stuck", Branch: "ao/demo-stuck"},
	}

	// recordingLauncher.StopChat succeeds without killing cmd, leaving hostPID alive.
	manager := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: &recordingLauncher{},
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})

	receipts, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, func(id domain.SessionID) (ports.ProcessRoot, bool) {
		if id == "demo-stuck" {
			return ports.ProcessRoot{PID: hostPID}, true
		}
		return ports.ProcessRoot{}, false
	})
	if err == nil || !strings.Contains(err.Error(), "surviving pids") {
		t.Fatalf("err = %v, want surviving pids error", err)
	}
	if len(receipts) != 0 {
		t.Fatalf("receipts = %+v, want empty on incomplete termination", receipts)
	}
	if _, statErr := os.Stat(TerminationReceiptPath(dataDir, "demo-stuck")); !os.IsNotExist(statErr) {
		t.Fatalf("expected no receipt file on incomplete termination, stat err = %v", statErr)
	}
}

type boundedRootFakeRuntime struct {
	fakeRuntime
	roots []ports.ProcessRoot
	err   error
}

func (r *boundedRootFakeRuntime) BoundedProcessRoots(context.Context, ports.RuntimeHandle) ([]ports.ProcessRoot, error) {
	return r.roots, r.err
}

func TestForceStopWorkersIgnoresReusedBoundedRootPIDForInactiveWorker(t *testing.T) {
	dataDir := t.TempDir()
	replacement := exec.CommandContext(context.Background(), "sleep", "60")
	replacement.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := replacement.Start(); err != nil {
		t.Fatalf("start replacement process: %v", err)
	}
	t.Cleanup(func() {
		_ = aoprocess.TerminateGroup(replacement.Process.Pid, 500*time.Millisecond)
		_ = replacement.Wait()
	})

	st := newFakeStore()
	st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
	st.sessions["demo-idle-tui"] = domain.SessionRecord{
		ID: "demo-idle-tui", ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-idle-tui", Branch: "ao/demo-idle-tui", RuntimeHandleID: "pty-1", RuntimeLaunchID: "launch-1"},
	}

	// StartedBy is far in the past, so replacement.Process.Pid is a reused PID.
	rt := &boundedRootFakeRuntime{
		roots: []ports.ProcessRoot{{PID: replacement.Process.Pid, StartedBy: time.Now().Add(-10 * time.Minute)}},
	}
	manager := New(Deps{
		Runtime: rt, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: &recordingLauncher{},
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})

	receipts, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, nil)
	if err != nil {
		t.Fatalf("ForceStopWorkersForShutdown: %v", err)
	}
	if len(receipts) != 0 || rt.destroyed != 0 {
		t.Fatalf("reused PID selected inactive worker: receipts=%d destroyed=%d", len(receipts), rt.destroyed)
	}
	if !processalive.Alive(replacement.Process.Pid) {
		t.Fatalf("replacement process %d was unexpectedly terminated", replacement.Process.Pid)
	}
}

func TestForceStopWorkersPropagatesRuntimeRootInspectionError(t *testing.T) {
	dataDir := t.TempDir()
	st := newFakeStore()
	st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
	st.sessions["demo-tui-err"] = domain.SessionRecord{
		ID: "demo-tui-err", ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-tui-err", Branch: "ao/demo-tui-err", RuntimeHandleID: "pty-err", RuntimeLaunchID: "launch-1"},
	}

	rt := &boundedRootFakeRuntime{
		fakeRuntime: fakeRuntime{aliveByHandle: map[string]bool{"pty-err": true}},
		err:         errors.New("runtime root lookup failed"),
	}
	manager := New(Deps{
		Runtime: rt, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: &recordingLauncher{},
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})

	_, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, nil)
	if err == nil || !strings.Contains(err.Error(), "runtime root lookup failed") {
		t.Fatalf("err = %v, want runtime root lookup failed", err)
	}
}

func TestForceStopWorkersIgnoresReusedHostPIDForInactiveWorker(t *testing.T) {
	dataDir := t.TempDir()
	replacement := exec.CommandContext(context.Background(), "sleep", "60")
	replacement.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := replacement.Start(); err != nil {
		t.Fatalf("start replacement process: %v", err)
	}
	t.Cleanup(func() {
		_ = aoprocess.TerminateGroup(replacement.Process.Pid, 500*time.Millisecond)
		_ = replacement.Wait()
	})

	st := newFakeStore()
	st.projects["demo"] = domain.ProjectRecord{ID: "demo", Config: testRoleAgents()}
	st.sessions["demo-exited-chat"] = domain.SessionRecord{
		ID: "demo-exited-chat", ProjectID: "demo", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/demo-exited-chat", Branch: "ao/demo-exited-chat"},
	}

	chat := &recordingLauncher{}
	manager := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: chat,
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})

	receipts, err := manager.ForceStopWorkersForShutdown(context.Background(), dataDir, func(id domain.SessionID) (ports.ProcessRoot, bool) {
		if id == "demo-exited-chat" {
			return ports.ProcessRoot{PID: replacement.Process.Pid, StartedBy: time.Now().Add(-10 * time.Minute)}, true
		}
		return ports.ProcessRoot{}, false
	})
	if err != nil {
		t.Fatalf("ForceStopWorkersForShutdown: %v", err)
	}
	if len(receipts) != 0 {
		t.Fatalf("reused host PID selected inactive worker: receipts=%+v", receipts)
	}
	if !processalive.Alive(replacement.Process.Pid) {
		t.Fatalf("replacement process %d was unexpectedly terminated", replacement.Process.Pid)
	}
}
