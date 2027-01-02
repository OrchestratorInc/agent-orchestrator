package review

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const requestedPRURL = "https://github.com/o/r/pull/1"

func requestedRun(id string, harness domain.ReviewerHarness, status domain.ReviewRunStatus, verdict domain.ReviewVerdict, created int64) domain.ReviewRun {
	return domain.ReviewRun{
		ID: id, ReviewID: "rev-" + string(harness), SessionID: "mer-1", Harness: harness,
		PRURL: requestedPRURL, TargetSHA: "sha1", Status: status, Verdict: verdict,
		CreatedAt: time.Unix(created, 0).UTC(),
	}
}

// A worker asking for its own review must hear that the head is already being
// reviewed rather than silently get the existing pass back.
func TestTriggerRejectReviewedHeadReportsRunningReview(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
		},
		runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunRunning, domain.VerdictNone, 1)},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true})
	if !errors.Is(err, ErrReviewAlreadyRunning) || !errors.Is(err, ErrConflict) {
		t.Fatalf("err = %v, want ErrReviewAlreadyRunning", err)
	}
	if !strings.Contains(err.Error(), "claude-code is already reviewing PR #1 head sha1") || !strings.Contains(err.Error(), "--rerun") {
		t.Fatalf("err = %q, want reviewer, PR, head, and the --rerun hint", err)
	}
	if launcher.spawnCount != 0 || launcher.notified || len(store.runs) != 1 {
		t.Fatalf("a rejected trigger must start nothing: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

// "Any review on that head" counts every reviewer, even when a later pass by
// another reviewer failed and so is the newest run on the head.
func TestTriggerRejectReviewedHeadReportsAnyCompletedReview(t *testing.T) {
	store := &fakeStore{
		runs: []domain.ReviewRun{
			requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
			requestedRun("run-2", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 2),
		},
	}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true})
	if !errors.Is(err, ErrHeadAlreadyReviewed) {
		t.Fatalf("err = %v, want ErrHeadAlreadyReviewed", err)
	}
	if !strings.Contains(err.Error(), "PR #1 head sha1 was already reviewed") || !strings.Contains(err.Error(), "push new commits, or pass --rerun") {
		t.Fatalf("err = %q, want the already-reviewed explanation", err)
	}
	if launcher.spawnCount != 0 || len(store.runs) != 2 {
		t.Fatalf("a rejected trigger must start nothing: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestTriggerRejectReviewedHeadStartsAnUnreviewedHeadAsAgent(t *testing.T) {
	store := &fakeStore{
		runs: []domain.ReviewRun{requestedRun("run-old", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictChangesRequested, 1)},
	}
	store.runs[0].TargetSHA = "sha0"
	launcher := &fakeLauncher{handle: "claude-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 1 {
		t.Fatalf("result = %+v, want one new pass", res)
	}
	if got := res.CreatedRuns[0]; got.TargetSHA != "sha1" || got.TriggerSource != domain.ReviewTriggerAgent {
		t.Fatalf("run = %+v, want the new head recorded as agent-requested", got)
	}
}

// --rerun really reviews the same commit again with the same reviewer. The
// SQLite unique index used to make this collide with the approved pass.
func TestTriggerRerunReviewsAnApprovedHeadAgainWithTheSameReviewer(t *testing.T) {
	ctx := context.Background()
	store := newSQLiteReviewStore(t)
	worker := liveWorker()
	seedReviewWorker(t, store, worker)
	now := time.Unix(1, 0).UTC()
	if err := store.UpsertReview(ctx, domain.Review{ID: "rev-claude-code", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerClaudeCode, InterfaceMode: domain.ReviewerInterfaceTUI, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatalf("seed review: %v", err)
	}
	approved := requestedRun("run-approved", domain.ReviewerClaudeCode, domain.ReviewRunRunning, domain.VerdictNone, 1)
	if err := store.InsertReviewRun(ctx, approved); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := store.TransitionReviewRun(ctx, approved.ID, domain.ActiveReviewRunStatuses, domain.ReviewRunCompleted, domain.ReviewRunPatch{Verdict: domain.VerdictApproved}); err != nil {
		t.Fatalf("approve seeded run: %v", err)
	}
	launcher := &fakeLauncher{handle: "claude-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.TriggerWithOptions(ctx, worker.ID, TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true}); !errors.Is(err, ErrHeadAlreadyReviewed) {
		t.Fatalf("without --rerun: err = %v, want ErrHeadAlreadyReviewed", err)
	}
	res, err := eng.TriggerWithOptions(ctx, worker.ID, TriggerOptions{Source: domain.ReviewTriggerAgent, Rerun: true})
	if err != nil {
		t.Fatalf("rerun: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 1 || res.CreatedRuns[0].Harness != domain.ReviewerClaudeCode || res.CreatedRuns[0].TargetSHA != "sha1" {
		t.Fatalf("rerun result = %+v, want a new claude-code pass on sha1", res)
	}
	runs, err := store.ListReviewRunsBySession(ctx, worker.ID)
	if err != nil {
		t.Fatalf("list runs: %v", err)
	}
	if len(runs) != 2 {
		t.Fatalf("runs = %+v, want the approved pass plus the rerun", runs)
	}
}

// A worker may ask several reviewers at once. Adding one must not cancel or
// tear down another that is still working on the same head.
func TestTriggerRerunAddsAParallelReviewerWithoutStoppingTheRunningOne(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane", ReviewerActivityState: domain.ActivityActive},
		},
		runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunRunning, domain.VerdictNone, 1)},
	}
	launcher := &fakeLauncher{alive: true, handle: "codex-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Harness: domain.ReviewerCodex, Source: domain.ReviewTriggerAgent, Rerun: true})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 1 || res.CreatedRuns[0].Harness != domain.ReviewerCodex {
		t.Fatalf("result = %+v, want a new codex pass", res)
	}
	if launcher.destroyCalls != 0 {
		t.Fatalf("the running claude-code reviewer was destroyed: %+v", launcher)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("claude-code run = %+v, want still running", got)
	}
	if review := store.reviews[domain.ReviewerClaudeCode]; review.ReviewerHandleID != "claude-pane" {
		t.Fatalf("claude-code reviewer row = %+v, want its pane kept", review)
	}

	list, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	harnesses := map[domain.ReviewerHarness]bool{}
	for _, surface := range list.ActiveReviewers {
		harnesses[surface.Harness] = true
	}
	if !harnesses[domain.ReviewerClaudeCode] || !harnesses[domain.ReviewerCodex] {
		t.Fatalf("active reviewers = %+v, want both claude-code and codex", list.ActiveReviewers)
	}
	if len(list.Reviews) != 1 || list.Reviews[0].Status != ReviewStateRunning {
		t.Fatalf("reviews = %+v, want the head shown as running", list.Reviews)
	}
}

