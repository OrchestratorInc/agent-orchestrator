package autoreview

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
)

type fakeStore struct {
	session domain.SessionRecord
	project domain.ProjectRecord
	prs     []domain.PullRequest
	runs    []domain.ReviewRun
	getErr  error
	missing bool
}

func (f *fakeStore) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	if f.getErr != nil {
		return domain.SessionRecord{}, false, f.getErr
	}
	if f.missing {
		return domain.SessionRecord{}, false, nil
	}
	return f.session, true, nil
}
func (f *fakeStore) ListLiveSessions(context.Context) ([]domain.SessionRecord, error) {
	if f.missing {
		return nil, nil
	}
	return []domain.SessionRecord{f.session}, nil
}
func (f *fakeStore) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return f.project, f.project.ID != "", nil
}
func (f *fakeStore) ListPRsBySession(context.Context, domain.SessionID) ([]domain.PullRequest, error) {
	return f.prs, nil
}
func (f *fakeStore) ListReviewRunsBySession(context.Context, domain.SessionID) ([]domain.ReviewRun, error) {
	return f.runs, nil
}

type fakeTrigger struct {
	calls   int
	harness domain.ReviewerHarness
	result  reviewcore.TriggerResult
	err     error
}

func (f *fakeTrigger) TriggerAuto(_ context.Context, _ domain.SessionID, harness domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	f.calls++
	f.harness = harness
	if f.err != nil {
		return reviewcore.TriggerResult{}, f.err
	}
	if f.result.Reviews != nil || f.result.Runs != nil || f.result.SkipReason != "" {
		return f.result, nil
	}
	return reviewcore.TriggerResult{Created: true}, nil
}

func TestEvaluateSessionEligibility(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name       string
		mutate     func(*fakeStore)
		want       bool
		wantReason string
	}{
		{name: "eligible", want: true},
		{name: "disabled", mutate: func(f *fakeStore) { f.session.AutoReviewEnabled = false }},
		{name: "non-worker", mutate: func(f *fakeStore) { f.session.Kind = domain.KindOrchestrator }},
		{name: "active", mutate: func(f *fakeStore) { f.session.Activity.State = domain.ActivityActive }},
		{name: "idle less than threshold", mutate: func(f *fakeStore) { f.session.Activity.LastActivityAt = now.Add(-59 * time.Second) }},
		{name: "waiting input", mutate: func(f *fakeStore) { f.session.Activity.State = domain.ActivityWaitingInput }},
		{name: "blocked", mutate: func(f *fakeStore) { f.session.Activity.State = domain.ActivityBlocked }},
		{name: "terminated", mutate: func(f *fakeStore) { f.session.IsTerminated = true }},
		{name: "draft", wantReason: "draft_pr", mutate: func(f *fakeStore) { f.prs[0].Draft = true }},
		{name: "draft failed current head does not retry", wantReason: "draft_pr", mutate: func(f *fakeStore) {
			f.prs[0].Draft = true
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now}}
		}},
		{name: "closed", mutate: func(f *fakeStore) { f.prs[0].Closed = true }},
		{name: "merged", mutate: func(f *fakeStore) { f.prs[0].Merged = true }},
		{name: "missing head", mutate: func(f *fakeStore) { f.prs[0].HeadSHA = "" }},
		{name: "no PR", mutate: func(f *fakeStore) { f.prs = nil }},
		{name: "approved current head", mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, CreatedAt: now}}
		}},
		{name: "changes requested current head", mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now}}
		}},
		{name: "new head after changes requested", want: true, mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "old", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now}}
		}},
		{name: "failed current head retries under limit", want: true, mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now},
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now.Add(time.Second)},
			}
		}},
		{name: "failed current head stops after three auto retries", mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now},
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now.Add(time.Second)},
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now.Add(2 * time.Second)},
			}
		}},
		{name: "manual failures do not spend the auto retry budget", want: true, mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerManual, CreatedAt: now},
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerManual, CreatedAt: now.Add(time.Second)},
				{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerManual, CreatedAt: now.Add(2 * time.Second)},
			}
		}},
		{name: "cancelled current head waits for new commit", mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunCancelled, CreatedAt: now}}
		}},
		{name: "new head after cancelled review", want: true, mutate: func(f *fakeStore) {
			f.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "old", Status: domain.ReviewRunCancelled, CreatedAt: now}}
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := &fakeStore{
				session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.AgentHarness("codex"), AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
				project: domain.ProjectRecord{ID: "p1"},
				prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
			}
			if tt.mutate != nil {
				tt.mutate(store)
			}
			trigger := &fakeTrigger{}
			result, err := New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "s1")
			if err != nil {
				t.Fatal(err)
			}
			if result.Triggered != tt.want || (trigger.calls == 1) != tt.want {
				t.Fatalf("triggered=%v calls=%d, want %v (reason=%s)", result.Triggered, trigger.calls, tt.want, result.Reason)
			}
			if tt.wantReason != "" && result.Reason != tt.wantReason {
				t.Fatalf("reason=%q, want %q", result.Reason, tt.wantReason)
			}
			if tt.want && trigger.harness != domain.ReviewerCodex {
				t.Fatalf("harness=%q, want codex", trigger.harness)
			}
		})
	}
}

