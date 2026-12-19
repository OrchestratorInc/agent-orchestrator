package goal

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type fakeSessions struct {
	t        *testing.T
	store    *sqlite.Store
	mu       sync.Mutex
	status   map[domain.SessionID]domain.SessionStatus
	spawns   []ports.SpawnConfig
	sent     []string
	orchID   domain.SessionID
	sessions map[string]domain.SessionID
	sendErr  error
	failed   map[domain.SessionID]bool
	gone     map[domain.SessionID]bool
	onSpawn  func()
	onSend   func()
}

func (f *fakeSessions) create(kind domain.SessionKind) domain.SessionID {
	now := time.Now().UTC()
	rec, err := f.store.CreateSession(context.Background(), domain.SessionRecord{ProjectID: "proj", Kind: kind, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		f.t.Fatal(err)
	}
	return rec.ID
}

func (f *fakeSessions) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.gone[id] {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	status := f.status[id]
	if status == "" {
		status = domain.StatusWorking
	}
	sess := domain.Session{SessionRecord: domain.SessionRecord{ID: id, ProjectID: "proj"}, Status: status}
	if f.failed[id] {
		sess.ProvisionState = domain.SessionProvisionFailed
	}
	return sess, nil
}

func (f *fakeSessions) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if id, ok := f.sessions[cfg.ClientRequestID]; ok {
		return domain.Session{SessionRecord: domain.SessionRecord{ID: id}}, 0, 0, nil
	}
	f.spawns = append(f.spawns, cfg)
	id := f.create(domain.KindWorker)
	f.sessions[cfg.ClientRequestID] = id
	if f.onSpawn != nil {
		f.mu.Unlock()
		f.onSpawn()
		f.mu.Lock()
	}
	return domain.Session{SessionRecord: domain.SessionRecord{ID: id}}, 0, 0, nil
}

func (f *fakeSessions) SpawnOrchestrator(context.Context, domain.ProjectID, bool, domain.SessionMode, domain.PermissionMode) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.orchID == "" {
		f.orchID = f.create(domain.KindOrchestrator)
	}
	return domain.Session{SessionRecord: domain.SessionRecord{ID: f.orchID, Kind: domain.KindOrchestrator}}, nil
}

func (f *fakeSessions) Send(_ context.Context, _ domain.SessionID, message string, _ *ports.SpawnAttachment) error {
	if f.onSend != nil {
		f.onSend()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, message)
	return nil
}

func (f *fakeSessions) setStatus(id domain.SessionID, status domain.SessionStatus) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status[id] = status
}

func stepByKey(t *testing.T, view View, key string) StepView {
	t.Helper()
	for _, step := range view.Steps {
		if step.Key == key {
			return step
		}
	}
	t.Fatalf("no step %q", key)
	return StepView{}
}