// An idle pane of another reviewer is still released, as before, so parallel
// support does not leak reviewer processes.
func TestTriggerReleasesAnIdleOtherReviewer(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
		},
		runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1)},
	}
	launcher := &fakeLauncher{alive: true, handle: "codex-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Harness: domain.ReviewerCodex, Source: domain.ReviewTriggerAgent, Rerun: true}); err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if launcher.destroyCalls != 1 || launcher.destroyedHandle != "claude-pane" {
		t.Fatalf("launcher = %+v, want the idle claude-code pane released", launcher)
	}
}

func TestTriggerRerunNeverStartsTheSameReviewerTwiceOnOneHead(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
		},
		runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunRunning, domain.VerdictNone, 1)},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, Rerun: true})
	if !errors.Is(err, ErrReviewAlreadyRunning) || !strings.Contains(err.Error(), "--agent") {
		t.Fatalf("err = %v, want ErrReviewAlreadyRunning suggesting another --agent", err)
	}
	if launcher.spawnCount != 0 || launcher.notified || len(store.runs) != 1 {
		t.Fatalf("nothing should start: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestTriggerRejectsAutomaticRerunAndUnknownSource(t *testing.T) {
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})
	for _, opts := range []TriggerOptions{
		{Source: domain.ReviewTriggerAuto, Rerun: true},
		{Source: domain.ReviewTriggerAuto, RejectReviewedHead: true},
		{Source: "robot"},
	} {
		if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", opts); !errors.Is(err, ErrInvalid) {
			t.Fatalf("opts %+v: err = %v, want ErrInvalid", opts, err)
		}
	}
}

func TestCancelStopsEveryRunningReviewer(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
			domain.ReviewerCodex:      {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
		},
		runs: []domain.ReviewRun{
			requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunRunning, domain.VerdictNone, 1),
			requestedRun("run-2", domain.ReviewerCodex, domain.ReviewRunRunning, domain.VerdictNone, 2),
		},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.Cancel(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if len(res.CancelledRuns) != 2 {
		t.Fatalf("cancelled = %+v, want both reviewers' runs", res.CancelledRuns)
	}
	// Both reviewers are still alive, so the stop is not confirmed yet.
	for _, run := range store.runs {
		if run.Status != domain.ReviewRunCancelling || run.CancelledBy != domain.ReviewCancelledByUser || run.CancelRequestedAt == nil {
			t.Fatalf("run %s = %+v, want cancelling by user", run.ID, run)
		}
	}
	if res.ReviewerHandleID != "claude-pane" {
		t.Fatalf("reported handle = %q, want the selected claude-code reviewer", res.ReviewerHandleID)
	}
	launcher.alive = false
	if err := eng.EvaluateSession(context.Background(), "mer-1"); err != nil {
		t.Fatalf("EvaluateSession: %v", err)
	}
	for _, run := range store.runs {
		if run.Status != domain.ReviewRunCancelled || run.CancelledBy != domain.ReviewCancelledByUser {
			t.Fatalf("run %s = %+v, want cancelled once both reviewers stopped", run.ID, run)
		}
	}
}