func TestEvaluateSessionDraftReadinessTransitions(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1", Draft: true}},
	}
	trigger := &fakeTrigger{}
	coordinator := New(store, trigger, Config{Clock: func() time.Time { return now }})
	for _, sha := range []string{"sha1", "sha2", "sha3"} {
		store.prs[0].HeadSHA = sha
		result, err := coordinator.EvaluateSession(context.Background(), "s1")
		if err != nil || result.Triggered || result.Reason != "draft_pr" || trigger.calls != 0 {
			t.Fatalf("draft %s: result=%+v calls=%d err=%v", sha, result, trigger.calls, err)
		}
	}
	store.prs[0].Draft = false
	result, err := coordinator.EvaluateSession(context.Background(), "s1")
	if err != nil || !result.Triggered || trigger.calls != 1 {
		t.Fatalf("ready same SHA: result=%+v calls=%d err=%v", result, trigger.calls, err)
	}
	store.runs = []domain.ReviewRun{{PRURL: "pr1", TargetSHA: "sha3", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}}
	result, err = coordinator.EvaluateSession(context.Background(), "s1")
	if err != nil || result.Triggered || result.Reason != "already_approved" || trigger.calls != 1 {
		t.Fatalf("repeated evaluation: result=%+v calls=%d err=%v", result, trigger.calls, err)
	}
	store.prs[0].Draft = true
	for _, sha := range []string{"sha3", "sha4"} {
		store.prs[0].HeadSHA = sha
		result, err = coordinator.EvaluateSession(context.Background(), "s1")
		if err != nil || result.Triggered || result.Reason != "draft_pr" || trigger.calls != 1 {
			t.Fatalf("draft again %s: result=%+v calls=%d err=%v", sha, result, trigger.calls, err)
		}
	}
}

func TestExistingHeadReasonCapsFailedAutoRetriesPerHead(t *testing.T) {
	prURL := "pr1"
	tests := []struct {
		name string
		runs []domain.ReviewRun
		want string
	}{
		{
			name: "two failed auto runs do not block",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: "",
		},
		{
			name: "three failed auto runs hit the retry limit",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: "failed_same_sha_retry_limit",
		},
		{
			name: "other sha does not count",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "old", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "old", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "old", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: "",
		},
		{
			name: "manual failures do not count",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
			},
			want: "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := existingHeadReason(tt.runs, prURL, "sha1"); got != tt.want {
				t.Fatalf("existingHeadReason() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestEvaluateSessionRoutesSoleRunningReviewThroughEngine(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name    string
		draft   bool
		sha     string
		harness domain.ReviewerHarness
		calls   int
		reason  string
	}{
		{name: "ready current head", sha: "sha1", harness: domain.ReviewerClaudeCode, calls: 1, reason: "review_running"},
		{name: "draft current head", draft: true, sha: "sha1", harness: domain.ReviewerClaudeCode, calls: 1, reason: "review_running"},
		{name: "draft older head", draft: true, sha: "old", harness: domain.ReviewerClaudeCode, calls: 1, reason: "review_running"},
		{name: "draft legacy harness older head", draft: true, sha: "old", calls: 1, reason: "review_running"},
		{name: "draft other harness", draft: true, sha: "old", harness: domain.ReviewerOpenCode, reason: "draft_pr"},
	}
	for _, tt := range tests {
		for _, status := range domain.ActiveReviewRunStatuses {
			t.Run(tt.name+"/"+string(status), func(t *testing.T) {
				running := domain.ReviewRun{PRURL: "pr1", TargetSHA: tt.sha, Harness: tt.harness, Status: status, CreatedAt: now}
				store := &fakeStore{
					session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
					project: domain.ProjectRecord{ID: "p1"},
					prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1", Draft: tt.draft}},
					runs:    []domain.ReviewRun{running},
				}
				trigger := &fakeTrigger{result: reviewcore.TriggerResult{
					Reviews: reviewcore.PlanAuto(store.prs, store.runs),
					Runs:    []domain.ReviewRun{running},
				}}
				result, err := New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "s1")
				if err != nil {
					t.Fatal(err)
				}
				if trigger.calls != tt.calls || result.Triggered || result.Reason != tt.reason {
					t.Fatalf("result=%+v calls=%d, want %d calls and %s", result, trigger.calls, tt.calls, tt.reason)
				}
			})
		}
	}
}

