package systeminstall

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestReviewerIdleFixtureProcess(t *testing.T) {
	if os.Getenv("AO_TEST_REVIEWER_CHILD") != "1" {
		return
	}
	fmt.Fprintln(os.Stdout, "ready")
	_, _ = io.Copy(io.Discard, os.Stdin)
}

type reviewerChildren map[string]<-chan struct{}

func (p reviewerChildren) IsChildAlive(_ context.Context, h ports.RuntimeHandle) (bool, error) {
	done, ok := p[h.ID]
	if !ok {
		return false, errors.New("unknown handle")
	}
	select {
	case <-done:
		return false, nil
	default:
		return true, nil
	}
}

func (p reviewerChildren) HasSupervisedProcessRecord(_ context.Context, h ports.RuntimeHandle) (bool, error) {
	return true, nil
}
func (p reviewerChildren) IsExactSupervisedProcessAlive(ctx context.Context, h ports.RuntimeHandle, ref ports.SupervisedProcessRef) (bool, error) {
	if ref.LaunchID != "launch-"+h.ID || string(ref.SessionID) != h.ID {
		return false, nil // Exact launch probes may report a mismatched generation as false.
	}
	if h.ID == "mismatched-generation" || h.ID == "manual-relaunch" {
		return false, nil
	}
	if h.ID == "finished-retained-terminal" {
		return p.IsChildAlive(ctx, ports.RuntimeHandle{ID: "exited-reviewer"})
	}
	return p.IsChildAlive(ctx, h)
}
func (p reviewerChildren) ProbeFencedRuntime(ctx context.Context, ref ports.FencedRuntimeRef) ports.FencedProbeResult {
	switch ref.Handle.ID {
	case "manual-relaunch":
		return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonIdentityMissing}
	case "mismatched-generation":
		return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonGenerationMismatch}
	}
	alive, err := p.IsExactSupervisedProcessAlive(ctx, ref.Handle, ports.SupervisedProcessRef{SessionID: ref.SessionID, LaunchID: ref.Generation})
	if err != nil {
		return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonProbeFailed}
	}
	if alive {
		return ports.FencedProbeResult{Liveness: ports.FencedAlive, Reason: ports.FencedReasonExactMatch}
	}
	return ports.FencedProbeResult{Liveness: ports.FencedDead, Reason: ports.FencedReasonExactAbsent}
}

func TestIdleUpdateRetainedReviewerHandles(t *testing.T) {
	svc, coordinator, ran := windowsIdleService(t, false)
	children := reviewerChildren{}
	var handles []domain.ReviewerHandle
	*coordinator.sessions = nil
	for _, id := range []string{"finished-live", "finished-retained-terminal", "finished-stale", "finished-unknown", "mismatched-generation", "manual-relaunch"} {
		*coordinator.sessions = append(*coordinator.sessions, domain.SessionRecord{ID: domain.SessionID(id), IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}})
		handles = append(handles, domain.ReviewerHandle{SessionID: domain.SessionID(id), Harness: domain.ReviewerHarness(TargetAuggie), HandleID: id, LaunchID: "launch-" + id})
		if id == "finished-unknown" || id == "manual-relaunch" {
			continue
		}
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestReviewerIdleFixtureProcess$")
		cmd.Env = append(os.Environ(), "AO_TEST_REVIEWER_CHILD=1")
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		ready, readErr := bufio.NewReader(out).ReadString('\n')
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		t.Cleanup(func() { _ = in.Close(); <-done })
		if ready != "ready\n" || readErr != nil {
			t.Fatalf("child readiness %q: %v", ready, readErr)
		}
		children[id] = done
		if id == "finished-stale" {
			_ = in.Close()
			<-done
		}
	}
	children["exited-reviewer"] = children["finished-stale"]
	handles = append(handles, domain.ReviewerHandle{SessionID: "chat-handle", Harness: domain.ReviewerHarness(TargetAuggie), HandleID: domain.ReviewerChatHandlePrefix + "saved"})
	svc.reviewers = reviewerListerStub{handles: handles, chats: []domain.Review{{SessionID: "recoverable-chat", Harness: domain.ReviewerHarness(TargetAuggie), ControllerGeneration: "generation"}}}
	svc.reviewerRuntime = children
	ctx := context.Background()
	job, err := svc.StartAgentOperation(ctx, TargetAuggie, "npm", AgentOperationUpdate, "")
	if err != nil || job.Status != StatusWaitingForIdle {
		t.Fatalf("start: %v %v", job.Status, err)
	}
	defer func() {
		j, e := svc.CancelAgentOperation(ctx, TargetAuggie)
		svc.workers.Wait()
		if e != nil || j.Status != StatusInterrupted || len(*ran) != 0 {
			t.Errorf("shutdown: %s %v, installer calls %d", j.Status, e, len(*ran))
		}
	}()
	job = waitForJob(t, svc, TargetAuggie, func(j Job) bool { return len(j.WaitingOn) > 0 })
	want := []domain.SessionWait{{SessionID: "chat-handle", Reason: domain.SessionWaitReviewer}, {SessionID: "finished-live", Reason: domain.SessionWaitReviewer}, {SessionID: "finished-unknown", Reason: domain.SessionWaitReviewer}, {SessionID: "manual-relaunch", Reason: domain.SessionWaitReviewer}, {SessionID: "mismatched-generation", Reason: domain.SessionWaitReviewer}, {SessionID: "recoverable-chat", Reason: domain.SessionWaitReviewer}}
	t.Logf("waitingOn=%v", job.WaitingOn)
	if !slices.Equal(job.WaitingOn, want) {
		t.Fatalf("waitingOn=%v, want %v", job.WaitingOn, want)
	}
}