// A dead pane must only fail its own reviewer's runs, never another reviewer's
// pass that is still running on the same worker.
func TestTriggerStaleReviewerCancelIsScopedToThatReviewer(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerCodex: {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
		},
		runs: []domain.ReviewRun{
			requestedRun("run-1", domain.ReviewerCodex, domain.ReviewRunRunning, domain.VerdictNone, 1),
		},
	}
	store.runs[0].PRURL = "https://github.com/o/r/pull/2"
	launcher := &fakeLauncher{alive: true, handle: "claude-pane"}
	prs := fakePRs{prs: []domain.PullRequest{{URL: requestedPRURL, Number: 1, HeadSHA: "sha1"}, {URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha1"}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true}); err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("codex run = %+v, want untouched by the claude-code trigger", got)
	}
}

func TestReviewerDefaultsToTheProjectDefaultWorkerConfig(t *testing.T) {
	worker := liveWorker()
	worker.Harness = domain.HarnessClaudeCode
	projects := fakeProjects{cfg: domain.ProjectConfig{
		AgentConfig: domain.AgentConfig{Permissions: "bypass-permissions"},
		Worker:      domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Model: "gpt-5.5", Effort: "high", Permissions: "bypass-permissions"}},
	}}
	launcher := &fakeLauncher{handle: "codex-pane"}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), projects, launcher)

	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if res.Run.Harness != domain.ReviewerCodex {
		t.Fatalf("harness = %q, want the project's default worker agent", res.Run.Harness)
	}
	if got := launcher.gotSpec.AgentConfig; got.Model != "gpt-5.5" || got.Effort != "high" || got.Permissions != "" {
		t.Fatalf("reviewer config = %+v, want worker model/effort and never worker permissions", got)
	}
}

// Restoring a worker restores its selected reviewer. Another reviewer running
// alongside it keeps running when its pane survived, and fails as
// process_exited when it did not, instead of being reported as "switched".
func TestRestoreReviewerKeepsALiveParallelReviewerAndCancelsADeadOne(t *testing.T) {
	for _, tc := range []struct {
		name       string
		handle     string
		wantStatus domain.ReviewRunStatus
	}{
		{"live", "opencode-pane", domain.ReviewRunRunning},
		{"torn down", "", domain.ReviewRunFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &fakeStore{
				reviews: map[domain.ReviewerHarness]domain.Review{
					domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode},
					domain.ReviewerOpenCode:   {ID: "rev-opencode", SessionID: "mer-1", Harness: domain.ReviewerOpenCode, ReviewerHandleID: tc.handle},
				},
				runs: []domain.ReviewRun{
					requestedRun("run-claude", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
					requestedRun("run-opencode", domain.ReviewerOpenCode, domain.ReviewRunRunning, domain.VerdictNone, 2),
				},
			}
			launcher := &fakeLauncher{alive: true, handle: "claude-pane"}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
				t.Fatalf("RestoreReviewer: %v", err)
			}
			var got domain.ReviewRun
			for _, run := range store.runs {
				if run.ID == "run-opencode" {
					got = run
				}
			}
			if got.Status != tc.wantStatus {
				t.Fatalf("opencode run = %+v, want %s", got, tc.wantStatus)
			}
			if tc.wantStatus == domain.ReviewRunFailed && got.FailureReason != domain.ReviewFailureProcessExited {
				t.Fatalf("opencode failure reason = %q, want process_exited", got.FailureReason)
			}
			if strings.Contains(got.Body, "switched") {
				t.Fatalf("opencode run body = %q, must not claim the reviewer was switched", got.Body)
			}
			if tc.handle != "" && launcher.destroyCalls != 0 {
				t.Fatalf("a live parallel reviewer was destroyed: %+v", launcher)
			}
		})
	}
}

// When an agent asks a reviewer other than the selected one, the selected
// reviewer fields keep meaning the session's selected reviewer; the working
// reviewer is reported through ActiveReviewers.
func TestListKeepsTheSelectedReviewerAndListsTheWorkingOneAsActive(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode},
			domain.ReviewerCodex:      {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", ReviewerActivityState: domain.ActivityActive},
		},
		runs: []domain.ReviewRun{
			requestedRun("run-claude", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
			requestedRun("run-codex", domain.ReviewerCodex, domain.ReviewRunRunning, domain.VerdictNone, 2),
		},
	}
	store.runs[1].ReviewID = "rev-codex"
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{alive: true})

	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if got.ReviewerHarness != domain.ReviewerClaudeCode || got.ReviewerHandleID != "" || got.ReviewerSurface.ReviewID != "rev-claude-code" {
		t.Fatalf("selected reviewer = %s/%q/%+v, want the selected claude-code reviewer", got.ReviewerHarness, got.ReviewerHandleID, got.ReviewerSurface)
	}
	if len(got.ActiveReviewers) != 1 || got.ActiveReviewers[0].Harness != domain.ReviewerCodex {
		t.Fatalf("active = %+v, want only codex", got.ActiveReviewers)
	}
}

// A Chat reviewer running alongside the selected one has no pane by design and
// is recovered by RecoverChatReviewers; worker restore must not cancel it.
func TestRestoreReviewerLeavesARunningChatReviewerToChatRecovery(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode},
			domain.ReviewerCodex:      {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat},
		},
		runs: []domain.ReviewRun{
			requestedRun("run-claude", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
			requestedRun("run-codex", domain.ReviewerCodex, domain.ReviewRunRunning, domain.VerdictNone, 2),
		},
	}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{alive: true, handle: "claude-pane"})

	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if got := store.runs[1]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("codex chat run = %+v, want still running", got)
	}
}

func TestTriggerPRURLReviewsOnlyTheNamedPR(t *testing.T) {
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://api/pr/1", HTMLURL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://api/pr/2", HTMLURL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, &fakeLauncher{handle: "pane"})

	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, PRURL: "https://github.com/o/r/pull/2"})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if len(res.CreatedRuns) != 1 || res.CreatedRuns[0].PRURL != "https://api/pr/2" {
		t.Fatalf("created = %+v, want only PR #2", res.CreatedRuns)
	}
	if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, PRURL: "https://github.com/o/r/pull/7"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("untracked PR: err = %v, want ErrNotFound", err)
	}
}