func TestEvaluateSessionReportsCancelledAfterStaleRunningReconciliation(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name   string
		draft  bool
		sha    string
		reason string
	}{
		{name: "ready current head", sha: "sha1", reason: "cancelled_same_sha"},
		{name: "draft current head", draft: true, sha: "sha1", reason: "cancelled_same_sha"},
		{name: "draft older head", draft: true, sha: "old", reason: "planner_up_to_date"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := &fakeStore{
				session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
				project: domain.ProjectRecord{ID: "p1"},
				prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1", Draft: tt.draft}},
				runs:    []domain.ReviewRun{{PRURL: "pr1", TargetSHA: tt.sha, Harness: domain.ReviewerClaudeCode, Status: domain.ReviewRunRunning}},
			}
			cancelled := store.runs[0]
			cancelled.Status = domain.ReviewRunCancelled
			trigger := &fakeTrigger{result: reviewcore.TriggerResult{
				Reviews: reviewcore.PlanAuto(store.prs, []domain.ReviewRun{cancelled}),
				Runs:    []domain.ReviewRun{cancelled},
			}}
			result, err := New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "s1")
			if err != nil {
				t.Fatal(err)
			}
			if trigger.calls != 1 || result.Triggered || result.Reason != tt.reason {
				t.Fatalf("result=%+v calls=%d, want reconciled %s", result, trigger.calls, tt.reason)
			}
		})
	}
}

func TestEvaluateSessionReviewerHarnessPrecedence(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name     string
		session  domain.ReviewerHarness
		project  domain.ReviewerHarness
		worker   domain.AgentHarness
		expected domain.ReviewerHarness
	}{
		{name: "session wins", session: domain.ReviewerOpenCode, project: domain.ReviewerClaudeCode, worker: domain.AgentHarness("codex"), expected: domain.ReviewerOpenCode},
		{name: "project fallback", project: domain.ReviewerOpenCode, worker: domain.AgentHarness("codex"), expected: domain.ReviewerOpenCode},
		{name: "safe worker inheritance", worker: domain.HarnessCodex, expected: domain.ReviewerCodex},
		{name: "known reviewer outside safe inheritance set", worker: domain.HarnessKimi, expected: domain.ReviewerClaudeCode},
		{name: "non-reviewer worker fallback", worker: domain.HarnessAider, expected: domain.ReviewerClaudeCode},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := &fakeStore{
				session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: tt.worker, ReviewerHarness: tt.session, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
				project: domain.ProjectRecord{ID: "p1"},
				prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
			}
			if tt.project != "" {
				store.project.Config.Reviewers = []domain.ReviewerConfig{{Harness: tt.project}}
			}
			trigger := &fakeTrigger{}
			result, err := New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "s1")
			if err != nil || !result.Triggered {
				t.Fatalf("result=%+v err=%v", result, err)
			}
			if trigger.harness != tt.expected {
				t.Fatalf("harness=%q, want %q", trigger.harness, tt.expected)
			}
		})
	}
}

