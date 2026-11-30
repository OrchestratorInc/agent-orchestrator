package review

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A terminal reviewer receives a review request as a paste plus Enter. While it
// is stopped on a permission prompt, that Enter would answer the prompt for the
// person, so a trigger must never notify it.

func blockedReviewerStore(state domain.ActivityState, prior domain.ReviewRun) *fakeStore {
	return &fakeStore{
		review: &domain.Review{
			ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1",
			ReviewerActivityState: state,
		},
		runs: []domain.ReviewRun{prior},
	}
}

func runningPassOnOlderHead() domain.ReviewRun {
	return domain.ReviewRun{ID: "run-old", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunRunning}
}

func timedOutAutoPass() domain.ReviewRun {
	return domain.ReviewRun{
		ID: "run-old", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto,
		PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunFailed, FailureReason: domain.ReviewFailureTimedOut,
	}
}

func TestTriggerRefusesToNotifyReviewerBlockedOnPermissionPrompt(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityBlocked, runningPassOnOlderHead())
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if !errors.Is(err, ErrReviewAlreadyRunning) {
		t.Fatalf("Trigger error = %v, want ErrReviewAlreadyRunning", err)
	}
	if launcher.notified || launcher.spawned {
		t.Fatalf("a blocked reviewer must not be written to or replaced: %+v", launcher)
	}
	if got := store.review.ReviewerActivityState; got != domain.ActivityBlocked {
		t.Fatalf("reviewer activity = %q, want the blocked reading kept", got)
	}
	if len(store.runs) != 1 || store.runs[0].Status != domain.ReviewRunRunning {
		t.Fatalf("the running pass must be left alone: %+v", store.runs)
	}
}

func TestAutoTriggerSkipsReviewerStillBlockedAfterTimedOutPass(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityBlocked, timedOutAutoPass())
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.SkipReason != "reviewer_awaiting_user" || res.Created {
		t.Fatalf("result = %+v, want a reviewer_awaiting_user skip", res)
	}
	if launcher.notified || launcher.spawned {
		t.Fatalf("a blocked reviewer must not be written to or replaced: %+v", launcher)
	}
	if len(store.runs) != 1 {
		t.Fatalf("no run may be created for a skipped trigger: %+v", store.runs)
	}
}

func TestAutoTriggerStillNotifiesIdleReviewerAfterTimedOutPass(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityIdle, timedOutAutoPass())
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.SkipReason != "" || !res.Created || !launcher.notified || launcher.spawned {
		t.Fatalf("an idle reviewer must be notified on the new head: res=%+v launcher=%+v", res, launcher)
	}
}

func TestTriggerRelaunchesBlockedReviewerWhosePaneIsGone(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityBlocked, timedOutAutoPass())
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.SkipReason != "" || !res.Created || launcher.notified {
		t.Fatalf("a stale blocked reading on a dead pane must not stall reviews: res=%+v launcher=%+v", res, launcher)
	}
	if !launcher.spawned && !launcher.restored {
		t.Fatalf("expected a fresh reviewer launch: %+v", launcher)
	}
}

// A changed reviewer model starts a fresh reviewer when no pass is running, so
// the trigger never writes to the blocked pane and must not be refused.
func TestTriggerWithChangedModelReplacesBlockedReviewer(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityBlocked, domain.ReviewRun{
		ID: "run-old", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, LaunchID: "launch-1", ReviewerModel: "model-a",
		PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
	})
	store.review.ReviewerLaunchID = "launch-1"
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "model-b"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("a changed model should start a fresh reviewer, not notify the blocked pane: %+v", launcher)
	}
}

// With a pass still running, a changed model keeps the serving reviewer, so
// the new task would be pasted into its pane: a blocked one must refuse.
func TestTriggerWithChangedModelStillRefusesBlockedServingReviewer(t *testing.T) {
	store := blockedReviewerStore(domain.ActivityBlocked, domain.ReviewRun{
		ID: "run-old", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, LaunchID: "launch-1", ReviewerModel: "model-a",
		PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha0", Status: domain.ReviewRunRunning,
	})
	store.review.ReviewerLaunchID = "launch-1"
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "model-b"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if !errors.Is(err, ErrReviewAlreadyRunning) {
		t.Fatalf("Trigger error = %v, want ErrReviewAlreadyRunning", err)
	}
	if launcher.notified || launcher.spawned {
		t.Fatalf("a blocked serving reviewer must not be written to or replaced: %+v", launcher)
	}
}