// With no PR tracked, the error names the worker's branch and the exact retry
// command for this worker, so any caller can attach a PR AO has not picked up.
func TestTriggerWithNoTrackedPRPointsAtThePRFlag(t *testing.T) {
	worker := liveWorker()
	worker.Metadata.Branch = "ao/mer-1/fix"
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, fakePRs{}, fakeProjects{}, &fakeLauncher{})
	_, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, BranchPRLookupFoundNone: true})
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "`ao review trigger mer-1 --pr <url>`") || !strings.Contains(err.Error(), `found no open PR from its branch "ao/mer-1/fix"`) {
		t.Fatalf("err = %v, want the branch and the exact --pr retry for a PR AO has not picked up", err)
	}

	// Without a lookup (an automatic pass, or no branch listing) the error
	// does not claim the branch has no open PR.
	_, err = eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent})
	if !errors.Is(err, ErrInvalid) || strings.Contains(err.Error(), "found no open PR") || !strings.Contains(err.Error(), "`ao review trigger mer-1 --pr <url>`") {
		t.Fatalf("err = %v, want the exact --pr retry without a claim about the branch", err)
	}
}

// A session whose only tracked PR is closed gets the same explanation and
// retry command, not just "no open PR head".
func TestTriggerWithOnlyAClosedTrackedPRPointsAtThePRFlag(t *testing.T) {
	worker := liveWorker()
	worker.Metadata.Branch = "ao/mer-1/fix"
	prs := fakePRs{prs: []domain.PullRequest{{URL: "https://github.com/o/r/pull/8", Number: 8, HeadSHA: "abc", Closed: true}}}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, &fakeLauncher{})
	_, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true})
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "not tracking an open PR") || !strings.Contains(err.Error(), "`ao review trigger mer-1 --pr <url>`") {
		t.Fatalf("err = %v, want the no-open-PR explanation with the exact --pr retry", err)
	}
}

// trigger, triggerWithSource and triggerWithSourceAndMode keep the older
// engine tests readable now that TriggerWithOptions is the only entry point.
func trigger(ctx context.Context, e *Engine, workerID domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (TriggerResult, error) {
	return e.TriggerWithOptions(ctx, workerID, TriggerOptions{Harness: harness, Config: config})
}

func triggerWithSource(ctx context.Context, e *Engine, workerID domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, source domain.ReviewTriggerSource) (TriggerResult, error) {
	return e.TriggerWithOptions(ctx, workerID, TriggerOptions{Harness: harness, Config: config, Source: source})
}

func triggerWithSourceAndMode(ctx context.Context, e *Engine, workerID domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, source domain.ReviewTriggerSource, mode domain.ReviewerInterfaceMode) (TriggerResult, error) {
	return e.TriggerWithOptions(ctx, workerID, TriggerOptions{Harness: harness, Config: config, Source: source, InterfaceMode: mode})
}

// A pass-only override reviewer retires once its runs are terminal: the pane
// must not keep showing the temporary agent forever (#6862). The selected
// reviewer stays, and a rerun revives the retired override.
func TestListRetiresAPassOnlyOverrideReviewerAfterItsPassEnds(t *testing.T) {
	ctx := context.Background()
	store := newSQLiteReviewStore(t)
	worker := liveWorker()
	seedReviewWorker(t, store, worker)
	now := time.Unix(1, 0).UTC()
	for _, r := range []domain.Review{
		{ID: "rev-claude-code", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerClaudeCode, InterfaceMode: domain.ReviewerInterfaceTUI, CreatedAt: now, UpdatedAt: now},
		{ID: "rev-codex", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat, CreatedAt: now, UpdatedAt: now},
	} {
		if err := store.UpsertReview(ctx, r); err != nil {
			t.Fatalf("seed review %s: %v", r.ID, err)
		}
	}
	for _, r := range []domain.ReviewRun{
		requestedRun("run-claude", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
		requestedRun("run-codex", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 2),
	} {
		if err := store.InsertReviewRun(ctx, r); err != nil {
			t.Fatalf("seed run %s: %v", r.ID, err)
		}
	}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})

	if _, err := eng.List(ctx, worker.ID); err != nil {
		t.Fatalf("List: %v", err)
	}
	codex, ok, err := store.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerCodex)
	if err != nil || !ok {
		t.Fatalf("codex review row: ok=%v err=%v", ok, err)
	}
	if !codex.IsArchived || codex.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("codex row = archived=%v state=%q, want retired", codex.IsArchived, codex.ReviewerActivityState)
	}
	claude, _, err := store.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerClaudeCode)
	if err != nil {
		t.Fatalf("claude review row: %v", err)
	}
	if claude.IsArchived {
		t.Fatalf("the selected claude-code reviewer must never be retired")
	}

	// A rerun revives the retired override for its new pass.
	eng = newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{handle: "codex-pane"})
	res, err := eng.TriggerWithOptions(ctx, worker.ID, TriggerOptions{Harness: domain.ReviewerCodex, Rerun: true})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if !res.Created || res.ReviewerSurface.Harness != domain.ReviewerCodex || res.ReviewerSurface.ReviewID != codex.ID {
		t.Fatalf("result = %+v, want a revived codex reviewer surface", res)
	}
	revived, _, err := store.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerCodex)
	if err != nil {
		t.Fatalf("revived codex review row: %v", err)
	}
	if revived.IsArchived {
		t.Fatalf("a rerun must revive the retired override, still archived")
	}
}