type notifyingTrigger struct {
	called chan domain.SessionID
}

func (f *notifyingTrigger) TriggerAuto(_ context.Context, id domain.SessionID, _ domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	f.called <- id
	return reviewcore.TriggerResult{Created: true}, nil
}

func TestCoordinatorPeriodicallyEvaluatesPersistedFacts(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
	}
	trigger := &notifyingTrigger{called: make(chan domain.SessionID, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	done := New(store, trigger, Config{Clock: func() time.Time { return now }, SweepInterval: time.Millisecond}).Start(ctx)

	select {
	case id := <-trigger.called:
		if id != "s1" {
			t.Fatalf("triggered session = %q, want s1", id)
		}
	case <-time.After(time.Second):
		t.Fatal("periodic coordinator sweep did not evaluate persisted facts")
	}

	cancel()
	<-done
}

func TestRepeatedTriggerFailuresPauseAutomaticReview(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{
			ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoReviewEnabled: true,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Hour)},
		},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}, {URL: "pr2", Number: 2, HeadSHA: "sha3"}},
	}
	trigger := &fakeTrigger{err: errors.New("reviewer workspace setup failed")}
	coord := New(store, trigger, Config{Clock: func() time.Time { return now }, IdleThreshold: time.Minute})
	sweep := func() Result {
		now = now.Add(DefaultSweepInterval)
		res, _ := coord.EvaluateSession(context.Background(), "s1")
		return res
	}
	for i := 0; i < triggerFailureLimit+2; i++ {
		sweep()
	}
	if trigger.calls != triggerFailureLimit {
		t.Fatalf("trigger calls = %d, want %d before the pause stops retries", trigger.calls, triggerFailureLimit)
	}
	d, ok, err := coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "trigger_paused" || !d.IsError || !strings.Contains(d.Reason, "reviewer workspace setup failed") {
		t.Fatalf("decision = (%+v, %v, %v), want trigger_paused naming the failure", d, ok, err)
	}
	// A worker that goes busy and idle again does not earn new retries.
	store.session.Activity.LastActivityAt = now
	now = now.Add(time.Minute)
	now = now.Add(DefaultSweepInterval)
	if d, _, _ := coord.InspectSession(context.Background(), "s1"); d.Code != "trigger_paused" {
		t.Fatalf("inspected decision after activity = %+v, want the pause still shown", d)
	}
	if res := sweep(); res.Reason != "trigger_paused" || trigger.calls != triggerFailureLimit {
		t.Fatalf("after activity: result %+v, calls %d, want still paused", res, trigger.calls)
	}
	// Neither does the store listing the same heads in another order.
	store.prs = []domain.PullRequest{store.prs[1], store.prs[0]}
	if res := sweep(); res.Reason != "trigger_paused" || trigger.calls != triggerFailureLimit {
		t.Fatalf("after reordering: result %+v, calls %d, want still paused", res, trigger.calls)
	}
	// After the cooldown one probe runs; failing, it pauses again at once.
	now = now.Add(triggerPauseCooldown)
	if d, _, _ := coord.InspectSession(context.Background(), "s1"); d.Code == "trigger_paused" {
		t.Fatalf("decision after the cooldown = %+v, want the pause no longer shown", d)
	}
	sweep()
	if res := sweep(); res.Reason != "trigger_paused" || trigger.calls != triggerFailureLimit+1 {
		t.Fatalf("after cooldown: result %+v, calls %d, want one probe then paused", res, trigger.calls)
	}
	// Changing the model the reviewer inherits from the worker allows a fresh try.
	store.project.Config.Worker = domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Model: "gpt-5.5"}}
	if d, _, _ := coord.InspectSession(context.Background(), "s1"); d.Code == "trigger_paused" {
		t.Fatalf("decision after inherited model change = %+v, want the pause no longer shown", d)
	}
	if sweep(); trigger.calls != triggerFailureLimit+2 {
		t.Fatalf("after inherited model change: calls %d, want a fresh attempt", trigger.calls)
	}
	// Changing the reviewer's permissions allows a fresh try.
	sweep()
	sweep()
	calls := trigger.calls
	store.session.ReviewerConfig.Permissions = domain.PermissionModeDefault
	if res := sweep(); res.Reason == "trigger_paused" || trigger.calls != calls+1 {
		t.Fatalf("after permissions change: result %+v, calls %d, want a fresh attempt", res, trigger.calls)
	}
	// Turning automatic review off ends the pause, even between sweeps.
	sweep()
	sweep()
	calls = trigger.calls
	if res := sweep(); res.Reason != "trigger_paused" || trigger.calls != calls {
		t.Fatalf("before toggle: result %+v, calls %d, want paused", res, trigger.calls)
	}
	coord.ResetTriggerFailures("s1")
	if d, _, _ := coord.InspectSession(context.Background(), "s1"); d.Code == "trigger_paused" {
		t.Fatalf("decision after toggle = %+v, want the pause cleared", d)
	}
	if sweep(); trigger.calls != calls+1 {
		t.Fatalf("after toggle: calls %d, want a fresh attempt", trigger.calls)
	}
	// A new head gets a fresh streak, and a success clears it.
	store.prs = []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha2"}}
	trigger.err = nil
	if res := sweep(); !res.Triggered {
		t.Fatalf("new head result = %+v, want triggered", res)
	}
}