func TestGoalPlanDispatchAndReplan(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}}
	svc := New(Deps{Store: st, Sessions: sessions})

	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Add dark mode\nacross the app", MaxParallel: 2})
	if err != nil {
		t.Fatal(err)
	}
	if created.Status != domain.GoalStatusPlanning || created.Title != "Add dark mode" {
		t.Fatalf("created = %s %q", created.Status, created.Title)
	}
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sessions.sent) != 1 || !strings.Contains(sessions.sent[0], "ao plan set "+string(created.ID)) {
		t.Fatalf("plan request = %q", sessions.sent)
	}
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 1 {
		t.Fatalf("plan request repeated: %v %d", err, len(sessions.sent))
	}

	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{
		{Key: "a", Title: "A", DependsOn: []string{"b"}}, {Key: "b", Title: "B", DependsOn: []string{"a"}},
	}}); err == nil {
		t.Fatal("a cyclic plan was accepted")
	}
	planned, err := svc.SetPlan(ctx, created.ID, PlanInput{Summary: "three steps", Steps: []StepInput{
		{Key: "tokens", Title: "Theme tokens"},
		{Key: "toggle", Title: "Settings toggle", DependsOn: []string{"tokens"}},
		{Key: "docs", Title: "Docs"},
		{Key: "extra", Title: "Extra"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if planned.Status != domain.GoalStatusReview || planned.PlanRevision != 1 || stepByKey(t, planned, "toggle").Status != domain.StepPending {
		t.Fatalf("planned = %s rev %d", planned.Status, planned.PlanRevision)
	}

	if _, err := svc.Start(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	view, _ := svc.Get(ctx, created.ID)
	if len(sessions.spawns) != 2 {
		t.Fatalf("spawned %d workers, want max parallel 2", len(sessions.spawns))
	}
	if stepByKey(t, view, "toggle").Status != domain.StepBlocked || stepByKey(t, view, "extra").Status != domain.StepReady {
		t.Fatalf("toggle %s extra %s", stepByKey(t, view, "toggle").Status, stepByKey(t, view, "extra").Status)
	}
	tokens, docs := stepByKey(t, view, "tokens"), stepByKey(t, view, "docs")
	if sessions.spawns[0].ParentSessionID != sessions.orchID || sessions.spawns[0].Kind != domain.KindWorker {
		t.Fatalf("worker parent = %q kind %q", sessions.spawns[0].ParentSessionID, sessions.spawns[0].Kind)
	}

	sessions.setStatus(tokens.SessionID, domain.StatusMerged)
	sessions.setStatus(docs.SessionID, domain.StatusTerminated)
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	view, _ = svc.Get(ctx, created.ID)
	if got := stepByKey(t, view, "tokens").Status; got != domain.StepDone {
		t.Fatalf("tokens = %s", got)
	}
	if got := stepByKey(t, view, "docs").Status; got != domain.StepFailed {
		t.Fatalf("docs = %s", got)
	}
	if got := stepByKey(t, view, "toggle").Status; got != domain.StepWorking {
		t.Fatalf("toggle = %s, want started once tokens merged", got)
	}
	countFailures := func() int {
		n := 0
		for _, message := range sessions.sent {
			if strings.Contains(message, "Step docs (Docs) did not finish") {
				n++
			}
		}
		return n
	}
	if got := countFailures(); got != 1 {
		t.Fatalf("failure reports = %d, want 1", got)
	}
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if got := countFailures(); got != 1 {
		t.Fatalf("failure reported again: %d", got)
	}

	retried, err := svc.RetryStep(ctx, created.ID, "docs")
	if err != nil {
		t.Fatal(err)
	}
	if step := stepByKey(t, retried, "docs"); step.Attempt != 2 || step.SessionID != "" {
		t.Fatalf("retried docs = attempt %d session %q", step.Attempt, step.SessionID)
	}
	if _, err := svc.DeleteStep(ctx, created.ID, "tokens"); err == nil {
		t.Fatal("a started step was removed")
	}

	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "toggle", Title: "Dark toggle", DependsOn: []string{"tokens"}}}}); err == nil {
		t.Fatal("a plan rewrote the task of a step under way")
	}
	if _, err := svc.UpdateStep(ctx, created.ID, "tokens", StepUpdateInput{Title: ptr("Other tokens")}); err == nil {
		t.Fatal("an edit rewrote the task of a done step")
	}
	if _, err := svc.UpdateStep(ctx, created.ID, "docs", StepUpdateInput{Detail: ptr("Write the docs page")}); err != nil {
		t.Fatalf("editing a retried step: %v", err)
	}
	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "toggle", Title: "Settings toggle", DependsOn: []string{"tokens"}}}}); err != nil {
		t.Fatal(err)
	}
	view, _ = svc.Get(ctx, created.ID)
	keys := make([]string, len(view.Steps))
	for i, step := range view.Steps {
		keys[i] = step.Key
	}
	if strings.Join(keys, ",") != "toggle,tokens,extra" {
		t.Fatalf("revised plan kept %v; want the started steps kept and the unstarted one dropped", keys)
	}
}

func TestGoalPlanRequestBacksOffAndWorkerStartFailureFailsTheStep(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}, failed: map[domain.SessionID]bool{}}
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	svc := New(Deps{Store: st, Sessions: sessions, Now: func() time.Time { return now }})

	sessions.sendErr = errors.New("the agent controller for this session is not running")
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Faster search"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err == nil {
		t.Fatal("a failed plan request reported no error")
	}
	view, _ := svc.Get(ctx, created.ID)
	if !strings.HasPrefix(view.PlanError, "ask planner: the agent controller") {
		t.Fatalf("plan error = %q", view.PlanError)
	}
	sessions.sendErr = nil
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 0 {
		t.Fatalf("plan request retried before the backoff: %v %d", err, len(sessions.sent))
	}
	now = now.Add(retryBackoff)
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 1 {
		t.Fatalf("plan request after the backoff: %v %d", err, len(sessions.sent))
	}
	if view, _ = svc.Get(ctx, created.ID); view.PlanError != "" {
		t.Fatalf("plan error kept after success: %q", view.PlanError)
	}

	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "cache", Title: "Cache queries"}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Start(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	view, _ = svc.Get(ctx, created.ID)
	sessions.failed[stepByKey(t, view, "cache").SessionID] = true
	if view, _ = svc.Get(ctx, created.ID); stepByKey(t, view, "cache").Status != domain.StepFailed {
		t.Fatalf("a worker that never started reads %s", stepByKey(t, view, "cache").Status)
	}
}