// Retiring an override reviewer also destroys its live idle pane: an archived
// row with a living reviewer process behind it is a zombie, and the retired
// reviewer must not stay listed as active in the same response.
func TestListDestroysThePaneOfARetiredOverrideReviewer(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
			domain.ReviewerCodex:      {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", ReviewerActivityState: domain.ActivityActive},
		},
		runs: []domain.ReviewRun{
			requestedRun("run-claude", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1),
			requestedRun("run-codex", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 2),
		},
	}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if launcher.destroyCalls != 1 || launcher.destroyedHandle != "codex-pane" {
		t.Fatalf("launcher = %+v, want exactly the codex pane destroyed", launcher)
	}
	for _, surface := range got.ActiveReviewers {
		if surface.Harness == domain.ReviewerCodex {
			t.Fatalf("retired codex reviewer still listed active: %+v", got.ActiveReviewers)
		}
	}
}

func TestListRetriesOverrideRetirementAfterDestroyFails(t *testing.T) {
	ctx := context.Background()
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {
		t.Run(string(mode), func(t *testing.T) {
			row := domain.Review{ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex,
				InterfaceMode: mode, ReviewerHandleID: "codex-pane", ReviewerLaunchID: "launch-1",
				ControllerGeneration: "generation-1", ReviewerActivityState: domain.ActivityIdle}
			if mode == domain.ReviewerInterfaceChat {
				row.ReviewerHandleID = ""
			}
			store := &fakeStore{reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: row},
				runs: []domain.ReviewRun{requestedRun("run-codex", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 2)}}
			stopErr := errors.New("shutdown failed")
			launcher := &fakeLauncher{destroyErr: stopErr, destroyErrCall: 1}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			if _, err := eng.List(ctx, "mer-1"); !errors.Is(err, stopErr) {
				t.Fatalf("List error = %v, want shutdown failure", err)
			}
			if got := store.reviews[domain.ReviewerCodex]; got.IsArchived || got.ReviewerHandleID != row.ReviewerHandleID || got.ReviewerLaunchID != row.ReviewerLaunchID || got.ControllerGeneration != row.ControllerGeneration || got.ReviewerActivityState != row.ReviewerActivityState {
				t.Fatalf("failed shutdown changed the tracked reviewer: %+v", got)
			}
			got, err := eng.List(ctx, "mer-1")
			if err != nil {
				t.Fatalf("retry List: %v", err)
			}
			if launcher.destroyCalls != 2 || launcher.destroyedHandle != reviewerProbeHandle(row) {
				t.Fatalf("shutdown was not retried on the original handle: %+v", launcher)
			}
			if retired := store.reviews[domain.ReviewerCodex]; !retired.IsArchived || retired.ReviewerHandleID != "" || retired.ReviewerLaunchID != "" || retired.ControllerGeneration != "" || retired.ReviewerActivityState != domain.ActivityExited {
				t.Fatalf("successful retry did not retire reviewer: %+v", retired)
			}
			if got.ReviewerSurface.ReviewID != "" || len(got.ActiveReviewers) != 0 {
				t.Fatalf("retired fallback reviewer is still visible: %+v", got)
			}
			if _, err := eng.List(ctx, "mer-1"); err != nil || launcher.destroyCalls != 2 {
				t.Fatalf("retired reviewer was destroyed again: calls=%d err=%v", launcher.destroyCalls, err)
			}
		})
	}
}

func TestListKeepsOverridesWithActivePasses(t *testing.T) {
	for _, status := range domain.ActiveReviewRunStatuses {
		t.Run(string(status), func(t *testing.T) {
			store := &fakeStore{reviews: map[domain.ReviewerHarness]domain.Review{
				domain.ReviewerCodex: {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
			}, runs: []domain.ReviewRun{requestedRun("run-codex", domain.ReviewerCodex, status, domain.VerdictNone, 2)}}
			launcher := &fakeLauncher{alive: true}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			eng.runs.awaitBoot = true
			eng.runs.startedAt = time.Unix(3, 0)
			got, err := eng.List(context.Background(), "mer-1")
			if err != nil {
				t.Fatalf("List: %v", err)
			}
			if launcher.destroyCalls != 0 || store.reviews[domain.ReviewerCodex].IsArchived {
				t.Fatal("an override with an active pass was retired")
			}
			if len(got.ActiveReviewers) != 1 || got.ActiveReviewers[0].ReviewID != "rev-codex" {
				t.Fatalf("active override is not visible: %+v", got.ActiveReviewers)
			}
		})
	}
}

func TestTriggerRetiredOverrideStartsActive(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {
		t.Run(string(mode), func(t *testing.T) {
			store := &fakeStore{reviews: map[domain.ReviewerHarness]domain.Review{
				domain.ReviewerCodex: {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: mode, IsArchived: true, ReviewerActivityState: domain.ActivityExited},
			}, runs: []domain.ReviewRun{requestedRun("run-old", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 1)}}
			launcher := &fakeLauncher{interfaceMode: mode, handle: "codex-pane"}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			got, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Harness: domain.ReviewerCodex, Rerun: true, InterfaceMode: mode})
			if err != nil {
				t.Fatalf("TriggerWithOptions: %v", err)
			}
			row := store.reviews[domain.ReviewerCodex]
			if !got.Created || !launcher.spawned || row.IsArchived || row.ReviewerActivityState != domain.ActivityActive {
				t.Fatalf("revived reviewer = %+v, created=%v spawned=%v; want an active new pass", row, got.Created, launcher.spawned)
			}
		})
	}
}