func TestEngineSkipKeepsTheTriggerFailureStreak(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{
			ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoReviewEnabled: true,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Hour)},
		},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
	}
	failure := errors.New("reviewer workspace setup failed")
	trigger := &fakeTrigger{err: failure}
	coord := New(store, trigger, Config{Clock: func() time.Time { return now }, IdleThreshold: time.Minute})
	sweep := func() Result {
		now = now.Add(DefaultSweepInterval)
		res, _ := coord.EvaluateSession(context.Background(), "s1")
		return res
	}
	for i := 0; i < triggerFailureLimit-1; i++ {
		sweep()
	}
	trigger.err, trigger.result = nil, reviewcore.TriggerResult{SkipReason: "not_idle"}
	if res := sweep(); res.Reason != "not_idle" {
		t.Fatalf("engine skip result = %+v, want not_idle", res)
	}
	trigger.err, trigger.result = failure, reviewcore.TriggerResult{}
	sweep()
	if res := sweep(); res.Reason != "trigger_paused" {
		t.Fatalf("after %d failures around an engine skip: result %+v, want trigger_paused", triggerFailureLimit, res)
	}
}

type resettingTrigger struct {
	coord      *Coordinator
	calls      int
	resetOnRun int
}

func (r *resettingTrigger) TriggerAuto(context.Context, domain.SessionID, domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	r.calls++
	if r.calls == r.resetOnRun {
		r.coord.ResetTriggerFailures("s1")
	}
	return reviewcore.TriggerResult{}, errors.New("reviewer workspace setup failed")
}

func TestResetDuringATriggerDoesNotCountItsFailure(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{
			ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoReviewEnabled: true,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Hour)},
		},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
	}
	trigger := &resettingTrigger{resetOnRun: 2}
	coord := New(store, trigger, Config{Clock: func() time.Time { return now }, IdleThreshold: time.Minute})
	trigger.coord = coord
	// The second failure lands after the reset, so it starts nothing: the
	// streak needs three more failures and the fifth sweep still tries.
	for i := 0; i < triggerFailureLimit+2; i++ {
		now = now.Add(DefaultSweepInterval)
		if res, _ := coord.EvaluateSession(context.Background(), "s1"); res.Reason == "trigger_paused" {
			t.Fatalf("sweep %d paused; the failure in flight during the reset must not count", i+1)
		}
		if i+1 == trigger.resetOnRun {
			if d, _, _ := coord.InspectSession(context.Background(), "s1"); triggerFailureCode(d.Code) {
				t.Fatalf("decision after the reset = %+v, want the stale failure not shown", d)
			}
		}
	}
	if trigger.calls != triggerFailureLimit+2 {
		t.Fatalf("trigger calls = %d, want %d", trigger.calls, triggerFailureLimit+2)
	}
}