// A plan saved for a plan request the goal was replanned past is refused,
// and a goal created without a planner and without review starts with its
// first plan.
func TestGoalPlanRequestsAreNumbered(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}}
	svc := New(Deps{Store: st, Sessions: sessions})
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Faster search"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 1 || !strings.Contains(sessions.sent[0], "--request 0") {
		t.Fatalf("plan request: %v %q", err, sessions.sent)
	}
	if _, err := svc.Replan(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	first := 0
	plan := PlanInput{Steps: []StepInput{{Key: "cache", Title: "Cache queries"}}, Request: &first}
	var refusal *apierr.Error
	if _, err := svc.SetPlan(ctx, created.ID, plan); !errors.As(err, &refusal) || refusal.Code != "GOAL_PLAN_STALE" {
		t.Fatalf("stale plan: %v", err)
	}
	second := 1
	plan.Request = &second
	if view, err := svc.SetPlan(ctx, created.ID, plan); err != nil || view.State != domain.GoalReview {
		t.Fatalf("current plan: %v %+v", err, view.Goal)
	}
	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Summary: "no steps"}); !errors.As(err, &refusal) || refusal.Code != "INVALID_PLAN" {
		t.Fatalf("a plan without steps: %v", err)
	}

	off := false
	manual, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Manual", Plan: &off, RequireApproval: &off})
	if err != nil || manual.State != domain.GoalReview {
		t.Fatalf("manual goal: %v %s", err, manual.State)
	}
	if view, err := svc.SetPlan(ctx, manual.ID, PlanInput{Steps: []StepInput{{Title: "Only step"}}}); err != nil || view.State != domain.GoalRunning {
		t.Fatalf("first manual plan: %v %s", err, view.State)
	}
}