func TestSwitchToRetiredReviewerRestoresItsPane(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {
		for _, previous := range []domain.ReviewerHarness{domain.ReviewerClaudeCode, domain.ReviewerCodex} {
			t.Run(string(mode)+"/"+string(previous), func(t *testing.T) {
				store := &fakeStore{reviews: map[domain.ReviewerHarness]domain.Review{
					domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "claude-pane"},
					domain.ReviewerCodex:      {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: mode, IsArchived: true, ReviewerActivityState: domain.ActivityExited},
				}, runs: []domain.ReviewRun{requestedRun("run-old", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 1)}}
				launcher := &fakeLauncher{interfaceMode: mode, handle: "codex-pane"}
				worker := liveWorker()
				worker.ReviewerHarness = previous
				eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

				got, err := eng.SwitchReviewer(context.Background(), worker.ID, domain.ReviewerCodex, domain.AgentConfig{})
				if err != nil {
					t.Fatalf("SwitchReviewer: %v", err)
				}
				row := store.reviews[domain.ReviewerCodex]
				if !launcher.restored || row.IsArchived || row.ReviewerHandleID != "codex-pane" || row.ReviewerActivityState == domain.ActivityExited {
					t.Fatalf("selected reviewer = %+v, restored=%v; want a restored pane", row, launcher.restored)
				}
				if got.ReviewerSurface.ReviewID != row.ID || got.ReviewerSurface.Harness != domain.ReviewerCodex {
					t.Fatalf("selected surface = %+v, want Codex", got.ReviewerSurface)
				}
				if len(store.runs) != 1 {
					t.Fatal("selecting a retired reviewer started a new review pass")
				}
			})
		}
	}
}

func TestSwitchRetiredReviewerRespectsNativeSessionReset(t *testing.T) {
	for _, model := range []string{"model-A", "model-B"} {
		t.Run(model, func(t *testing.T) {
			row := domain.Review{ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceTUI, IsArchived: true, ReviewerActivityState: domain.ActivityExited, AgentSessionID: "old-session"}
			store := &fakeStore{review: &row, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: row}, runs: []domain.ReviewRun{requestedRun("run-old", domain.ReviewerCodex, domain.ReviewRunFailed, domain.VerdictNone, 1)}}
			launcher := &fakeLauncher{handle: "codex-pane"}
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerCodex
			worker.ReviewerConfig = domain.AgentConfig{Model: "model-A"}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			if _, err := eng.SwitchReviewer(context.Background(), worker.ID, domain.ReviewerCodex, domain.AgentConfig{Model: model}); err != nil {
				t.Fatalf("SwitchReviewer: %v", err)
			}
			wantSession := "old-session"
			if model != worker.ReviewerConfig.Model {
				wantSession = ""
			}
			if !launcher.restored || launcher.gotSpec.AgentSessionID != wantSession || store.review.AgentSessionID != wantSession {
				t.Fatalf("restored=%v launch session=%q stored session=%q, want %q", launcher.restored, launcher.gotSpec.AgentSessionID, store.review.AgentSessionID, wantSession)
			}
		})
	}
}

func TestListRetiredFallbackReportsSelectedHarness(t *testing.T) {
	for _, status := range []domain.ReviewRunStatus{domain.ReviewRunCompleted, domain.ReviewRunFailed} {
		t.Run(string(status), func(t *testing.T) {
			row := domain.Review{ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"}
			store := &fakeStore{review: &row, runs: []domain.ReviewRun{requestedRun("run-old", domain.ReviewerCodex, status, domain.VerdictNone, 1)}}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{alive: true})

			for poll := 1; poll <= 2; poll++ {
				got, err := eng.List(context.Background(), "mer-1")
				if err != nil {
					t.Fatalf("List poll %d: %v", poll, err)
				}
				if got.ReviewerHarness != domain.ReviewerClaudeCode || got.ReviewerSurface.ReviewID != "" || len(got.ActiveReviewers) != 0 {
					t.Fatalf("List poll %d = %+v, want configured Claude without a retired surface", poll, got)
				}
			}
		})
	}
}

const focusText = "Only the recovery and permission logic.\nCheck restart behavior."

func twoRepoPRs() fakePRs {
	return fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/app/pull/7", Number: 7, HeadSHA: "sha-app"},
		{URL: "https://github.com/o/cloud/pull/7", Number: 7, HeadSHA: "sha-cloud"},
	}}
}

