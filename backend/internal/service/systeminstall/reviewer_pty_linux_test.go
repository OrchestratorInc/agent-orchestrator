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

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
func (r reviewerPTY) HasSupervisedProcessRecord(context.Context, ports.RuntimeHandle) (bool, error) {
	return true, nil
}
func (r reviewerPTY) IsExactSupervisedProcessAlive(_ context.Context, h ports.RuntimeHandle, ref ports.SupervisedProcessRef) (bool, error) {
	if h.ID != "fixture-pty" || string(ref.SessionID) != h.ID || ref.LaunchID != "fixture-launch" {
		return false, fmt.Errorf("unexpected launch %+v", ref)
	}
	return processExists(r.reviewerPID)
}
func TestIdleUpdateExitedReviewerInLivePTY(t *testing.T) {
	// The PTY shell reaps its reviewer command, reports its PID, then waits
	// for input. The launcher can still reach this shell after the review ends.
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
		t.Fatal("PTY shell must be live", err)
	}
	reviewer, err := processExists(runtime.reviewerPID)
	if err != nil || reviewer {
		t.Fatal("reviewer must be reaped", err)
	}
	svc, coord, _ := windowsIdleService(t, false)
	*coord.sessions = []domain.SessionRecord{{ID: "finished", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}}}
	svc.reviewers = reviewerListerStub{handles: []domain.ReviewerHandle{{SessionID: "finished", Harness: domain.ReviewerHarness(TargetAuggie), HandleID: "fixture-pty", LaunchID: "fixture-launch"}}}
	svc.reviewerRuntime = runtime
	var job Job
	ready := svc.idleUpdateReady(t.Context(), coord, domain.AgentHarness(TargetAuggie), &job)
	t.Logf("ptyShellAlive=%t reviewerAlive=%t ready=%t waitingOn=%v", shell, reviewer, ready, job.WaitingOn)
	if !ready || len(job.WaitingOn) != 0 {
		t.Fail()
	}
}