// A failed step pauses a goal that pauses on failure before anything else
// starts, is told to the planner once it can be, and is not handled twice;
// a step whose worker is at work can't be retried; a finished step stays
// done when its worker is deleted, and a deleted worker that never finished
// fails its step.
func TestGoalRunnerHandlesFailuresAndFinishedWorkers(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}, gone: map[domain.SessionID]bool{}}
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	svc := New(Deps{Store: st, Sessions: sessions, Now: func() time.Time { return now }})
	off := false
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Faster search", RequireApproval: &off, PauseOnFailure: true, MaxParallel: 1,
		Steps: []StepInput{{Key: "a", Title: "A"}, {Key: "b", Title: "B"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil || len(sessions.spawns) != 1 {
		t.Fatalf("first dispatch: %v %d", err, len(sessions.spawns))
	}
	view, _ := svc.Get(ctx, created.ID)
	workerA := stepByKey(t, view, "a").SessionID
	if _, err := svc.RetryStep(ctx, created.ID, "a"); err == nil || !strings.Contains(err.Error(), "still at it") {
		t.Fatalf("retry of a working step: %v", err)
	}

	sessions.setStatus(workerA, domain.StatusTerminated)
	sessions.sendErr = errors.New("planner offline")
	_ = svc.Reconcile(ctx)
	view, _ = svc.Get(ctx, created.ID)
	if view.State != domain.GoalPaused || len(sessions.spawns) != 1 || len(sessions.sent) != 0 {
		t.Fatalf("after the failure: state %s, spawns %d, sent %d", view.State, len(sessions.spawns), len(sessions.sent))
	}
	if a := stepByKey(t, view, "a"); a.FailureSeenAttempt != 1 || a.ReplanRequestedAttempt != 0 {
		t.Fatalf("a = %+v", a.GoalStep)
	}
	sessions.sendErr = nil
	now = now.Add(retryBackoff)
	_ = svc.Reconcile(ctx)
	if view, _ = svc.Get(ctx, created.ID); len(sessions.sent) != 1 || stepByKey(t, view, "a").ReplanRequestedAttempt != 1 {
		t.Fatalf("the failure was not told once delivery worked: sent %d", len(sessions.sent))
	}
	if _, err := svc.Start(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	_ = svc.Reconcile(ctx)
	view, _ = svc.Get(ctx, created.ID)
	if view.State != domain.GoalRunning || len(sessions.sent) != 1 || stepByKey(t, view, "b").SessionID == "" {
		t.Fatalf("after resuming: state %s, sent %d, b %+v", view.State, len(sessions.sent), stepByKey(t, view, "b").GoalStep)
	}

	workerB := stepByKey(t, view, "b").SessionID
	sessions.setStatus(workerB, domain.StatusMerged)
	_ = svc.Reconcile(ctx)
	sessions.gone[workerB] = true
	view, _ = svc.Get(ctx, created.ID)
	if b := stepByKey(t, view, "b"); b.Resolution != domain.GoalStepDone || b.Status != domain.StepDone {
		t.Fatalf("b after its worker merged and was deleted = %s %s", b.Resolution, b.Status)
	}
	sessions.gone[workerA] = true
	if _, err := svc.RetryStep(ctx, created.ID, "a"); err != nil {
		t.Fatalf("retry of a failed step: %v", err)
	}
	_ = svc.Reconcile(ctx)
	view, _ = svc.Get(ctx, created.ID)
	retried := stepByKey(t, view, "a")
	sessions.gone[retried.SessionID] = true
	if view, _ = svc.Get(ctx, created.ID); stepByKey(t, view, "a").Status != domain.StepFailed {
		t.Fatalf("a step whose worker was deleted unfinished reads %s", stepByKey(t, view, "a").Status)
	}
}

func TestGoalDispatchHonoursALimitLoweredMidPass(t *testing.T) {
	for _, tc := range []struct {
		name    string
		lowered *int
		want    int
	}{{"lowered to 1", new(1), 1}, {"unchanged", nil, 2}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := sqlitetest.MustOpen(t)
			if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
				t.Fatal(err)
			}
			sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}}
			svc := New(Deps{Store: st, Sessions: sessions})
			off := false
			created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Two steps", RequireApproval: &off, MaxParallel: 3})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "a", Title: "A"}, {Key: "b", Title: "B"}}}); err != nil {
				t.Fatal(err)
			}
			sessions.onSpawn = func() {
				sessions.onSpawn = nil
				if tc.lowered != nil {
					if _, err := svc.Update(ctx, created.ID, UpdateInput{MaxParallel: tc.lowered}); err != nil {
						t.Error(err)
					}
				}
			}
			if err := svc.Reconcile(ctx); err != nil {
				t.Fatal(err)
			}
			if len(sessions.spawns) != tc.want {
				t.Fatalf("spawned %d workers, want %d", len(sessions.spawns), tc.want)
			}
		})
	}
}

func TestGoalStepIDsWinOverKeys(t *testing.T) {
	steps := []domain.GoalStep{{ID: "step_a", Key: "step_b", Title: "A"}, {ID: "step_b", Key: "b", Title: "B"}}
	if err := domain.ValidateGoalPlan(steps); err == nil {
		t.Fatal("accepted a key naming another step's ID")
	}
	if i, err := findStep(steps, "step_b"); err != nil || i != 1 {
		t.Fatalf("lookup by ID = %d %v", i, err)
	}
	if i, err := findStep(steps, " B "); err != nil || i != 1 {
		t.Fatalf("lookup by key = %d %v", i, err)
	}
	steps[0].Key = "step_a"
	if err := domain.ValidateGoalPlan(steps); err != nil {
		t.Fatalf("a step's key may be its own ID: %v", err)
	}
}