// One request for one of two PRs with the same number must reach the native
// Chat reviewer, and its receipt, with exactly the model and focus asked for.
func TestTriggerFocusReachesChatReviewerForOnePROnly(t *testing.T) {
	ctx := context.Background()
	store := newSQLiteReviewStore(t)
	worker := liveWorker()
	seedReviewWorker(t, store, worker)
	var started ReviewerChatStart
	launcher := NewLauncher(singleReviewerResolver{reviewer: chatReviewAdapter{}}, &fakeRuntime{}, t.TempDir(),
		WithReviewerChat(sqliteReviewChatController{store: store, started: &started}))
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, twoRepoPRs(), fakeProjects{}, launcher)

	res, err := eng.TriggerWithOptions(ctx, worker.ID, TriggerOptions{
		Harness: domain.ReviewerCodex, Config: domain.AgentConfig{Model: "gpt-6.3-astra", Effort: "high"},
		Source: domain.ReviewTriggerAgent, PRURL: "https://github.com/o/cloud/pull/7", Instructions: focusText,
	})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if len(res.CreatedRuns) != 1 {
		t.Fatalf("created = %+v, want one pass", res.CreatedRuns)
	}
	run := res.CreatedRuns[0]
	if run.PRURL != "https://github.com/o/cloud/pull/7" || run.ReviewerModel != "gpt-6.3-astra" || run.ReviewerEffort != "high" || run.Instructions != focusText {
		t.Fatalf("receipt = %+v", run)
	}
	if started.Model != "gpt-6.3-astra" || started.Effort != "high" {
		t.Fatalf("native run model = %q, effort = %q", started.Model, started.Effort)
	}
	path := strings.TrimSuffix(strings.TrimPrefix(started.Prompt, reviewerTaskMessagePrefix), "`.")
	task, err := os.ReadFile(filepath.FromSlash(path))
	if err != nil {
		t.Fatalf("read the task the reviewer was given: %v", err)
	}
	for _, want := range []string{
		"Focus for run " + run.ID + " (https://github.com/o/cloud/pull/7)",
		"> Only the recovery and permission logic.\n> Check restart behavior.",
		"A clear conclusion", `"Not verified"`, "No reviewer rules are configured for this pass",
	} {
		if !strings.Contains(string(task), want) {
			t.Errorf("task lacks %q", want)
		}
	}
	if strings.Contains(string(task), "o/app/pull/7") || strings.Contains(started.SystemPrompt, "recovery and permission") {
		t.Fatal("the focus or the other PR leaked outside this pass's task")
	}
}

func TestTriggerFocusEndsWithItsPass(t *testing.T) {
	store := &fakeStore{
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerClaudeCode: {ID: "rev-claude-code", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "pane", AgentSessionID: "native"},
		},
		runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerClaudeCode, domain.ReviewRunCompleted, domain.VerdictApproved, 1)},
	}
	store.runs[0].Instructions = focusText
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha2"), fakeProjects{}, launcher)

	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAuto})
	if err != nil {
		t.Fatalf("TriggerWithOptions: %v", err)
	}
	if len(res.CreatedRuns) != 1 || res.CreatedRuns[0].Instructions != "" {
		t.Fatalf("created = %+v, want a pass without the earlier focus", res.CreatedRuns)
	}
	prompt, _ := reviewTexts(launcher.gotSpec)
	if strings.Contains(prompt, "recovery and permission") || !strings.Contains(prompt, "Focus from earlier review tasks does not apply.") {
		t.Fatalf("prompt must end the earlier focus: %q", prompt)
	}
}

func TestMergeReviewerAgentConfigKeepsOneModelChoice(t *testing.T) {
	base := domain.AgentConfig{Model: "smart", Mode: "high", Effort: "low"}
	for override, want := range map[domain.AgentConfig]domain.AgentConfig{
		{Mode: "rush"}:   {Mode: "rush", Effort: "low"},
		{Model: "rush"}:  {Model: "rush", Effort: "low"},
		{Effort: "high"}: {Model: "smart", Mode: "high", Effort: "high"},
	} {
		if got := mergeReviewerAgentConfig(base, override); got != want {
			t.Errorf("merge %+v = %+v, want %+v", override, got, want)
		}
	}
}

func TestTriggerNamedAmpChoiceReplacesTheSavedOne(t *testing.T) {
	for name, tc := range map[string]struct{ saved, named, want domain.AgentConfig }{
		"mode over saved model": {domain.AgentConfig{Model: "high"}, domain.AgentConfig{Mode: "low"}, domain.AgentConfig{Mode: "low"}},
		"model over saved mode": {domain.AgentConfig{Mode: "high"}, domain.AgentConfig{Model: "low"}, domain.AgentConfig{Model: "low"}},
	} {
		t.Run(name, func(t *testing.T) {
			worker := liveWorker()
			worker.ReviewerHarness, worker.ReviewerConfig = domain.ReviewerAmp, tc.saved
			launcher := &fakeLauncher{}
			eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			var asked ConfigRequest
			eng.resolve = func(_ context.Context, req ConfigRequest) (domain.AgentConfig, error) {
				asked = req
				return req.Config, nil
			}
			res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Config: tc.named})
			if err != nil {
				t.Fatal(err)
			}
			if asked.Config != tc.want || asked.Named != tc.named || launcher.gotSpec.AgentConfig != tc.want || len(res.CreatedRuns) != 1 || res.CreatedRuns[0].ReviewerModel != "low" {
				t.Fatalf("checked %+v, launched %+v, recorded %+v; want %+v", asked, launcher.gotSpec.AgentConfig, res.CreatedRuns, tc.want)
			}
		})
	}
}

