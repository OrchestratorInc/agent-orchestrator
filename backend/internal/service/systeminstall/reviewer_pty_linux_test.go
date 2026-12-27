package systeminstall

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"syscall"
	"testing"

	"github.com/creack/pty"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type reviewerPTY struct{ shellPID, reviewerPID int }

func processExists(pid int) (bool, error) {
	err := syscall.Kill(pid, 0)
	if errors.Is(err, syscall.ESRCH) {
		return false, nil
	}
	return err == nil, err
}
func (r reviewerPTY) IsChildAlive(context.Context, ports.RuntimeHandle) (bool, error) {
	return processExists(r.shellPID)
}
func (r reviewerPTY) ProbeFencedRuntime(_ context.Context, ref ports.FencedRuntimeRef) ports.FencedProbeResult {
	if ref.Handle.ID != "fixture-pty" || string(ref.SessionID) != ref.Handle.ID || ref.Generation != "fixture-launch" {
		return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonIdentityMissing}
	}
	alive, err := processExists(r.reviewerPID)
	if err != nil {
		return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonProbeFailed}
	}
	if alive {
		return ports.FencedProbeResult{Liveness: ports.FencedAlive, Reason: ports.FencedReasonExactMatch}
	}
	return ports.FencedProbeResult{Liveness: ports.FencedDead, Reason: ports.FencedReasonExactAbsent}
}

func TestIdleUpdateAcceptsFencedExitWithLiveShellFixture(t *testing.T) {
	// A test-owned PTY shell reaps its reviewer child then stays open.
	// The PID-based fixture supplies liveness evidence; this exercises the
	// maintenance gate, not the production tmux or ConPTY probe.
	cmd := exec.CommandContext(t.Context(), "sh", "-c", `sh -c 'exit 0' & reviewer=$!; wait "$reviewer" || exit 1; echo "$reviewer"; read done`)
	tty, err := pty.Start(cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = fmt.Fprintln(tty, "done"); _ = cmd.Wait(); _ = tty.Close() }()
	line, err := bufio.NewReader(tty).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	runtime := reviewerPTY{shellPID: cmd.Process.Pid}
	if _, err := fmt.Sscan(line, &runtime.reviewerPID); err != nil {
		t.Fatal(err)
	}
	shell, err := processExists(runtime.shellPID)
	if err != nil || !shell {
		t.Fatalf("fixture shell PID %d: alive=%t, err=%v", runtime.shellPID, shell, err)
	}
	reviewer, err := processExists(runtime.reviewerPID)
	if err != nil || reviewer {
		t.Fatalf("fixture reviewer PID %d: alive=%t, err=%v; want reaped", runtime.reviewerPID, reviewer, err)
	}
	svc, coord, _ := windowsIdleService(t, false)
	*coord.sessions = []domain.SessionRecord{{ID: "finished", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}}}
	svc.reviewers = reviewerListerStub{handles: []domain.ReviewerHandle{{SessionID: "finished", Harness: domain.ReviewerHarness(TargetAuggie), HandleID: "fixture-pty", LaunchID: "fixture-launch"}}}
	svc.reviewerRuntime = runtime
	var job Job
	ready := svc.idleUpdateReady(t.Context(), coord, domain.AgentHarness(TargetAuggie), &job)
	t.Logf("ptyShellAlive=%t reviewerAlive=%t ready=%t waitingOn=%v", shell, reviewer, ready, job.WaitingOn)
	if !ready || len(job.WaitingOn) != 0 {
		t.Fatalf("ready=%t waitingOn=%v; want ready with no blockers", ready, job.WaitingOn)
	}
}