func TestGoalStepWaitsForAReportedPR(t *testing.T) {
	const url = "https://github.com/acme/app/pull/7"
	done := []domain.ReportRecord{{State: domain.ReportDone, Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: url}}}}
	if !reportsUnseenPR(done, nil) {
		t.Fatal("a reported PR AO has not observed counts as seen")
	}
	if reportsUnseenPR(done, []domain.PRFacts{{URL: url}}) {
		t.Fatal("an observed PR counts as unseen")
	}
	if reportsUnseenPR([]domain.ReportRecord{{State: domain.ReportDone}}, nil) {
		t.Fatal("a done report without a PR counts as waiting")
	}
	step := domain.GoalStep{SessionID: "w", Resolution: domain.GoalStepOpen}
	for _, tc := range []struct {
		facts domain.GoalWorkerFacts
		want  domain.GoalStepStatus
	}{
		{domain.GoalWorkerFacts{Status: domain.StatusWorking, LatestReport: domain.ReportDone, UnseenPR: true}, domain.StepWorking},
		{domain.GoalWorkerFacts{Status: domain.StatusTerminated, LatestReport: domain.ReportDone, UnseenPR: true}, domain.StepWorking},
		{domain.GoalWorkerFacts{Status: domain.StatusWorking, LatestReport: domain.ReportDone, HasOpenPR: true}, domain.StepInReview},
		{domain.GoalWorkerFacts{Status: domain.StatusWorking, LatestReport: domain.ReportDone}, domain.StepDone},
		// An earlier PR merged, but the one the worker just reported is not seen yet.
		{domain.GoalWorkerFacts{Status: domain.StatusMerged, LatestReport: domain.ReportDone, UnseenPR: true}, domain.StepWorking},
		{domain.GoalWorkerFacts{Status: domain.StatusMerged, LatestReport: domain.ReportDone}, domain.StepDone},
		{domain.GoalWorkerFacts{Status: domain.StatusExited, LatestReport: domain.ReportNeedsInput}, domain.StepFailed},
		{domain.GoalWorkerFacts{Status: domain.StatusTerminated, LatestReport: domain.ReportStuck}, domain.StepFailed},
		{domain.GoalWorkerFacts{Status: domain.StatusWorking, LatestReport: domain.ReportNeedsInput}, domain.StepNeedsYou},
		{domain.GoalWorkerFacts{Status: domain.StatusNeedsInput}, domain.StepNeedsYou},
		{domain.GoalWorkerFacts{Status: domain.StatusExited, LatestReport: domain.ReportDone}, domain.StepDone},
	} {
		if got := domain.DeriveGoalStepStatus(step, domain.GoalRunning, true, &tc.facts); got != tc.want {
			t.Fatalf("%+v = %s, want %s", tc.facts, got, tc.want)
		}
	}
}

func TestGoalPlanFailureBelongsToItsRequest(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}, sendErr: errors.New("orchestrator busy")}
	svc := New(Deps{Store: st, Sessions: sessions})
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Faster search"})
	if err != nil {
		t.Fatal(err)
	}
	sessions.onSend = func() {
		sessions.onSend = nil
		if _, err := svc.Replan(ctx, created.ID); err != nil {
			t.Error(err)
		}
	}
	_ = svc.Reconcile(ctx)
	view, _ := svc.Get(ctx, created.ID)
	if view.PlanRequest != 1 || view.PlanError != "" {
		t.Fatalf("request %d shows %q, want request 1 with no error", view.PlanRequest, view.PlanError)
	}
	_ = svc.Reconcile(ctx)
	view, _ = svc.Get(ctx, created.ID)
	if view.PlanError == "" {
		t.Fatal("request 1 waited on request 0's backoff instead of being sent")
	}
	sessions.mu.Lock()
	sessions.sendErr = nil
	sessions.mu.Unlock()
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 0 {
		t.Fatalf("a failed request was retried before its backoff: %v %d", err, len(sessions.sent))
	}
}

func TestGoalFirstManualStepFollowsTheReviewSetting(t *testing.T) {
	for _, tc := range []struct {
		name     string
		approval bool
		want     domain.GoalState
	}{{"no review", false, domain.GoalRunning}, {"review", true, domain.GoalReview}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := sqlitetest.MustOpen(t)
			if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
				t.Fatal(err)
			}
			svc := New(Deps{Store: st, Sessions: &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}}})
			plan, approval := false, tc.approval
			created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "By hand", Plan: &plan, RequireApproval: &approval})
			if err != nil || created.State != domain.GoalReview {
				t.Fatalf("created = %v %s", err, created.State)
			}
			view, err := svc.AddStep(ctx, created.ID, StepInput{Title: "First"})
			if err != nil || view.State != tc.want {
				t.Fatalf("after the first step = %v %s, want %s", err, view.State, tc.want)
			}
			if _, err := svc.Pause(ctx, created.ID); err != nil {
				t.Fatal(err)
			}
			if view, err = svc.AddStep(ctx, created.ID, StepInput{Title: "Second"}); err != nil || view.State != domain.GoalPaused {
				t.Fatalf("a later step resumed a paused goal: %v %s", err, view.State)
			}
		})
	}
}