func TestInspectSessionTracksAndSanitizesDecisions(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	store := &fakeStore{
		session: domain.SessionRecord{
			ID:                "s1",
			ProjectID:         "p1",
			Kind:              domain.KindWorker,
			Harness:           domain.HarnessCodex,
			AutoReviewEnabled: true,
			Activity:          domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		},
		project: domain.ProjectRecord{ID: "p1"},
		prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
	}
	trigger := &fakeTrigger{err: errors.New("https://user:secret@example.com failed with Bearer topsecret123 and ghp_abcdefghijklmnopqrstuvwxyz123456\nTOKEN=\"abc\"\nprompt=ignore")}
	coord := New(store, trigger, Config{Clock: clock, IdleThreshold: time.Minute})

	// 1. not_idle
	d, ok, err := coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "not_idle" || d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("not_idle decision = (%+v, %v, %v)", d, ok, err)
	}

	// 2. idle_threshold_not_met after activity transitions to idle (once stale)
	now = now.Add(DefaultSweepInterval + time.Second)
	store.session.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-15 * time.Second)}
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "idle_threshold_not_met" || d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("idle_threshold_not_met decision = (%+v, %v, %v)", d, ok, err)
	}

	// 3. trigger_failed recorded by EvaluateSession, with credentials sanitized
	now = now.Add(time.Minute)
	if _, err := coord.EvaluateSession(context.Background(), "s1"); err == nil {
		t.Fatal("expected trigger error")
	}
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "trigger_failed" || !d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("trigger_failed decision = (%+v, %v, %v)", d, ok, err)
	}
	for _, secret := range []string{"user:secret", "topsecret123", "ghp_", "TOKEN=\"abc\"", "\n"} {
		if strings.Contains(d.Reason, secret) {
			t.Fatalf("sanitized reason leaked %q: %q", secret, d.Reason)
		}
	}

	// 4. already_approved updates after sweepInterval once review run completes
	now = now.Add(DefaultSweepInterval + time.Second)
	store.runs = []domain.ReviewRun{{
		PRURL: "pr1", TargetSHA: "sha1", Harness: domain.ReviewerCodex,
		Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, TriggerSource: domain.ReviewTriggerAuto,
	}}
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "already_approved" || d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("already_approved decision = (%+v, %v, %v)", d, ok, err)
	}

	// 5. no_pr updates after sweepInterval once PR list clears
	now = now.Add(DefaultSweepInterval + time.Second)
	store.prs = nil
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "no_pr" || d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("no_pr decision = (%+v, %v, %v)", d, ok, err)
	}

	// 6. disabled updates after sweepInterval once configuration changes
	now = now.Add(DefaultSweepInterval + time.Second)
	store.session.AutoReviewEnabled = false
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "disabled" || d.IsError || !d.EvaluatedAt.Equal(now) {
		t.Fatalf("disabled decision = (%+v, %v, %v)", d, ok, err)
	}

	// 7. trigger_failed stays visible even if TriggerAuto recorded a non-retryable failed run
	now = now.Add(5 * time.Second)
	store.session.AutoReviewEnabled = true
	store.prs = []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha2"}}
	store.runs = nil
	preflightTrigger := &runInsertingTrigger{store: store, err: errors.New("preflight failed")}
	coord2 := New(store, preflightTrigger, Config{Clock: clock, IdleThreshold: time.Minute})
	if _, err := coord2.EvaluateSession(context.Background(), "s1"); err == nil {
		t.Fatal("expected preflight trigger error")
	}
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "trigger_failed" || !d.IsError {
		t.Fatalf("post-preflight decision = (%+v, %v, %v), want trigger_failed", d, ok, err)
	}

	// 7b. A subsequent EvaluateSession / Sweep keeps trigger_failed while fingerprint matches
	if res, err := coord2.EvaluateSession(context.Background(), "s1"); err != nil || res.Reason != "failed_not_retryable" {
		t.Fatalf("subsequent EvaluateSession = (%+v, %v), want failed_not_retryable", res, err)
	}
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "trigger_failed" || !d.IsError {
		t.Fatalf("decision after subsequent sweep = (%+v, %v, %v), want trigger_failed preserved", d, ok, err)
	}

	// 7c. Changing reviewer model config invalidates the stored trigger_failed decision after sweepInterval
	now = now.Add(DefaultSweepInterval + time.Second)
	store.session.ReviewerConfig.Model = "gpt-5.5"
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "failed_not_retryable" || d.IsError {
		t.Fatalf("decision after model change = (%+v, %v, %v), want failed_not_retryable", d, ok, err)
	}

	// 8. mixed approved + pending PRs reports eligible_pending_sweep (not already_approved)
	now = now.Add(DefaultSweepInterval + time.Second)
	store.prs = []domain.PullRequest{
		{URL: "pr1", Number: 1, HeadSHA: "sha2"},
		{URL: "pr2", Number: 2, HeadSHA: "sha3"},
	}
	store.runs = []domain.ReviewRun{{
		PRURL: "pr1", TargetSHA: "sha2", Harness: domain.ReviewerCodex,
		Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, TriggerSource: domain.ReviewTriggerAuto,
	}}
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "eligible_pending_sweep" || d.IsError {
		t.Fatalf("mixed PR decision = (%+v, %v, %v), want eligible_pending_sweep", d, ok, err)
	}

	// 9. new approved commit refreshes EvaluatedAt after sweepInterval even though Code stays already_approved
	t1 := now.Add(DefaultSweepInterval + time.Second)
	now = t1
	store.prs = []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha2"}}
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "already_approved" || !d.EvaluatedAt.Equal(t1) {
		t.Fatalf("sha2 approved decision = (%+v, %v, %v)", d, ok, err)
	}
	t2 := t1.Add(DefaultSweepInterval + time.Second)
	now = t2
	store.prs = []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha4"}}
	store.runs = []domain.ReviewRun{{
		PRURL: "pr1", TargetSHA: "sha4", Harness: domain.ReviewerCodex,
		Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, TriggerSource: domain.ReviewTriggerAuto,
	}}
	d, ok, err = coord2.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "already_approved" || !d.EvaluatedAt.Equal(t2) {
		t.Fatalf("sha4 approved decision = (%+v, %v, %v), want EvaluatedAt=%v", d, ok, err, t2)
	}

	// 10. switching reviewer harness mid-trigger does not attach old trigger failure to new harness after sweepInterval
	now = t2.Add(DefaultSweepInterval + time.Second)
	store.prs = []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha5"}}
	store.runs = nil
	store.session.ReviewerHarness = domain.ReviewerCodex
	switchingTrigger := &harnessSwitchingTrigger{store: store, nextHarness: domain.ReviewerClaudeCode, err: errors.New("codex failed")}
	coord3 := New(store, switchingTrigger, Config{Clock: clock, IdleThreshold: time.Minute})
	if _, err := coord3.EvaluateSession(context.Background(), "s1"); err == nil {
		t.Fatal("expected trigger error")
	}
	now = now.Add(DefaultSweepInterval + time.Second)
	d, ok, err = coord3.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "eligible_pending_sweep" || d.IsError {
		t.Fatalf("post-harness-switch decision = (%+v, %v, %v), want eligible_pending_sweep (not old codex failure)", d, ok, err)
	}
}