func TestSavedFoldedReviewerLaunchesOnTheListedID(t *testing.T) {
	saved, listed := domain.AgentConfig{Model: "gpt-5.5-xhigh"}, domain.AgentConfig{Model: "gpt-5.5-extra-high", Effort: "xhigh"}
	for name, tc := range map[string]struct {
		harness domain.ReviewerHarness
		err     error
		want    domain.AgentConfig
	}{
		"mapped":              {domain.ReviewerCursor, nil, listed},
		"cannot be mapped":    {domain.ReviewerCursor, errors.New("no catalog"), saved},
		"agent without folds": {domain.ReviewerCodex, nil, saved},
	} {
		t.Run(name, func(t *testing.T) {
			worker := liveWorker()
			worker.ReviewerHarness, worker.ReviewerConfig = tc.harness, saved
			store, launcher := &fakeStore{}, &fakeLauncher{}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			eng.resolve = func(context.Context, ConfigRequest) (domain.AgentConfig, error) { return listed, tc.err }
			if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{}); err != nil {
				t.Fatal(err)
			}
			if launcher.gotSpec.AgentConfig != tc.want {
				t.Fatalf("triggered on %+v, want %+v", launcher.gotSpec.AgentConfig, tc.want)
			}
			launcher.alive, launcher.gotSpec = false, LaunchSpec{}
			if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
				t.Fatal(err)
			}
			if launcher.gotSpec.AgentConfig != tc.want {
				t.Fatalf("restored on %+v, want %+v", launcher.gotSpec.AgentConfig, tc.want)
			}
		})
	}
}

func TestTriggerNamedChoicesFailBeforeStarting(t *testing.T) {
	running := requestedRun("run-1", domain.ReviewerCodex, domain.ReviewRunRunning, domain.VerdictNone, 1)
	running.PRURL, running.TargetSHA = "https://github.com/o/app/pull/7", "sha-app"
	running.LaunchID, running.ReviewerModel = "launch-1", "gpt-6-sol"
	cloudPR := "https://github.com/o/cloud/pull/7"
	errPreflight := errors.New("not signed in")
	for name, tc := range map[string]struct {
		opts    TriggerOptions
		runs    []domain.ReviewRun
		resolve error
		broken  error
		other   domain.ReviewerHarness
		want    error
	}{
		"focus with a reviewer that cannot start": {
			opts: TriggerOptions{PRURL: cloudPR, Instructions: "restart"}, broken: errPreflight, want: errPreflight,
		},
		"model the agent lacks": {
			opts:    TriggerOptions{Harness: domain.ReviewerCodex, Config: domain.AgentConfig{Model: "gone"}, PRURL: cloudPR},
			resolve: errors.New("model gone is unavailable"), want: ErrInvalid,
		},
		"another installed version": {
			opts:  TriggerOptions{Harness: domain.ReviewerOpenCode, PRURL: cloudPR},
			other: domain.ReviewerOpenCodeV2, want: ErrInvalid,
		},
		"reviewer busy on another model": {
			opts: TriggerOptions{Harness: domain.ReviewerCodex, Config: domain.AgentConfig{Model: "gpt-6.3-astra"}, PRURL: cloudPR},
			runs: []domain.ReviewRun{running}, want: ErrReviewAlreadyRunning,
		},
		"focus on a running review": {
			opts: TriggerOptions{Harness: domain.ReviewerCodex, PRURL: running.PRURL, Rerun: true, Instructions: "restart"},
			runs: []domain.ReviewRun{running}, want: ErrReviewAlreadyRunning,
		},
		"focus on a reviewed head": {
			opts: TriggerOptions{PRURL: requestedPRURL, Instructions: "restart"},
			runs: []domain.ReviewRun{requestedRun("run-1", domain.ReviewerCodex, domain.ReviewRunCompleted, domain.VerdictApproved, 1)}, want: ErrHeadAlreadyReviewed,
		},
		"focus too long":            {opts: TriggerOptions{Instructions: strings.Repeat("é", domain.MaxReviewInstructions+1)}, want: ErrInvalid},
		"focus on automatic review": {opts: TriggerOptions{Source: domain.ReviewTriggerAuto, Instructions: "restart"}, want: ErrInvalid},
	} {
		t.Run(name, func(t *testing.T) {
			store := &fakeStore{runs: tc.runs, reviews: map[domain.ReviewerHarness]domain.Review{
				domain.ReviewerCodex: {ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "pane", ReviewerLaunchID: "launch-1"},
			}}
			launcher := &fakeLauncher{alive: true, preflightErr: tc.broken}
			prs := twoRepoPRs()
			prs.prs = append(prs.prs, prAt("sha1").prs...)
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
			eng.resolve = func(_ context.Context, req ConfigRequest) (domain.AgentConfig, error) { return req.Config, tc.resolve }
			eng.installed = func(_ context.Context, h domain.ReviewerHarness, _ bool) domain.ReviewerHarness {
				if tc.other != "" {
					return tc.other
				}
				return h
			}
			if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", tc.opts); !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if launcher.spawnCount != 0 || launcher.notified || launcher.destroyed || len(store.runs) != len(tc.runs) {
				t.Fatalf("a refused request must change nothing: launcher=%+v runs=%+v", launcher, store.runs)
			}
		})
	}
}