func ptr[T any](v T) *T { return &v }

func TestGoalPlanRequestsRecoverAndExpire(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}, gone: map[domain.SessionID]bool{}}
	svc := New(Deps{Store: st, Sessions: sessions})
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "Faster search"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 1 {
		t.Fatalf("first request: %v %d", err, len(sessions.sent))
	}
	// The planner is deleted before it answers: the goal asks a new one.
	sessions.mu.Lock()
	sessions.gone[sessions.orchID] = true
	sessions.orchID = ""
	sessions.mu.Unlock()
	if err := svc.Reconcile(ctx); err != nil || len(sessions.sent) != 2 || !strings.Contains(sessions.sent[1], "--request 1") {
		t.Fatalf("lost planner: %v %q", err, sessions.sent)
	}
	// A plan saved by hand makes the pending reply stale.
	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "a", Title: "A"}}}); err != nil {
		t.Fatal(err)
	}
	pending := 1
	var refusal *apierr.Error
	if _, err := svc.SetPlan(ctx, created.ID, PlanInput{Steps: []StepInput{{Key: "b", Title: "B"}}, Request: &pending}); !errors.As(err, &refusal) || refusal.Code != "GOAL_PLAN_STALE" {
		t.Fatalf("a reply to a replaced request: %v", err)
	}
	deps := make([]string, domain.GoalMaxSteps+1)
	if _, err := svc.AddStep(ctx, created.ID, StepInput{Title: "C", DependsOn: deps}); !errors.As(err, &refusal) || refusal.Code != "INVALID_PLAN" {
		t.Fatalf("too many dependencies: %v", err)
	}
}

func TestGoalStackBaseWaitsForOneOpenBranch(t *testing.T) {
	ready := func(key string, prs ...domain.PRFacts) StepView {
		worker := &WorkerView{}
		worker.Session.PRs = prs
		return StepView{GoalStep: domain.GoalStep{Key: key}, Status: domain.StepReadyToMerge, Worker: worker}
	}
	step := StepView{GoalStep: domain.GoalStep{Key: "c", DependsOn: []string{"a", "b"}}}
	for _, tc := range []struct {
		name string
		deps []StepView
		base string
		ok   bool
	}{
		{"one open PR", []StepView{ready("a", domain.PRFacts{Merged: true, SourceBranch: "old"}, domain.PRFacts{SourceBranch: "feat-a"})}, "feat-a", true},
		{"only a closed PR", []StepView{ready("a", domain.PRFacts{Closed: true, SourceBranch: "gone"})}, "", false},
		{"two ready", []StepView{ready("a", domain.PRFacts{SourceBranch: "feat-a"}), ready("b", domain.PRFacts{SourceBranch: "feat-b"})}, "", false},
		{"none ready", nil, "", true},
	} {
		base, ok := stackBase(View{Steps: tc.deps}, step)
		if base != tc.base || ok != tc.ok {
			t.Fatalf("%s: got %q %v, want %q %v", tc.name, base, ok, tc.base, tc.ok)
		}
	}
}

func TestGoalChangedTaskDropsTheOldWorker(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: "/tmp/proj", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	sessions := &fakeSessions{t: t, store: st, status: map[domain.SessionID]domain.SessionStatus{}, sessions: map[string]domain.SessionID{}}
	svc := New(Deps{Store: st, Sessions: sessions})
	off := false
	created, err := svc.Create(ctx, CreateInput{ProjectID: "proj", Objective: "By hand", Plan: &off, RequireApproval: &off})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AddStep(ctx, created.ID, StepInput{Key: "a", Title: "A"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	view, _ := svc.Get(ctx, created.ID)
	worker := stepByKey(t, view, "a").SessionID
	sessions.setStatus(worker, domain.StatusMerged)
	if _, err := svc.UpdateStep(ctx, created.ID, "a", StepUpdateInput{Resolution: ptr(domain.GoalStepFailed)}); err != nil {
		t.Fatal(err)
	}
	view, err = svc.UpdateStep(ctx, created.ID, "a", StepUpdateInput{Title: ptr("A, done differently"), Resolution: ptr(domain.GoalStepOpen)})
	if err != nil {
		t.Fatal(err)
	}
	if step := stepByKey(t, view, "a"); step.SessionID == worker || step.Attempt != 2 || step.Status == domain.StepDone {
		t.Fatalf("the old worker still serves the changed step: %+v", step)
	}
}