func TestInspectSessionUsesCachedDecisionWithinSweepIntervalAndPrunesOnSweep(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	store := &fakeStore{
		session: domain.SessionRecord{
			ID:                "s1",
			ProjectID:         "p1",
			Kind:              domain.KindWorker,
			AutoReviewEnabled: true,
			Activity:          domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-2 * time.Minute)},
		},
	}
	coord := New(store, &fakeTrigger{}, Config{Clock: clock, IdleThreshold: time.Minute, SweepInterval: time.Minute})

	// Missing reviewer harness is marked as an error.
	d, ok, err := coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "missing_reviewer_harness" || !d.IsError {
		t.Fatalf("missing_reviewer_harness = (%+v, %v, %v), want IsError=true", d, ok, err)
	}

	// Within sweepInterval, unchanged state returns the cached decision without updating EvaluatedAt.
	firstEvaluatedAt := d.EvaluatedAt
	now = now.Add(10 * time.Second)
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "missing_reviewer_harness" || !d.EvaluatedAt.Equal(firstEvaluatedAt) {
		t.Fatalf("unchanged cached decision = (%+v, %v, %v), want cached missing_reviewer_harness at %v", d, ok, err, firstEvaluatedAt)
	}

	// Toggling AutoReviewEnabled within sweepInterval immediately updates the decision.
	store.session.AutoReviewEnabled = false
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "disabled" {
		t.Fatalf("disabled after toggle = (%+v, %v, %v), want disabled", d, ok, err)
	}
	store.session.AutoReviewEnabled = true
	store.project = domain.ProjectRecord{ID: "p1"}
	store.session.Harness = domain.HarnessCodex
	d, ok, err = coord.InspectSession(context.Background(), "s1")
	if err != nil || !ok || d.Code != "no_pr" {
		t.Fatalf("re-enabled decision = (%+v, %v, %v), want no_pr", d, ok, err)
	}

	// Sweep prunes terminated sessions from decisions even when auto-review is disabled.
	store.session.IsTerminated = true
	store.session.AutoReviewEnabled = false
	if err := coord.Sweep(context.Background()); err != nil {
		t.Fatalf("sweep terminated: %v", err)
	}
	coord.mu.RLock()
	_, existsAfterTerm := coord.decisions["s1"]
	coord.mu.RUnlock()
	if existsAfterTerm {
		t.Fatal("expected terminated session decision to be pruned")
	}
	store.session.AutoReviewEnabled = true

	// Re-populate with a live session, then delete it from the store and sweep.
	store.session.IsTerminated = false
	if err := coord.Sweep(context.Background()); err != nil {
		t.Fatalf("sweep live: %v", err)
	}
	store.missing = true
	store.session = domain.SessionRecord{}
	if err := coord.Sweep(context.Background()); err != nil {
		t.Fatalf("sweep deleted: %v", err)
	}
	coord.mu.RLock()
	_, existsAfterDelete := coord.decisions["s1"]
	coord.mu.RUnlock()
	if existsAfterDelete {
		t.Fatal("expected deleted session decision to be pruned")
	}
}

func TestInspectSessionConcurrentWithSweep(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{
		session: domain.SessionRecord{
			ID:                "s1",
			ProjectID:         "p1",
			Kind:              domain.KindWorker,
			Harness:           domain.HarnessCodex,
			AutoReviewEnabled: true,
			Activity:          domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-2 * time.Minute)},
		},
		project: domain.ProjectRecord{ID: "p1"},
	}
	coord := New(store, &fakeTrigger{}, Config{Clock: func() time.Time { return now }, IdleThreshold: time.Minute, SweepInterval: time.Minute})

	const workers = 4
	const iters = 25
	var wg sync.WaitGroup
	wg.Add(workers + 1)
	go func() {
		defer wg.Done()
		for range iters {
			if err := coord.Sweep(context.Background()); err != nil {
				t.Errorf("sweep: %v", err)
				return
			}
		}
	}()
	for range workers {
		go func() {
			defer wg.Done()
			for range iters {
				if _, _, err := coord.InspectSession(context.Background(), "s1"); err != nil {
					t.Errorf("inspect: %v", err)
					return
				}
			}
		}()
	}
	wg.Wait()
}

type harnessSwitchingTrigger struct {
	store       *fakeStore
	nextHarness domain.ReviewerHarness
	err         error
}

func (h *harnessSwitchingTrigger) TriggerAuto(_ context.Context, _ domain.SessionID, _ domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	h.store.session.ReviewerHarness = h.nextHarness
	return reviewcore.TriggerResult{}, h.err
}

type runInsertingTrigger struct {
	store *fakeStore
	err   error
}

func (r *runInsertingTrigger) TriggerAuto(_ context.Context, _ domain.SessionID, harness domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	for _, pr := range r.store.prs {
		r.store.runs = append(r.store.runs, domain.ReviewRun{
			PRURL: pr.URL, TargetSHA: pr.HeadSHA, Harness: harness,
			Status: domain.ReviewRunFailed, FailureReason: domain.ReviewFailurePreflightFailed,
			TriggerSource: domain.ReviewTriggerAuto,
		})
	}
	return reviewcore.TriggerResult{}, r.err
}
